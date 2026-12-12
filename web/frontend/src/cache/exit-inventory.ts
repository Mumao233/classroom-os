import { cacheTransaction, DATABASE_NAME, deleteCacheRecord } from './indexed-db';
import { CacheError, isCaptureState, namespaceOf, recordId } from './types';
import type { CacheMetadata, CacheWrite } from './types';

export type ExitInventory = {
  current: number;
  historical: number;
  recordings: number;
  /** All physical draft versions, including resolutions that share a queue slot with their original. */
  currentDraftIds: string[];
  /** Session-local comparison only. Never render, transmit or persist these routing identifiers. */
  fingerprint: string;
};

export const draftExportId = (reference: CacheWrite) =>
  JSON.stringify([reference.objectId, reference.operationId, reference.revision, reference.generation]);

/** One index read across just this account's partitions. The comma terminates the exact JSON owner string. */
export function accountMetadata(tx: IDBTransaction, ownerId: string) {
  const prefix = JSON.stringify([ownerId]).slice(0, -1) + ',';
  return tx.objectStore('metadata').index('namespace').getAll(IDBKeyRange.bound(prefix, prefix + '\uffff'));
}

function inventory(ownerId: string, deviceId: string, metadata: CacheMetadata[]): ExitInventory {
  const records = metadata.filter(row => row.header.scope !== 'learning');
  const current = new Set<string>(), historical = new Set<string>();
  const currentDraftIds: string[] = [];
  let recordings = 0;
  for (const { id, namespace, header } of records) {
    if (header.ownerId !== ownerId || !header.deviceId || !header.keyId
      || namespace !== namespaceOf({ ownerId, deviceId: header.deviceId, sessionId: '' })
      || id !== recordId(namespace, header)) throw new CacheError('CORRUPT_RECORD');
    if (header.scope === 'recording_recovery') { if (!isCaptureState(header)) recordings++; continue; }
    if (header.scope !== 'drafts' || !header.operationId) throw new CacheError('CORRUPT_RECORD');
    // A resolution without its original (interrupted ACK) must still be counted.
    const original = header.resolutionOf ?? header;
    const slot = JSON.stringify([namespace, header.keyId, header.objectId, original.operationId, original.revision, original.generation]);
    if (header.deviceId === deviceId) {
      current.add(slot);
      currentDraftIds.push(draftExportId(header));
    } else historical.add(slot);
  }
  // IDB returns entries ordered by namespace and primary key. A new operation in an old slot changes the snapshot.
  const fingerprint = JSON.stringify([ownerId, deviceId, records.map(({ header, bytes }) => [header, bytes])]);
  return { current: current.size, historical: historical.size, recordings, currentDraftIds, fingerprint };
}

/** Counts ciphertext while locked. Learning copies are replaceable and never part of the decision. */
export async function readExitInventory(ownerId: string, deviceId: string, databaseName = DATABASE_NAME,
  schema: 'upgrade' | 'existing' = 'upgrade'): Promise<ExitInventory> {
  const records = await cacheTransaction<CacheMetadata[]>(databaseName, 'readonly', (tx, done) => {
    const request = accountMetadata(tx, ownerId);
    request.onsuccess = () => done(request.result);
  }, undefined, schema);
  return inventory(ownerId, deviceId, records);
}

/**
 * Only after explicit confirmation and a successful session-ending response. Compare and erase in one transaction,
 * preserving new edits, learning copies, recording chunks, invalidation fences and other accounts. This local cleanup
 * neither acknowledges a sync operation nor resolves a recovered key on the server.
 */
export async function discardExitInventory(ownerId: string, deviceId: string, expected: ExitInventory, accountDeleted: boolean, databaseName = DATABASE_NAME): Promise<void> {
  const { fingerprint } = expected;
  await cacheTransaction<void>(databaseName, 'readwrite', (tx, done, fail) => {
    const request = accountMetadata(tx, ownerId);
    request.onsuccess = () => {
      try {
        const records = request.result as CacheMetadata[];
        if (inventory(ownerId, deviceId, records).fingerprint !== fingerprint) { fail(new CacheError('REVISION_CONFLICT')); return; }
        // Earlier sign-ins have their own proof and resolution workflow. Only erasure destroys every recovery key.
        for (const row of records) {
          if (row.header.scope === 'drafts' && (row.header.deviceId === deviceId || accountDeleted)) deleteCacheRecord(tx, row.id);
        }
        done();
      } catch (error) { fail(error instanceof CacheError ? error : new CacheError('STORAGE_UNAVAILABLE')); }
    };
  }, undefined, 'existing');
}
