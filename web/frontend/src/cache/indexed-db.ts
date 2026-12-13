import { CacheError } from './types';
import type { CacheMetadata, CipherRecord, NamespaceState, Tombstone } from './types';

export const DATABASE_NAME = 'classroom-os-trusted-cache';
export const STORES = ['records', 'metadata', 'nonces', 'namespaces', 'tombstones'] as const;
// v5 adds no stores. It fences pages from before the moved-classroom list (contract 0.5.0, INT fix A1):
// they would lift a course or semester fence before its moved-out classrooms were closed.
export const DATABASE_VERSION = 5;

export function metadataOf(record: CipherRecord): CacheMetadata {
  return { id: record.id, namespace: record.namespace, header: record.header,
    bytes: record.bytes, accessedAt: record.accessedAt };
}

export function putCacheRecord(tx: IDBTransaction, record: CipherRecord) {
  tx.objectStore('records').put(record);
  tx.objectStore('metadata').put(metadataOf(record));
}

export function deleteCacheRecord(tx: IDBTransaction, id: IDBValidKey) {
  tx.objectStore('records').delete(id);
  tx.objectStore('metadata').delete(id);
}

/** v4 fences older readers that ignore pending deletions, v5 those that ignore moved classrooms. Only the v3 metadata backfill writes records. */
export function openCacheDatabase(name = DATABASE_NAME, schema: 'upgrade' | 'existing' = 'upgrade'): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, DATABASE_VERSION);
    let abandoned = false;
    request.onupgradeneeded = event => {
      // A database can disappear or be replaced between databases() and open().
      if (schema === 'existing') { request.transaction!.abort(); return; }
      const db = request.result;
      for (const store of STORES) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath: 'id' });
      }
      if (event.oldVersion < 3) {
        const tx = request.transaction!;
        const metadata = tx.objectStore('metadata');
        metadata.createIndex('namespace', 'namespace');
        metadata.createIndex('pool', ['namespace', 'header.scope']);
        metadata.createIndex('objectVersion', ['namespace', 'header.scope', 'header.objectId', 'header.revision', 'header.generation']);
        // Upgrade handles one existing envelope at a time. A failed upgrade rolls back both schema and backfill.
        const records = tx.objectStore('records').openCursor();
        records.onsuccess = () => {
          const cursor = records.result;
          if (!cursor) return;
          metadata.put(metadataOf(cursor.value as CipherRecord));
          cursor.continue();
        };
      }
      if (event.oldVersion > 0 && event.oldVersion < 5) reopenCascadeFences(request.transaction!);
    };
    request.onblocked = () => { abandoned = true; reject(new CacheError('DATABASE_BLOCKED')); };
    request.onerror = () => reject(new CacheError('STORAGE_UNAVAILABLE'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      if (abandoned) db.close();
      else resolve(db);
    };
  });
}

/**
 * An older page completed course and semester fences without closing the classrooms moved out of
 * them. Those deletions are pending again: reads stay fenced until the sync runtime applies
 * their detail, moved list included. The tombstones and the records they removed stay.
 *
 * A tombstone written without a deletion ID (v3, or a change-feed notice) names no detail to
 * fetch, and nothing tells which cached classrooms had moved out. Its account loses every
 * replaceable learning copy instead; they are fetched again under current authorization. Drafts
 * and local recordings stay: the server refuses to accept them for a revoked classroom.
 */
function reopenCascadeFences(tx: IDBTransaction) {
  const tombstones = tx.objectStore('tombstones');
  const states = tx.objectStore('namespaces');
  const all = tombstones.getAll();
  all.onsuccess = () => {
    const reopened = new Map<string, Set<string>>();
    const unnamed = new Set<string>();
    for (const tombstone of all.result as Tombstone[]) {
      if (tombstone.kind !== 'course' && tombstone.kind !== 'semester') continue;
      if (!tombstone.deletionIds?.length) { unnamed.add(tombstone.namespace); continue; }
      const ids = reopened.get(tombstone.namespace) ?? new Set<string>();
      for (const id of tombstone.deletionIds) ids.add(id);
      reopened.set(tombstone.namespace, ids);
      tombstones.put({ ...tombstone, deletionIds: [] });
    }
    for (const namespace of new Set([...reopened.keys(), ...unnamed])) {
      const ids = reopened.get(namespace) ?? new Set<string>();
      const load = states.get(namespace);
      load.onsuccess = () => {
        const state = load.result as NamespaceState | undefined;
        states.put({ ...state, id: namespace, generation: (state?.generation ?? 0) + 1,
          pendingDeletionIds: [...new Set([...(state?.pendingDeletionIds ?? []), ...ids])] });
      };
      if (!unnamed.has(namespace)) continue;
      const learning = tx.objectStore('metadata').index('pool').getAllKeys([namespace, 'learning']);
      learning.onsuccess = () => { for (const id of learning.result) deleteCacheRecord(tx, id); };
    }
  };
}

export function storageError(error: unknown): CacheError {
  if (error instanceof CacheError) return error;
  return new CacheError(error instanceof DOMException && error.name === 'QuotaExceededError' ? 'QUOTA_EXCEEDED' : 'STORAGE_UNAVAILABLE');
}

/** All callbacks enqueue IDB work synchronously. Crypto always runs outside transactions. */
export async function cacheTransaction<T>(
  name: string, mode: IDBTransactionMode,
  run: (tx: IDBTransaction, result: (value: T) => void, fail: (error: CacheError) => void) => void,
  track?: (tx: IDBTransaction) => (() => void),
  schema: 'upgrade' | 'existing' = 'upgrade',
): Promise<T> {
  const db = await openCacheDatabase(name, schema);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction([...STORES], mode);
      let value: T;
      let failure: CacheError | null = null;
      const untrack = track?.(tx);
      const fail = (error: CacheError) => {
        failure = error;
        try { tx.abort(); } catch { /* Completion may already be queued. */ }
      };
      tx.oncomplete = () => { untrack?.(); resolve(value); };
      tx.onabort = () => { untrack?.(); reject(failure ?? storageError(tx.error)); };
      tx.onerror = () => { /* onabort owns the error so no partial success escapes. */ };
      try { run(tx, result => { value = result; }, fail); }
      catch (error) { fail(storageError(error)); }
    });
  } finally { db.close(); }
}
