import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discardExitInventory, readExitInventory } from '../src/cache/exit-inventory';
import { cacheTransaction } from '../src/cache/indexed-db';
import { CacheError, namespaceOf, recordId } from '../src/cache/types';
import type { CacheHeader, CacheMetadata } from '../src/cache/types';
import { exportDraftText } from '../src/sync/historical-recovery';
import type { OfflineSyncRuntime } from '../src/sync/runtime';

vi.mock('../src/cache/indexed-db', async importOriginal => ({
  ...await importOriginal<typeof import('../src/cache/indexed-db')>(), cacheTransaction: vi.fn(),
}));

function record(changes: Partial<CacheHeader> = {}): CacheMetadata {
  const header: CacheHeader = {
    ownerId: 'owner', deviceId: 'now', keyId: 'key', keyVersion: 1, schema: 2, scope: 'drafts',
    objectId: 'note', operationId: 'write', revision: 1, generation: 1,
    ancestry: { semesterId: null, courseId: null, classSessionId: null }, ...changes,
  };
  const namespace = namespaceOf({ ownerId: header.ownerId, deviceId: header.deviceId, sessionId: '' });
  return { namespace, id: recordId(namespace, header), header, bytes: 128, accessedAt: 100 };
}

const original = record();
const merged = record({ operationId: 'merge', generation: 2, resolutionOf: { operationId: 'write', revision: 1, generation: 1 } });
const editor = record({ objectId: 'branch', operationId: 'edit', objectType: 'sync_editor_recovery', recoveryFor: 'write' });
const earlier = record({ deviceId: 'before', keyId: 'previous' });
const audio = record({ scope: 'recording_recovery', operationId: undefined });
const learning = record({ scope: 'learning', operationId: undefined });
const foreign = record({ ownerId: 'owner2' });
const read = () => readExitInventory('owner', 'now', 'synthetic');
const rows: CacheMetadata[] = [];
const scans: string[] = [];
const removed: string[] = [];

beforeEach(() => {
  rows.length = scans.length = removed.length = 0;
  vi.stubGlobal('IDBKeyRange', { bound: (lower: string, upper: string) => ({ lower, upper }) });
  // Model the index range and log the stores touched. The workspace browser scenario uses actual IndexedDB.
  vi.mocked(cacheTransaction).mockImplementation((name, mode, run) => new Promise((done, fail) => {
    const tx = {
      objectStore: (store: string) => ({
        index: (index: string) => ({
          getAll: ({ lower, upper }: IDBKeyRange) => {
            scans.push([name, mode, store, index].join('/'));
            return {
              result: rows.filter(row => row.namespace >= lower && row.namespace <= upper),
              set onsuccess(callback: () => void) { callback(); },
            };
          },
        }),
        delete: (id: string) => removed.push(store + '/' + id),
      }),
    };
    run(tx as unknown as IDBTransaction, done, fail);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('INT-7b-2 exit inventory', () => {
  it('counts only the signed-in account without unlocking, preserving each export version of a shared slot', async () => {
    rows.push(foreign, learning);
    expect(await read()).toMatchObject({ current: 0, historical: 0, recordings: 0, currentDraftIds: [] });
    rows.push(original, merged, editor, earlier, audio);
    const found = await read();
    expect(found).toMatchObject({ current: 2, historical: 1, recordings: 1 });
    expect(new Set(found.currentDraftIds).size).toBe(3);
    expect(scans).toEqual(Array(2).fill('synthetic/readonly/metadata/namespace'));
    expect(removed).toEqual([]);
  });

  it('still reports a saved resolution after an interrupted acknowledgement removed its original', async () => {
    rows.push(merged);
    expect((await read()).current).toBe(1);
  });

  it('never treats a blocked database as empty', async () => {
    vi.mocked(cacheTransaction).mockRejectedValueOnce(new CacheError('DATABASE_BLOCKED'));
    await expect(read()).rejects.toMatchObject({ code: 'DATABASE_BLOCKED' });
  });

  it('rechecks and erases only the confirmed drafts in a single transaction', async () => {
    rows.push(original, merged, editor, earlier, audio, learning, foreign);
    const approved = await read();
    rows.push(record({ ownerId: 'another' }));
    await discardExitInventory('owner', 'now', approved, true, 'synthetic');
    expect(scans).toEqual(['synthetic/readonly/metadata/namespace', 'synthetic/readwrite/metadata/namespace']);
    expect(removed).toEqual([original, merged, editor, earlier].flatMap(row => ['records/' + row.id, 'metadata/' + row.id]));
  });

  it('preserves historical drafts during ordinary sign-out for separate recovery', async () => {
    rows.push(original, earlier);
    await discardExitInventory('owner', 'now', await read(), false, 'synthetic');
    expect(removed).toEqual(['records/' + original.id, 'metadata/' + original.id]);
  });

  it('refuses stale decisions after another tab replaces an operation without changing the count', async () => {
    rows.push(original, earlier);
    const approved = await read();
    rows[0] = record({ operationId: 'replacement' });
    const current = await read();
    expect(current.current).toBe(approved.current);
    expect(current.fingerprint).not.toBe(approved.fingerprint);
    await expect(discardExitInventory('owner', 'now', approved, false)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    await expect(discardExitInventory('owner', 'before', current, false)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    await expect(discardExitInventory('owner2', 'now', current, false)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(removed).toEqual([]);
  });

  it('refuses a metadata entry targeting a key outside the approved namespace', async () => {
    rows.push(original, earlier);
    const approved = await read();
    rows[1] = { ...earlier, id: foreign.id };
    await expect(read()).rejects.toMatchObject({ code: 'CORRUPT_RECORD' });
    await expect(discardExitInventory('owner', 'now', approved, false)).rejects.toMatchObject({ code: 'CORRUPT_RECORD' });
    expect(removed).toEqual([]);
  });
});

describe('INT-7b-2 authorized draft export', () => {
  function runtime() {
    const state = { unlocked: true, revocations: {}, pending: [original, merged].map(row => ({ reference: row.header })) };
    return {
      snapshot: () => structuredClone(state),
      draftReferencesForExport: vi.fn(async () => [original.header, merged.header]),
      readDraftPayload: vi.fn(async (reference: CacheHeader) => ({
        object_type: 'personal_revision', payload: { body_markdown: reference.operationId, personal_note: '补充' },
      })),
      listConflictDraftSources: vi.fn(async () => [{ source: original.header }]),
      readConflictDrafts: vi.fn(async () => [{ reference: editor.header, body: '未提交', note: '修改' }]),
      state,
    };
  }

  it('matches all inventory IDs including the merged result and the unsent editor branch', async () => {
    rows.push(original, merged, editor, earlier);
    const { items, withheld } = await exportDraftText(runtime() as unknown as OfflineSyncRuntime);
    expect(items.map(item => item.id)).toEqual((await read()).currentDraftIds);
    expect(items.map(item => item.text)).toEqual(['write\n\n## 个人补充\n\n补充', 'merge\n\n## 个人补充\n\n补充', '未提交\n\n## 个人补充\n\n修改']);
    expect(withheld).toBe(0);
    expect(removed).toEqual([]);
  });

  it('excludes refused sources and invalidates the whole file if a prior read loses authority', async () => {
    const offline = runtime();
    offline.readDraftPayload.mockRejectedValueOnce(new CacheError('GONE'));
    const partial = await exportDraftText(offline as unknown as OfflineSyncRuntime);
    expect(partial.withheld).toBe(1);
    expect(partial.items).toHaveLength(2);
    offline.listConflictDraftSources.mockImplementationOnce(async () => { offline.state.revocations = { note: 1 }; return []; });
    await expect(exportDraftText(offline as unknown as OfflineSyncRuntime)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    offline.state.unlocked = false;
    await expect(exportDraftText(offline as unknown as OfflineSyncRuntime)).rejects.toMatchObject({ code: 'LOCKED' });
  });
});
