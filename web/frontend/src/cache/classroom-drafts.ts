import { cacheTransaction, DATABASE_NAME, DATABASE_VERSION } from './indexed-db';
import { CacheError, namespaceOf, recordId, type CacheMetadata } from './types';

/** A locked key still has a queue. Read only this device's draft headers, including editor recoveries.
 * Presence is a warning, never an access grant, an acknowledgement or proof of a local save. */
export async function hasClassDraft(ownerId: string, deviceId: string, classId: string): Promise<boolean> {
  const database = (await indexedDB.databases()).find(db => db.name === DATABASE_NAME);
  if (!database) return false;
  if (database.version !== DATABASE_VERSION) throw new CacheError('UNSUPPORTED_SCHEMA');
  const namespace = namespaceOf({ ownerId, deviceId, sessionId: '' });
  const rows = await cacheTransaction<CacheMetadata[]>(DATABASE_NAME, 'readonly', (tx, done) => {
    const request = tx.objectStore('metadata').index('pool').getAll([namespace, 'drafts']);
    request.onsuccess = () => done(request.result);
  }, undefined, 'existing');
  return rows.some(({ header, id, namespace: actual }) => {
    if (actual !== namespace || header.ownerId !== ownerId || header.deviceId !== deviceId || header.scope !== 'drafts'
      || !header.operationId || !header.keyId || id !== recordId(namespace, header)) throw new CacheError('CORRUPT_RECORD');
    return header.ancestry.classSessionId?.toLowerCase() === classId.toLowerCase();
  });
}
