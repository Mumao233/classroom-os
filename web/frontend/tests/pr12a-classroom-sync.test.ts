// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppDataProvider, type AppData } from '../src/features/data';
import { classroomSync, observeDrafts, shareDraftChanges, useClassroomSync } from '../src/features/classroom-sync';
import { assessProcessing, createDraftStore, type ProcessingInput } from '../src/domain/classroom';
import { flowItems, summarizeFlows, type PresentedFlows } from '../src/domain/flows';
import type { OfflineSyncRuntime, PendingDraft } from '../src/sync/runtime';
import { hasClassDraft } from '../src/cache/classroom-drafts';
import { cacheTransaction, DATABASE_NAME, DATABASE_VERSION } from '../src/cache/indexed-db';
import { namespaceOf, recordId, type CacheHeader } from '../src/cache/types';

vi.mock('../src/cache/indexed-db', async importOriginal => ({
  ...await importOriginal<typeof import('../src/cache/indexed-db')>(), cacheTransaction: vi.fn(),
}));

const complete: PresentedFlows = { capture: 'ended', upload: 'durable', asr: 'succeeded', ai: 'succeeded', sync: 'synced' };
const row = (state: PendingDraft['state'], classSessionId: string | null = 'a', error: string | null = null): PendingDraft => ({
  reference: { scope: 'drafts', objectId: 'd', operationId: 'o', generation: 2, revision: 3,
    ancestry: { classSessionId, courseId: 'course', semesterId: 'semester' } },
  state, error, conflictId: null,
});
const status = (pending: PendingDraft[], online = true, edited = false, stored: boolean | null = false) =>
  classroomSync('synced', pending, 'A', online, edited, stored);
const processing = (sync: PresentedFlows['sync'], unsavedEdit = false) => assessProcessing({
  session: { capture_ended_at: '2026-12-12T00:00:00Z', effective_capture_ms: 1000, flows: { ...complete, sync } } as ProcessingInput['session'],
  manifests: [{ missing_ranges: [], unknown_provider_ranges: [], audio_expires_at: null } as unknown as NonNullable<ProcessingInput['manifests']>[number]],
  localStopPending: false, localPendingChunks: 0, tasks: [], unsavedEdit,
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('PR-12a local sync projection', () => {
  it('distinguishes the current class, a fresh acknowledgement and a stale answer', () => {
    expect(status([row('conflict', 'b'), row('failed', null)])).toBe('synced');
    expect(status([], false)).toBe('unconfirmed');
    expect(status([], true, false, null)).toBe('unconfirmed');
    expect(status([], true, false, true)).toBe('unconfirmed');
    expect(status([row('syncing')])).toBe('syncing');
    expect(status([row('local_only')], false)).toBe('local_only');
    expect(status([row('local_only'), row('conflict')])).toBe('conflict');
    expect(status([row('failed', 'a', 'VALIDATION_FAILED')])).toBe('failed');
    expect(status([row('restricted')])).toBe('failed');
    expect(status([row('failed', 'a', 'RESULT_UNKNOWN')])).toBe('unconfirmed');
    expect(classroomSync('failed', [], 'a', true, false, false)).toBe('failed');
    expect(classroomSync('conflict', [], 'a', true, false, false)).toBe('conflict');
    expect(status([])).toBe('synced');
  });
  it('never calls a page edit durable, including a later edit after an older receipt', () => {
    const drafts = createDraftStore();
    drafts.set('A', 'question', 'sent', 'question');
    drafts.set('A', 'question', 'new', 'question');
    drafts.submitted('A', 'question', 'sent');
    drafts.set('B', 'body', 'other', 'document');
    drafts.set('B', 'note', 'note', 'document');
    expect(drafts.pendingEdits()).toBe(2);
    expect(drafts.pendingEdits('a')).toBe(1);
    expect(drafts.pendingEdits('B')).toBe(1);
    expect(drafts.pendingEdits('other')).toBe(0);
    expect(status([], false, drafts.pendingEdits('A') > 0)).toBe('editing');
    expect(processing('editing').canLeaveSafely).toBe(false);
    expect(processing('conflict', true).leaveWarning).toContain('当前页面');
    drafts.submitted('A', 'question', 'new');
    expect(drafts.pendingEdits('a')).toBe(0);
    expect(drafts.pendingEdits()).toBe(1);
  });
  it.each(['unconfirmed', 'editing', 'local_only', 'syncing', 'conflict', 'failed'] as const)(
    'keeps the other four flows and rejects completion when sync is %s', sync => {
      const flows = { ...complete, sync };
      expect(flowItems(flows).slice(0, 4)).toEqual(flowItems(complete).slice(0, 4));
      expect(flowItems(flows)[4].label).not.toBe('已同步');
      expect(processing(sync).complete).toBe(false);
      expect(processing(sync).items.find(item => item.key === 'sync')).toBeDefined();
      expect(summarizeFlows(flows).complete).toBe(false);
      expect(processing('synced').complete).toBe(true);
    },
  );
  it('subscribes to edits, actual queue changes, locks and ACKs without crossing classroom boundaries', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    let present = false;
    let pending: PendingDraft[] = [];
    const runtime = Object.assign(new EventTarget(), { snapshot: () => ({ unlocked: true, pending }) });
    const drafts = createDraftStore();
    const value = { classroom: { drafts }, online: true, offline: runtime,
      draftStatus: { channel: 'test', read: async (id: string) => id === 'a' && present } } as unknown as AppData;
    const { result, rerender } = renderHook(({ id, stale }) => useClassroomSync(id, 'synced', stale), {
      initialProps: { id: 'a', stale: false },
      wrapper: ({ children }: { children: ReactNode }) => createElement(AppDataProvider, { value, children }),
    });
    await waitFor(() => expect(result.current.sync).toBe('synced'));
    act(() => drafts.set('a', 'note', 'new text', 'doc'));
    expect(result.current.sync).toBe('editing');
    await act(async () => {
      drafts.set('a', 'note', '');
      present = true;
      pending = [row('local_only')];
      runtime.dispatchEvent(new Event('change'));
    });
    expect(result.current.sync).toBe('local_only');
    await act(async () => {
      pending = [];
      runtime.dispatchEvent(new Event('locked'));
      runtime.dispatchEvent(new Event('change'));
    });
    expect(result.current.sync).toBe('unconfirmed');
    rerender({ id: 'b', stale: false });
    await waitFor(() => expect(result.current.sync).toBe('synced'));
    rerender({ id: 'a', stale: false });
    expect(result.current.sync).toBe('unconfirmed');
    await act(async () => {
      present = false;
      runtime.dispatchEvent(new Event('change'));
    });
    await waitFor(() => expect(result.current.sync).toBe('synced'));
    rerender({ id: 'a', stale: true });
    expect(result.current.sync).toBe('unconfirmed');
  });
  it('does not let a stale empty observation win after a peer edit or a storage failure', async () => {
    const channels: Channel[] = [];
    class Channel {
      constructor(readonly name: string) { channels.push(this); }
      close = vi.fn();
      postMessage = vi.fn();
      onmessage?: () => void;
    }
    vi.stubGlobal('BroadcastChannel', Channel);
    const runtime = new EventTarget() as OfflineSyncRuntime;
    let answer!: (value: boolean) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = resolve; }))
      .mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('blocked'));
    const port = { read, channel: 'synthetic' };
    const end = shareDraftChanges(port, runtime);
    const store = observeDrafts(port, 'a');
    const notify = vi.fn();
    const stop = store.subscribe(notify);
    expect(store.snapshot()).toBeNull();
    runtime.dispatchEvent(new Event('change'));
    expect(channels[0].postMessage).toHaveBeenCalledWith('check');
    channels[1].onmessage!();
    answer(false);
    await waitFor(() => expect(store.snapshot()).toBe(true));
    window.dispatchEvent(new Event('focus'));
    expect(store.snapshot()).toBeNull();
    await Promise.resolve();
    expect(store.snapshot()).toBeNull();
    end();
    stop();
    expect(channels.every(channel => channel.close.mock.calls.length === 1)).toBe(true);
    window.dispatchEvent(new Event('focus'));
    runtime.dispatchEvent(new Event('change'));
    expect(channels[0].postMessage).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe('PR-12a locked metadata check', () => {
  it('never creates or migrates a database and refuses an incompatible schema', async () => {
    vi.stubGlobal('indexedDB', { databases: async () => [] });
    await expect(hasClassDraft('owner', 'device', 'A')).resolves.toBe(false);
    vi.stubGlobal('indexedDB', { databases: async () => [{ name: DATABASE_NAME, version: DATABASE_VERSION - 1 }] });
    await expect(hasClassDraft('owner', 'device', 'A')).rejects.toMatchObject({ code: 'UNSUPPORTED_SCHEMA' });
    expect(cacheTransaction).not.toHaveBeenCalled();
  });
  it('requests only current-device draft metadata and does not trust a mismatched header', async () => {
    const header: CacheHeader = { ...row('local_only').reference, ownerId: 'owner', deviceId: 'device',
      keyId: 'key', keyVersion: 1, schema: 2, objectType: 'sync_editor_recovery' };
    const namespace = namespaceOf({ ownerId: 'owner', deviceId: 'device', sessionId: '' });
    const record = { header, namespace, id: recordId(namespace, header) };
    vi.stubGlobal('indexedDB', { databases: async () => [{ name: DATABASE_NAME, version: DATABASE_VERSION }] });
    const reads: unknown[] = [];
    vi.mocked(cacheTransaction).mockImplementation((name, mode, run, _track, schema) => new Promise((done, fail) => {
      const tx = { objectStore: (store: string) => ({ index: (index: string) => ({
        getAll: (range: string[]) => {
          reads.push([name, mode, schema, store, index, range]);
          return { result: [record], set onsuccess(callback: () => void) { callback(); } };
        },
      }) }) };
      run(tx as unknown as IDBTransaction, done, fail);
    }));
    await expect(hasClassDraft('owner', 'device', 'A')).resolves.toBe(true);
    expect(reads).toEqual([[DATABASE_NAME, 'readonly', 'existing', 'metadata', 'pool', [namespace, 'drafts']]]);
    await expect(hasClassDraft('owner', 'device', 'B')).resolves.toBe(false);
    header.ownerId = 'another';
    await expect(hasClassDraft('owner', 'device', 'a')).rejects.toMatchObject({ code: 'CORRUPT_RECORD' });
  });
});
