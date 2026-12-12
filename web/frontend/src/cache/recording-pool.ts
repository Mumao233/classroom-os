import { accountMetadata } from './exit-inventory';
import { cacheTransaction, DATABASE_NAME, deleteCacheRecord, putCacheRecord } from './indexed-db';
import { CacheError, namespaceOf, recordId } from './types';
import type { CacheMetadata, CipherRecord } from './types';

export const RECORDING_BYTES = 1_000_000_000;
const MIN_FREE_BYTES = 300_000_000;

type RecordingIdentity = { deviceId: string; keyId: string; classSessionId: string; epochId: string };
export type LocalRecording = RecordingIdentity & { items: number; bytes: number; lastUsedAt: number };

export function stateId(classroom: string, epoch: string) {
  return JSON.stringify(['capture-state', classroom, epoch]);
}

/** Routing information only. The payload and the full descriptor remain inside AES-GCM. */
export function recordingAddress(id: string): { classroom: string; epoch: string; seq: number | null } {
  let parts: unknown;
  try { parts = JSON.parse(id); } catch { throw new CacheError('CORRUPT_RECORD'); }
  if (Array.isArray(parts) && parts.length === 3) {
    const [first, second, third] = parts;
    if (typeof second === 'string' && second) {
      if (first === 'capture-state' && typeof third === 'string' && third) return { classroom: second, epoch: third, seq: null };
      if (typeof first === 'string' && first && Number.isSafeInteger(third) && third >= 0) return { classroom: first, epoch: second, seq: third };
    }
  }
  throw new CacheError('CORRUPT_RECORD');
}

function checkedAddress(ownerId: string, row: CacheMetadata) {
  const { header, namespace } = row;
  const address = recordingAddress(header.objectId);
  if (header.ownerId !== ownerId || !header.deviceId || !header.keyId || address.classroom !== header.ancestry.classSessionId
    || namespace !== namespaceOf({ ownerId, deviceId: header.deviceId, sessionId: '' })
    || row.id !== recordId(namespace, header)) throw new CacheError('CORRUPT_RECORD');
  return address;
}

/** Caller holds the namespace generation and tombstone guards throughout this transaction. */
export function epochRows(tx: IDBTransaction, ownerId: string, namespace: string, keyId: string, classroom: string, epoch: string,
  next: (chunkIds: Map<number, string>, stateIds: string[]) => void, fail: (error: CacheError) => void) {
  const request = tx.objectStore('metadata').index('pool').getAll([namespace, 'recording_recovery']);
  request.onsuccess = () => {
    const chunks = new Map<number, string>(), states: string[] = [];
    try {
      for (const row of request.result as CacheMetadata[]) {
        if (row.header.keyId !== keyId) continue;
        const address = checkedAddress(ownerId, row);
        if (address.epoch !== epoch || address.classroom !== classroom) continue;
        if (address.seq === null) states.push(row.id);
        else chunks.set(address.seq, row.id);
      }
      next(chunks, states);
    } catch (error) { fail(error instanceof CacheError ? error : new CacheError('STORAGE_UNAVAILABLE')); }
  };
}

/** The byte limit is shared by all accounts and tabs. Never expose another account's rows or totals to the UI. */
function usedBytes(rows: CacheMetadata[]) {
  let used = 0;
  for (const row of rows) {
    if (row.header.scope !== 'recording_recovery') continue;
    if (!Number.isSafeInteger(row.bytes) || row.bytes <= 0) throw new CacheError('CORRUPT_RECORD');
    used += row.bytes;
  }
  return used;
}

/** Only the preflight uses a browser estimate. Each commit checks the pool in its own serialized IDB transaction. */
export async function checkRecordingSpace(ownerId: string, databaseName = DATABASE_NAME): Promise<void> {
  if (!ownerId) throw new CacheError('LOCKED');
  const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
  if (!Number.isFinite(estimate?.quota) || !Number.isFinite(estimate?.usage)) throw new CacheError('STORAGE_UNAVAILABLE');
  if (estimate!.quota! - estimate!.usage! < MIN_FREE_BYTES) throw new CacheError('QUOTA_EXCEEDED');
  await cacheTransaction<void>(databaseName, 'readonly', (tx, done, fail) => {
    const request = tx.objectStore('metadata').getAll();
    request.onsuccess = () => {
      try {
        if (RECORDING_BYTES - usedBytes(request.result) < MIN_FREE_BYTES) fail(new CacheError('QUOTA_EXCEEDED'));
        else done();
      } catch (error) { fail(error as CacheError); }
    };
  });
}

/** Includes the current device (refresh) and previous sign-ins of this account. State rows are not audio chunks. */
export async function listRecordings(ownerId: string, databaseName = DATABASE_NAME): Promise<LocalRecording[]> {
  const rows = await cacheTransaction<CacheMetadata[]>(databaseName, 'readonly', (tx, done) => {
    const request = accountMetadata(tx, ownerId);
    request.onsuccess = () => done(request.result);
  });
  const found = new Map<string, LocalRecording>();
  for (const row of rows) {
    const { deviceId, keyId, scope } = row.header;
    if (scope !== 'recording_recovery') continue;
    const { classroom: classSessionId, epoch: epochId, seq } = checkedAddress(ownerId, row);
    const id = JSON.stringify([deviceId, keyId, classSessionId, epochId]);
    const entry = found.get(id) ?? { deviceId, keyId, classSessionId, epochId, items: 0, bytes: 0, lastUsedAt: 0 };
    if (seq !== null) entry.items++;
    entry.bytes += row.bytes;
    entry.lastUsedAt = Math.max(entry.lastUsedAt, row.accessedAt);
    found.set(id, entry);
  }
  return [...found.values()].filter(item => item.items > 0).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

/** Used after an explicit decision about a retired epoch. Another device/key/epoch can never share this deletion. */
export async function removeRecording(ownerId: string, recording: RecordingIdentity & Partial<LocalRecording>, databaseName = DATABASE_NAME): Promise<void> {
  const { deviceId, keyId, classSessionId, epochId, items, bytes, lastUsedAt } = recording;
  const namespace = namespaceOf({ ownerId, deviceId, sessionId: '' });
  await cacheTransaction<void>(databaseName, 'readwrite', (tx, done, fail) => {
    const request = tx.objectStore('metadata').index('pool').getAll([namespace, 'recording_recovery']);
    request.onsuccess = () => {
      try {
        const ids: string[] = [];
        let count = 0, size = 0, latest = 0;
        for (const row of request.result as CacheMetadata[]) {
          if (row.header.keyId !== keyId) continue;
          const address = checkedAddress(ownerId, row);
          if (address.epoch !== epochId || address.classroom !== classSessionId) continue;
          ids.push(row.id);
          if (address.seq !== null) count++;
          size += row.bytes;
          latest = Math.max(latest, row.accessedAt);
        }
        if ((items !== undefined && items !== count) || (bytes !== undefined && size !== bytes)
          || (lastUsedAt !== undefined && lastUsedAt !== latest)) throw new CacheError('REVISION_CONFLICT');
        for (const id of ids) deleteCacheRecord(tx, id);
        done();
      } catch (error) { fail(error as CacheError); }
    };
  });
}

/** Keep the original chunk and the old recovery cursor on any failure, including actual browser quota errors. */
export function commitRecording(tx: IDBTransaction, limit: number | undefined, chunk: CipherRecord | undefined,
  state: CipherRecord | undefined, done: () => void, fail: (error: CacheError) => void) {
  const request = tx.objectStore('metadata').getAll();
  request.onsuccess = () => {
    try {
      const rows = request.result as CacheMetadata[];
      const old = state ? rows.filter(row => row.namespace === state.namespace && row.header.scope === 'recording_recovery'
        && row.header.objectId === state.header.objectId) : [];
      if (state && old.some(({ header }) => header.keyId !== state.header.keyId || header.revision > state.header.revision
        || (header.revision === state.header.revision && header.generation >= state.header.generation))) throw new CacheError('REVISION_CONFLICT');
      if (chunk && rows.some(row => row.id === chunk.id)) throw new CacheError('REVISION_CONFLICT');
      const bytes = usedBytes(rows) - usedBytes(old) + (state?.bytes ?? 0) + (chunk?.bytes ?? 0);
      if (!limit || !Number.isSafeInteger(limit) || bytes > Math.min(limit, RECORDING_BYTES)) throw new CacheError('QUOTA_EXCEEDED');
      for (const previous of old) deleteCacheRecord(tx, previous.id);
      for (const row of [chunk, state]) {
        if (!row) continue;
        tx.objectStore('nonces').add({ id: `${row.header.keyId}:${Array.from(row.nonce).join('.')}`, namespace: row.namespace });
        putCacheRecord(tx, row);
      }
      done();
    } catch (error) { fail(error instanceof CacheError ? error : new CacheError('STORAGE_UNAVAILABLE')); }
  };
}
