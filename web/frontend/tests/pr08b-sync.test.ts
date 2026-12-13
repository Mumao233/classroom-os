import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { createRevocationLedger } from '../src/features/revocation';
import { watchOfflineRevocations } from '../src/app/offline-revocation';
import type { components } from '../src/generated/openapi';
import type { CacheAncestry, CacheReference, CacheWrite, DeletionNotice } from '../src/cache/types';
import { syncFingerprint } from '../src/sync/client';
import { AuthError } from '../src/api/auth-client';
import type { SyncOperation, SyncReceipt, SyncResolution, SyncTransport } from '../src/sync/client';
import { OfflineSyncRuntime, SyncError } from '../src/sync/runtime';
import { registerExitPage } from '../src/app/exit-page';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';
import { exportDraftText } from '../src/sync/historical-recovery';
import type { SyncCache } from '../src/sync/runtime';
import type { LearningReference } from '../src/sync/runtime';

type S = components['schemas'];
const id = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const ancestry = { semesterId: null, courseId: null, classSessionId: null };
const stamp = '2026-11-17T12:00:00Z';
const key = (reference: CacheReference) => JSON.stringify([reference.scope, reference.objectId, reference.revision, reference.generation]);
const operation = (number = 1): Extract<SyncOperation, { object_type: 'course' }> => ({ op_id: id(number), object_type: 'course', object_id: id(100), draft_id: id(200), base_revision: 1, payload: { base_revision: 1, name: `课程 ${number}` } });
const projection = (objectId = id(100), kind: S['BootstrapProjection']['object_type'] = 'course'): S['BootstrapProjection'] => ({ object_id: objectId, object_type: kind, revision: 1, parent_id: null, adopted_revision_id: null, updated_at: stamp });
const personalOperation = (contentRevisionId: string | null = id(800)): SyncOperation => ({ op_id: id(1), object_type: 'personal_revision', object_id: id(100), draft_id: id(200), base_revision: 1,
  payload: { base_revision: 1, base_content_revision_id: contentRevisionId, draft_id: id(200), body_markdown: 'SOURCE B PRIVATE DRAFT', personal_note: 'unique note' } });
const reviewRevision = (revisionId: string): S['ReviewRevision'] => ({ id: revisionId, document_id: id(100), revision: 1, kind: 'ai_candidate', created_at: stamp, updated_at: stamp,
  parent_revision_id: null, source_snapshot_id: id(810), raw_output_ref: null, body_markdown: 'SOURCE B PRIVATE BODY', structured_content: null, personal_note: '' });

class MemoryCache extends EventTarget implements SyncCache {
  records = new Map<string, { reference: CacheWrite; bytes: Uint8Array }>();
  events: string[] = [];
  denied = false;
  recoveryHeads = new Map<string, number>();
  lock() { this.events.push('lock'); this.dispatchEvent(new Event('locked')); }
  async lockForDeletion(ids: readonly string[]) { if (ids.length) { this.events.push('peer-lock'); this.lock(); } }
  async pendingDeletionIds() { return []; }
  close() { this.lock(); }
  async unlockScope() { this.events.push('unlock'); }
  async reconcileLearning(projections: S['BootstrapProjection'][], options: { preserveKeys?: boolean } = {}) {
    this.events.push('reconcile');
    if (!options.preserveKeys) this.lock();
    for (const [recordId, value] of this.records) {
      if (value.reference.scope === 'learning' && !projections.some(item => item.object_id === value.reference.objectId && item.revision === value.reference.revision)) this.records.delete(recordId);
    }
  }
  async pendingDraftReferences() { return [...this.records.values()].filter(value => value.reference.scope === 'drafts').map(value => structuredClone(value.reference)); }
  async put(reference: CacheWrite, bytes: Uint8Array) {
    if (this.denied) throw new SyncError('QUOTA_EXCEEDED');
    const previous = this.records.get(key(reference));
    if (previous && (JSON.stringify(previous.reference) !== JSON.stringify(reference) || Buffer.compare(previous.bytes, bytes))) throw new SyncError('REVISION_CONFLICT');
    this.records.set(key(reference), { reference: structuredClone(reference), bytes: new Uint8Array(bytes) });
  }
  async saveRecoveryDraft(reference: CacheWrite, bytes: Uint8Array) {
    if (this.denied) throw new SyncError('QUOTA_EXCEEDED');
    if ((this.recoveryHeads.get(reference.objectId) ?? 0) >= reference.generation) return;
    this.recoveryHeads.set(reference.objectId, reference.generation);
    for (const [id, record] of this.records) if (record.reference.objectType === 'sync_editor_recovery' && record.reference.objectId === reference.objectId) this.records.delete(id);
    this.records.set(key(reference), { reference: structuredClone(reference), bytes: new Uint8Array(bytes) });
  }
  async retryRecoveryDrafts() { return []; }
  async read(reference: CacheReference) { const value = this.records.get(key(reference)); return value ? new Uint8Array(value.bytes) : null; }
  async acknowledgeDraft(reference: CacheReference, opId: string) {
    const value = this.records.get(key(reference));
    if (value && value.reference.operationId !== opId) throw new SyncError('REVISION_CONFLICT');
    this.records.delete(key(reference));
  }
  async applyDeletion(_notice: DeletionNotice, options: { retainDrafts: true; completeFence?: boolean }) { if (!options.retainDrafts) throw new Error('Draft deletion'); this.events.push('delete'); this.lock(); }
}

async function receipt(op: SyncOperation, status: SyncReceipt['status'] = 'applied'): Promise<SyncReceipt> {
  return { op_id: op.op_id, operation: 'syncOperation', request_sha256: await syncFingerprint(op), status,
    object_id: op.object_id, revision: 2, conflict_id: status === 'conflict' ? id(300) : null, task_id: null, created_at: stamp };
}

function fixture() {
  const cache = new MemoryCache();
  const received: SyncOperation[] = [];
  const receipts = new Map<string, SyncReceipt>();
  let projections = [projection(), projection(id(101), 'class_session')];
  let sequence = 500;
  const transport: SyncTransport = {
    bootstrap: async () => ({ watermark: 'snapshot', generated_at: stamp, projection_complete: true, projections: structuredClone(projections), maximum_projection_count: 10000 }),
    changes: async () => ({ items: [], next_cursor: 'consumed', has_more: false }),
    deletion: async () => ({ id: id(400), revision: 1, created_at: stamp, updated_at: stamp, scope_type: 'course', scope_id: id(100), state: 'access_revoked', access_revoked_at: stamp, physical_completed_at: null, failure_code: null, moved_class_session_ids: [] }),
    receipt: async (opId, name) => { const value = receipts.get(opId); if (!value || value.operation !== name) throw new SyncError('NOT_FOUND'); return structuredClone(value); },
    push: async op => { received.push(structuredClone(op)); const saved = await receipt(op); receipts.set(op.op_id, saved); return { receipts: [saved], cursor: 'unconsumed-server-hint' }; },
    conflict: async () => ({ id: id(300), object_id: id(100), base_revision: 1, server_revision: 2, local_operation: operation(), server_content: { id: id(100) } as S['Course'], resolved: false }),
    reviewRevision: async revisionId => reviewRevision(revisionId),
    document: async documentId => ({ id: documentId, revision: 1, created_at: stamp, updated_at: stamp, class_session_id: id(101), kind: 'note', title: 'Personal note',
      adopted_revision_id: null, latest_personal_revision_id: null, candidate_revision_ids: [], understood: false, source_status: 'unchanged' }),
    resolve: async (conflictId, body, opId) => {
      const saved: SyncReceipt = { op_id: opId, operation: 'resolveConflict', request_sha256: await syncFingerprint({ conflict_id: conflictId, body }), status: 'applied', object_id: body.resolution === 'copy_to_new_note' ? id(900) : id(100), revision: 3, conflict_id: null, task_id: null, created_at: stamp };
      receipts.set(opId, saved); return saved;
    },
  };
  const runtime = new OfflineSyncRuntime(cache, transport, { enabled: true, newId: () => id(sequence++) });
  return { cache, runtime, transport, received, receipts, setProjections: (value: S['BootstrapProjection'][]) => { projections = value; } };
}

async function editableConflict(op: SyncOperation = operation()) {
  const f = fixture();
  if (op.object_type === 'personal_revision') f.setProjections([projection(id(100), 'review_document')]);
  await f.runtime.unlock(''); const reference = await f.runtime.enqueue(op, ancestry, 1);
  f.receipts.set(op.op_id, await receipt(op, 'conflict'));
  f.transport.conflict = async () => ({ id: id(300), object_id: id(100), base_revision: 1, server_revision: 2, local_operation: op,
    server_content: { id: id(100) } as S['Course'], resolved: false });
  await f.runtime.flush(); await f.runtime.inspectConflict(reference);
  return { ...f, reference };
}

describe('PR-08b encrypted operation queue', () => {
  it('stays disabled unless explicitly enabled', async () => {
    const f = fixture();
    const disabled = new OfflineSyncRuntime(f.cache, f.transport);
    await expect(disabled.unlock('')).rejects.toMatchObject({ code: 'DISABLED' });
    expect(f.cache.events).toEqual([]);
  });

  it('completes authority and learning reconciliation before key release', async () => {
    const f = fixture();
    await f.runtime.unlock('');
    expect(f.cache.events).toEqual(['lock', 'reconcile', 'lock', 'unlock']);
  });

  it('freezes mutable payload and ancestry before hashing or writing', async () => {
    const f = fixture(); await f.runtime.unlock('');
    const op = operation(); const parents: CacheAncestry = { ...ancestry };
    const pending = f.runtime.enqueue(op, parents, 1);
    if (op.object_type === 'course') op.payload.name = 'mutated';
    parents.courseId = id(999);
    const reference = await pending;
    expect((await f.runtime.readDraft(reference)).payload).toMatchObject({ name: '课程 1' });
    expect(reference.ancestry.courseId).toBeNull();
  });

  it('only acknowledges the submitted generation and ignores the push cursor hint', async () => {
    const f = fixture(); await f.runtime.unlock('');
    const first = await f.runtime.enqueue(operation(), ancestry, 1);
    let release!: (value: S['SyncResult']) => void;
    let sent!: () => void;
    const started = new Promise<void>(resolve => { sent = resolve; });
    f.transport.push = async () => { sent(); return new Promise(resolve => { release = resolve; }); };
    const flushing = f.runtime.flush(); await started;
    const next = await f.runtime.enqueue(operation(2), ancestry, 2);
    release({ receipts: [await receipt(operation())], cursor: 'ahead' }); await flushing;
    expect(await f.cache.read(first)).toBeNull();
    expect(await f.cache.read(next)).not.toBeNull();
    expect(f.runtime.snapshot().pending.map(value => value.reference.operationId)).toEqual([id(2)]);
    expect(f.runtime.snapshot().cursor).toBe('consumed');
  });

  it('recovers a committed write after its HTTP response is lost', async () => {
    const f = fixture(); await f.runtime.unlock('');
    await f.runtime.enqueue(operation(), ancestry, 1);
    let sends = 0;
    f.transport.push = async op => { sends++; f.receipts.set(op.op_id, await receipt(op)); throw new SyncError('RESULT_UNKNOWN'); };
    await f.runtime.flush(); expect(f.cache.records.size).toBe(1);
    await f.runtime.flush(); expect(f.cache.records.size).toBe(0); expect(sends).toBe(1);
  });

  it('retries the original operation only after a definitive missing receipt', async () => {
    const f = fixture(); await f.runtime.unlock('');
    await f.runtime.enqueue(operation(), ancestry, 1);
    f.transport.receipt = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    await f.runtime.flush(); expect(f.received).toHaveLength(0); expect(f.cache.records.size).toBe(1);
  });

  it.each(['request_sha256', 'op_id', 'object_id', 'operation'] as const)('retains the draft when receipt %s mismatches', async field => {
    const f = fixture(); await f.runtime.unlock('');
    await f.runtime.enqueue(operation(), ancestry, 1);
    // Inject a malformed successful response directly: the normal fixture filters by operation
    // and correctly turns a differently scoped receipt into NOT_FOUND before validation.
    const malformed = { ...await receipt(operation()), [field]: 'mismatch' };
    f.transport.receipt = async () => structuredClone(malformed);
    await f.runtime.flush(); expect(f.cache.records.size).toBe(1);
    expect(f.runtime.snapshot().pending[0].error).toBe('INVALID_RECEIPT'); expect(f.received).toHaveLength(0);
  });

  it('retains conflict, rejected, pending and deleted operations', async () => {
    for (const status of ['conflict', 'rejected', 'pending', 'deleted'] as const) {
      const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
      f.receipts.set(id(1), await receipt(operation(), status)); await f.runtime.flush();
      expect(f.cache.records.size).toBe(1);
      expect(f.runtime.snapshot().pending[0].state).toBe(status === 'conflict' ? 'conflict' : status === 'deleted' ? 'restricted' : 'failed');
    }
  });

  it('restores pending records after a new runtime opens the same encrypted store', async () => {
    const f = fixture(); await f.runtime.unlock(''); const reference = await f.runtime.enqueue(operation(), ancestry, 1); f.runtime.close();
    const next = new OfflineSyncRuntime(f.cache, f.transport, { enabled: true }); await next.unlock('');
    expect(await next.readDraft(reference)).toEqual(operation()); await next.flush(); expect(f.cache.records.size).toBe(0);
  });

  it('reconciles a different tab acknowledgement using the original receipt binding', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    const otherCache = new MemoryCache(); otherCache.records = f.cache.records;
    const other = new OfflineSyncRuntime(otherCache, f.transport, { enabled: true }); await other.unlock('');
    expect(other.snapshot().pending).toHaveLength(1);
    await f.runtime.flush(); expect(other.snapshot().pending).toHaveLength(1);
    await other.flush(); expect(other.snapshot().pending).toHaveLength(0); expect(f.received).toHaveLength(1);
  });

  it('reports missing local storage when no matching applied receipt can be established', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    f.cache.records.clear(); await f.runtime.flush();
    expect(f.runtime.snapshot().pending[0]).toMatchObject({ state: 'failed', error: 'DRAFT_UNAVAILABLE' });
    expect(f.received).toHaveLength(0);
    f.receipts.set(id(1), { ...await receipt(operation()), request_sha256: 'wrong' });
    await f.runtime.flush(); expect(f.runtime.snapshot().pending[0].error).toBe('INVALID_RECEIPT');
  });

  it('checks the authorization epoch after reconciling a missing shared record', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1); f.cache.records.clear();
    f.transport.receipt = async () => { f.cache.lock(); return receipt(operation()); };
    await expect(f.runtime.flush()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(f.runtime.snapshot().unlocked).toBe(false); expect(f.runtime.snapshot().pending).toEqual([]);
  });

  it('confirms another tab resolved the same preserved server conflict before clearing its stale row', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    f.receipts.set(id(1), await receipt(operation(), 'conflict')); await f.runtime.flush(); f.cache.records.clear();
    await f.runtime.flush(); expect(f.runtime.snapshot().pending[0].error).toBe('DRAFT_UNAVAILABLE');
    const conflict = f.transport.conflict;
    f.transport.conflict = async id => ({ ...await conflict(id), resolved: true });
    await f.runtime.flush(); expect(f.runtime.snapshot().pending).toEqual([]);
  });

  it('locks visible content and preserves unique ciphertext when the complete snapshot omits its object', async () => {
    const f = fixture(); await f.runtime.unlock(''); const reference = await f.runtime.enqueue(operation(), ancestry, 1);
    f.setProjections([]); await expect(f.runtime.flush()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(f.runtime.snapshot().unlocked).toBe(false); expect(f.cache.records.size).toBe(1);
    await expect(f.runtime.readDraft(reference)).rejects.toMatchObject({ code: 'LOCKED' });
    await f.runtime.unlock('');
    expect(f.runtime.snapshot().pending[0].state).toBe('restricted'); expect(f.cache.records.size).toBe(1);
    await expect(f.runtime.readDraft(reference)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' }); expect(f.received).toHaveLength(0);
  });

  it('INT fix A1: closes the moved-out classrooms first and lifts the fence only with the scope', async () => {
    const f = fixture(); await f.runtime.unlock('');
    const applied: Array<[string, string, boolean]> = [];
    let failOnce = true;
    f.cache.applyDeletion = async (notice, options) => {
      if (notice.object_type === 'class_session' && notice.object_id === id(152) && failOnce) { failOnce = false; throw new SyncError('STORAGE_UNAVAILABLE'); }
      applied.push([notice.object_type, notice.object_id, options.completeFence === true]); f.cache.lock();
    };
    const detail = f.transport.deletion;
    f.transport.deletion = async deletionId => ({ ...await detail(deletionId), moved_class_session_ids: [id(151), id(152)] });
    f.transport.changes = async cursor => ({ items: cursor === 'consumed' ? [{ event_id: id(401), object_type: 'deletion' as const, object_id: id(400), revision: 1, deleted: true }] : [],
      next_cursor: 'after-deletion', has_more: false });
    // Interrupted after the first classroom: the scope (and with it the fence) is not completed, the cursor stays.
    await f.runtime.pollChanges();
    expect(applied).toEqual([['class_session', id(151), false]]);
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
    // The next pass applies the whole detail again, then completes the fence and advances.
    applied.length = 0;
    await f.runtime.unlock('');
    expect(applied).toEqual([['class_session', id(151), false], ['class_session', id(152), false], ['course', id(100), true]]);
    expect(f.runtime.snapshot().cursor).toBe('after-deletion');
  });

  it.each([undefined, [id(151), id(151)], ['not-a-uuid'], null])('INT fix A1: an invalid moved list keeps the fence %#', async moved => {
    const f = fixture(); await f.runtime.unlock('');
    const applied: string[] = [];
    f.cache.applyDeletion = async notice => { applied.push(notice.object_id); };
    const detail = f.transport.deletion;
    f.transport.deletion = async deletionId => {
      const { moved_class_session_ids: _drop, ...rest } = await detail(deletionId); void _drop;
      return (moved === undefined ? rest : { ...rest, moved_class_session_ids: moved }) as never;
    };
    f.transport.changes = async cursor => ({ items: cursor === 'consumed' ? [{ event_id: id(401), object_type: 'deletion' as const, object_id: id(400), revision: 1, deleted: true }] : [],
      next_cursor: 'after-deletion', has_more: false });
    await f.runtime.pollChanges();
    expect(applied).toEqual([]);
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
  });

  it('consumes intervening deletion events from the old cursor when a new bootstrap advances', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    const bootstrap = f.transport.bootstrap;
    f.transport.bootstrap = async () => ({ ...await bootstrap(), watermark: 'after-deletion', projections: [] });
    const cursors: string[] = [];
    f.transport.changes = async cursor => {
      cursors.push(cursor);
      return { items: cursor === 'consumed' ? [{ event_id: id(401), object_type: 'deletion' as const, object_id: id(400), revision: 1, deleted: true }] : [], next_cursor: 'after-deletion', has_more: false };
    };
    await expect(f.runtime.flush()).rejects.toMatchObject({ code: 'LOCKED' });
    expect(cursors).toEqual(['consumed']); expect(f.cache.events).toContain('delete');
    expect(f.runtime.snapshot().cursor).toBe('after-deletion'); expect(f.cache.records.size).toBe(1); expect(f.received).toHaveLength(0);
  });

  it('locks before deletion detail arrives and retries the same cursor after a detail outage', async () => {
    const f = fixture(); await f.runtime.unlock('');
    const reference = await f.runtime.enqueue(operation(), ancestry, 1);
    const saved = structuredClone(f.cache.records.get(key(reference)));
    const cursors: string[] = [];
    f.transport.changes = async cursor => {
      cursors.push(cursor);
      return { items: [{ event_id: id(401), object_type: 'deletion', object_id: id(400), revision: 1, deleted: true }],
        next_cursor: 'after-deletion', has_more: false };
    };
    const readDeletion = f.transport.deletion;
    let started!: () => void;
    let fail!: (error: AuthError) => void;
    const detailStarted = new Promise<void>(resolve => { started = resolve; });
    f.transport.deletion = () => new Promise((_, reject) => { fail = reject; started(); });

    const polling = f.runtime.pollChanges();
    await detailStarted;
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
    await expect(f.runtime.readDraft(reference)).rejects.toMatchObject({ code: 'LOCKED' });
    expect(f.cache.events).not.toContain('delete');
    fail(new AuthError('STORAGE_UNAVAILABLE'));
    await polling;
    expect(f.runtime.snapshot().cursor).toBe('consumed');

    f.transport.deletion = readDeletion;
    await f.runtime.unlock('');
    expect(cursors).toEqual(['consumed', 'consumed']);
    expect(f.runtime.snapshot()).toMatchObject({ cursor: 'after-deletion', pending: [{ state: 'restricted', reference }] });
    expect(f.cache.records.get(key(reference))).toEqual(saved);
    expect(f.received).toHaveLength(0);
  });

  it('retains the initial watermark when a newer bootstrap follows an unread deletion', async () => {
    const f = fixture();
    const cursors: string[] = [];
    f.transport.changes = async cursor => {
      cursors.push(cursor);
      return { items: cursor === 'snapshot' ? [{ event_id: id(401), object_type: 'deletion', object_id: id(400), revision: 1, deleted: true }] : [],
        next_cursor: 'after-deletion', has_more: false };
    };
    const readDeletion = f.transport.deletion;
    f.transport.deletion = async () => { throw new AuthError('NOT_FOUND', 404); };
    await expect(f.runtime.unlock('')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'snapshot' });
    const bootstrap = f.transport.bootstrap;
    f.transport.bootstrap = async () => ({ ...await bootstrap(), watermark: 'after-deletion' });
    f.transport.deletion = readDeletion;
    await f.runtime.unlock('');
    expect(cursors).toEqual(['snapshot', 'snapshot']);
    expect(f.cache.events.lastIndexOf('delete')).toBeLessThan(f.cache.events.lastIndexOf('unlock'));
    expect(f.runtime.snapshot().cursor).toBe('after-deletion');
  });

  it('locks the open view when local deletion fence storage cannot be read', async () => {
    const f = fixture(); await f.runtime.unlock('');
    const reference = await f.runtime.enqueue(operation(), ancestry, 1);
    f.cache.pendingDeletionIds = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    let requested = false;
    f.transport.changes = async () => { requested = true; throw new Error('Unexpected feed request'); };
    await f.runtime.pollChanges();
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
    expect(requested).toBe(false);
    await expect(f.runtime.readDraft(reference)).rejects.toMatchObject({ code: 'LOCKED' });
    expect(f.cache.records.size).toBe(1);
  });

  it('does not persist a deletion ID from a malformed changes page', async () => {
    const f = fixture(); await f.runtime.unlock('');
    const changes = f.transport.changes;
    const fences: string[][] = [];
    f.cache.lockForDeletion = async ids => { fences.push([...ids]); };
    f.transport.changes = async () => ({ items: [{ event_id: 'invalid event ID', object_type: 'deletion',
      object_id: id(400), revision: 1, deleted: true }], next_cursor: 'invalid-page', has_more: false });
    await f.runtime.pollChanges();
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
    expect(fences).toEqual([]);
    f.transport.changes = changes;
    await f.runtime.unlock('');
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: true, cursor: 'consumed' });
  });

  it('fences a valid deletion before rejecting its malformed page neighbor', async () => {
    const f = fixture(); await f.runtime.unlock('');
    const pending: string[] = [];
    f.cache.lockForDeletion = async ids => { pending.push(...ids); f.cache.lock(); };
    const correct = { event_id: id(401), object_type: 'deletion' as const, object_id: id(400), revision: 1, deleted: true };
    f.transport.changes = async () => ({ items: [correct, { ...correct, event_id: 'invalid', object_id: id(402) }],
      next_cursor: 'bad-page', has_more: false });
    await f.runtime.pollChanges();
    expect(pending).toEqual([correct.object_id]);
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
  });

  it('locks a malformed page even if writing a known deletion fence fails', async () => {
    const f = fixture(); await f.runtime.unlock('');
    f.cache.lockForDeletion = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    const correct = { event_id: id(401), object_type: 'deletion' as const, object_id: id(400), revision: 1, deleted: true };
    f.transport.changes = async () => ({ items: [correct, { ...correct, event_id: 'invalid' }],
      next_cursor: 'bad-page', has_more: false });
    await f.runtime.pollChanges();
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
  });

  it.each([{ next_cursor: '', has_more: false }, { next_cursor: 'consumed', has_more: true }])(
    'fences valid items even when the page cursor cannot advance %#', async pagination => {
      const f = fixture(); await f.runtime.unlock('');
      const pending: string[] = [];
      f.cache.lockForDeletion = async ids => { pending.push(...ids); f.cache.lock(); };
      const change = { event_id: id(401), object_type: 'deletion' as const, object_id: id(400), revision: 1, deleted: true };
      f.transport.changes = async () => ({ items: [change], ...pagination });
      await f.runtime.pollChanges();
      expect(pending).toEqual([change.object_id]);
      expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
    },
  );

  it('resumes from the last completed page after the bounded catch-up limit', async () => {
    const f = fixture();
    const cursors: string[] = [];
    f.transport.changes = async cursor => {
      cursors.push(cursor);
      const next = cursor === 'snapshot' ? 1 : Number(cursor.slice('page-'.length)) + 1;
      return { items: [], next_cursor: `page-${next}`, has_more: next < 102 };
    };
    await expect(f.runtime.unlock('')).rejects.toMatchObject({ code: 'CAPACITY_EXCEEDED' });
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'page-100' });
    await f.runtime.unlock('');
    expect(cursors.slice(99)).toEqual(['page-99', 'page-100', 'page-101']);
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: true, cursor: 'page-102' });
  });

  it('locks an open view after cursor expiry and rebuilds only during a fresh unlock', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    f.transport.changes = async cursor => {
      if (cursor === 'consumed') throw new SyncError('CURSOR_EXPIRED');
      return { items: [], next_cursor: 'fresh', has_more: false };
    };
    await expect(f.runtime.flush()).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: null });
    expect(f.cache.records.size).toBe(1); expect(f.received).toHaveLength(0);
    f.setProjections([]); await f.runtime.unlock('');
    expect(f.runtime.snapshot().pending[0].state).toBe('restricted'); expect(f.cache.records.size).toBe(1);
  });

  it('applies deletion before unlocking and retains unique drafts', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    f.transport.changes = async () => ({ items: [{ event_id: id(401), object_type: 'deletion', object_id: id(400), revision: 1, deleted: true }], next_cursor: 'deleted', has_more: false });
    await f.runtime.unlock(''); expect(f.cache.records.size).toBe(1); expect(f.runtime.snapshot().pending[0].state).toBe('restricted');
    expect(f.cache.events.lastIndexOf('delete')).toBeLessThan(f.cache.events.lastIndexOf('unlock'));
  });

  it('keeps the editor input responsibility explicit when persistence fails', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1); f.cache.denied = true;
    await expect(f.runtime.enqueue(operation(2), ancestry, 2)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect(f.cache.records.size).toBe(1); expect(f.runtime.snapshot().pending).toHaveLength(1);
  });

  it('refuses malformed bootstrap and unknown operation kinds', async () => {
    const f = fixture(); f.transport.bootstrap = async () => ({ projection_complete: false } as unknown as S['SyncBootstrap']);
    await expect(f.runtime.unlock('')).rejects.toMatchObject({ code: 'INCOMPATIBLE_CLIENT' });
    const other = fixture(); await other.runtime.unlock('');
    await expect(other.runtime.enqueue({ ...operation(), object_type: 'unknown' } as unknown as SyncOperation, ancestry, 1)).rejects.toMatchObject({ code: 'INVALID_SYNC_OPERATION' });
  });

  it('never reopens after an external lock arrives during authority fetch', async () => {
    const f = fixture(); const original = f.transport.bootstrap;
    f.transport.bootstrap = async () => { f.cache.lock(); return original(); };
    await expect(f.runtime.unlock('')).rejects.toMatchObject({ code: 'LOCKED' }); expect(f.cache.events).not.toContain('unlock');
  });

  it('does not discard a newer snapshot projection when an older event arrives', async () => {
    const f = fixture(); f.setProjections([{ ...projection(), revision: 3 }]);
    f.transport.changes = async () => ({ items: [{ event_id: id(600), object_type: 'course', object_id: id(100), revision: 2, deleted: false }], next_cursor: 'older-event', has_more: false });
    await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1); expect(f.cache.records.size).toBe(1);
  });

  it.each(['use_server', 'edited_merge', 'copy_to_new_note'] as const)('persists and confirms explicit %s resolution', async resolution => {
    const f = fixture(); await f.runtime.unlock(''); const reference = await f.runtime.enqueue(operation(), ancestry, 1);
    f.receipts.set(id(1), await receipt(operation(), 'conflict')); await f.runtime.flush();
    const body: SyncResolution = { base_revision: 2, resolution };
    if (resolution === 'copy_to_new_note') body.destination_class_session_id = id(101);
    if (resolution === 'edited_merge') body.merged_operation = { ...operation(3), base_revision: 2, payload: { base_revision: 2, name: 'merged' } };
    await f.runtime.resolve(reference, body, 2); expect(f.cache.records.size).toBe(0);
  });

  it('recovers a lost resolution response without resending the resolution', async () => {
    const f = fixture(); await f.runtime.unlock(''); const reference = await f.runtime.enqueue(operation(), ancestry, 1);
    f.receipts.set(id(1), await receipt(operation(), 'conflict')); await f.runtime.flush();
    const resolve = f.transport.resolve; let calls = 0;
    f.transport.resolve = async (...args) => { calls++; await resolve(...args); throw new SyncError('RESULT_UNKNOWN'); };
    await f.runtime.resolve(reference, { base_revision: 2, resolution: 'use_server' }, 2); expect(f.cache.records.size).toBe(2);
    await f.runtime.flush(); expect(f.cache.records.size).toBe(0); expect(calls).toBe(1);
  });

  it('explicitly rechecks a second CAS conflict and retains the submitted merge until confirmation', async () => {
    const f = fixture(); await f.runtime.unlock(''); const reference = await f.runtime.enqueue(operation(), ancestry, 1);
    f.receipts.set(id(1), await receipt(operation(), 'conflict')); await f.runtime.flush();
    const resolve = f.transport.resolve;
    f.transport.resolve = async () => { throw new SyncError('REVISION_CONFLICT'); };
    await f.runtime.resolve(reference, { base_revision: 2, resolution: 'edited_merge', merged_operation: { ...operation(3), base_revision: 2, payload: { base_revision: 2, name: 'unique merged draft' } } }, 2);
    expect(f.cache.records.size).toBe(2);
    let newest: SyncOperation = operation();
    f.transport.push = async op => { newest = structuredClone(op); const value = await receipt(op, 'conflict'); f.receipts.set(op.op_id, value); return { receipts: [value], cursor: 'hint' }; };
    const conflict = f.transport.conflict;
    f.transport.conflict = async () => ({ ...await conflict(id(300)), local_operation: newest, server_revision: newest.op_id === id(1) ? 2 : 3 });
    const next = await f.runtime.recheckConflict(reference, 3);
    expect((await f.runtime.readDraft(next)).payload).toMatchObject({ name: 'unique merged draft' });
    expect(f.cache.records.size).toBe(3);
    f.transport.resolve = resolve;
    await f.runtime.resolve(next, { base_revision: 3, resolution: 'use_server' }, 4);
    expect(f.cache.records.size).toBe(0);
  });

  it('does not create a new operation to recheck an unknown submission', async () => {
    const f = fixture(); await f.runtime.unlock(''); const reference = await f.runtime.enqueue(operation(), ancestry, 1);
    await expect(f.runtime.recheckConflict(reference, 2)).rejects.toMatchObject({ code: 'CONFLICT_UNAVAILABLE' });
    expect(f.cache.records.size).toBe(1); expect(f.received).toHaveLength(0);
  });

  it('locks on background deletion while retaining the encrypted queue', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    f.transport.changes = async () => ({ items: [{ event_id: id(401), object_type: 'deletion', object_id: id(400), revision: 1, deleted: true }], next_cursor: 'deleted', has_more: false });
    await f.runtime.pollChanges(); expect(f.runtime.snapshot().unlocked).toBe(false); expect(f.cache.records.size).toBe(1);
  });

  it('retains the current key deadline on a network outage and locks on definitive rejection', async () => {
    const f = fixture(); await f.runtime.unlock('');
    f.transport.changes = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    await f.runtime.pollChanges(); expect(f.runtime.snapshot().unlocked).toBe(true);
    f.transport.changes = async () => { throw new SyncError('FORBIDDEN'); };
    await f.runtime.pollChanges(); expect(f.runtime.snapshot().unlocked).toBe(false);
  });

  it('refreshes ordinary changed metadata without rebasing or losing a newer local generation', async () => {
    const f = fixture(); await f.runtime.unlock(''); const reference = await f.runtime.enqueue(operation(2), ancestry, 2);
    f.setProjections([{ ...projection(), revision: 2 }, projection(id(101), 'class_session')]);
    f.transport.changes = async () => ({ items: [{ event_id: id(700), object_type: 'course', object_id: id(100), revision: 2, deleted: false }], next_cursor: 'newer-metadata', has_more: false });
    await f.runtime.pollChanges(); expect(f.runtime.snapshot().unlocked).toBe(true);
    const saved = await f.runtime.readDraft(reference); expect(saved.base_revision).toBe(1); expect(saved.payload).toMatchObject({ name: '课程 2' });
  });

  it('does not skip revocation that arrives while changed metadata is being refreshed', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    const bootstrap = f.transport.bootstrap;
    f.transport.bootstrap = async () => ({ ...await bootstrap(), watermark: 'after-revocation', projections: [{ ...projection(id(101), 'class_session'), revision: 2 }] });
    const cursors: string[] = [];
    f.transport.changes = async cursor => {
      cursors.push(cursor);
      if (cursor === 'consumed') return { items: [{ event_id: id(705), object_type: 'class_session', object_id: id(101), revision: 2, deleted: false }], next_cursor: 'before-revocation', has_more: false };
      return { items: cursor === 'before-revocation' ? [{ event_id: id(706), object_type: 'course' as const, object_id: id(100), revision: 1, deleted: true }] : [], next_cursor: 'after-revocation', has_more: false };
    };
    await f.runtime.pollChanges();
    expect(cursors).toEqual(['consumed', 'before-revocation']); expect(f.cache.events).toContain('delete');
    expect(f.runtime.snapshot().unlocked).toBe(false); expect(f.cache.records.size).toBe(1); expect(f.received).toHaveLength(0);
  });

  it('tracks draft and learning authorization separately and preserves the draft grant when adding learning', async () => {
    const f = fixture(); await f.runtime.unlockLearning('');
    expect(f.runtime.snapshot().unlocked).toBe(false); expect(f.runtime.snapshot().unlockedScopes).toEqual(['learning']);
    await expect(f.runtime.enqueue(operation(), ancestry, 1)).rejects.toMatchObject({ code: 'LOCKED' });
    await f.runtime.unlock(''); const draft = await f.runtime.enqueue(operation(), ancestry, 1);
    await f.runtime.unlockLearning(''); expect(f.runtime.snapshot().unlockedScopes).toEqual(['drafts', 'learning']);
    expect(await f.runtime.readDraft(draft)).toEqual(operation());
  });

  it('requires exact authorized cloud hydration before persisting learning content', async () => {
    const f = fixture(); await f.runtime.unlockLearning('');
    const reference: LearningReference = { scope: 'learning', objectType: 'course', objectId: id(100), revision: 1, generation: 1, ancestry };
    await expect(f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 2, bytes: new TextEncoder().encode('wrong') }))).rejects.toMatchObject({ code: 'INVALID_HYDRATION' });
    expect(f.cache.records.size).toBe(0);
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, bytes: new TextEncoder().encode('cloud') }));
    expect(new TextDecoder().decode((await f.runtime.readLearning(reference))!)).toBe('cloud');
    await expect(f.runtime.readLearning({ ...reference, objectType: 'review_document' })).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
  });

  it('invalidates learning on a normal update while retaining pending personal input', async () => {
    const f = fixture(); await f.runtime.unlock(''); const draft = await f.runtime.enqueue(operation(), ancestry, 1); await f.runtime.unlockLearning('');
    const reference: LearningReference = { scope: 'learning', objectType: 'course', objectId: id(100), revision: 1, generation: 1, ancestry };
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, bytes: new TextEncoder().encode('old cloud') }));
    f.setProjections([{ ...projection(), revision: 2 }, projection(id(101), 'class_session')]);
    f.transport.changes = async () => ({ items: [{ event_id: id(700), object_type: 'course', object_id: id(100), revision: 2, deleted: false }], next_cursor: 'newer', has_more: false });
    await f.runtime.pollChanges(); await expect(f.runtime.readLearning(reference)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    expect(await f.runtime.readDraft(draft)).toEqual(operation());
    expect(await f.runtime.readLearning({ ...reference, revision: 2 })).toBeNull();
  });

  it('treats a source-derived document deletion as persistent revocation and retains the draft ciphertext', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.enqueue(operation(), ancestry, 1);
    f.transport.changes = async () => ({ items: [{ event_id: id(702), object_type: 'review_document', object_id: id(100), revision: 1, deleted: true }], next_cursor: 'source-revoked', has_more: false });
    await f.runtime.pollChanges(); expect(f.runtime.snapshot().unlockedScopes).toEqual([]); expect(f.cache.records.size).toBe(1);
  });

  it('keeps a partially revoked source draft restricted after a fresh unlock and runtime reload', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document'), projection(id(101), 'class_session')]);
    await f.runtime.unlock(''); await f.runtime.readReviewRevision(id(100), id(800));
    const reference = await f.runtime.enqueue(personalOperation(), ancestry, 1);
    f.receipts.set(id(1), await receipt(personalOperation(), 'conflict'));
    f.transport.conflict = async () => ({ id: id(300), object_id: id(100), base_revision: 1, server_revision: 2, local_operation: personalOperation(), server_content: reviewRevision(id(800)), resolved: false });
    await f.runtime.flush(); expect((await f.runtime.inspectConflict(reference)).server_content).toMatchObject({ body_markdown: 'SOURCE B PRIVATE BODY' });
    f.transport.reviewRevision = async () => { throw new SyncError('NOT_FOUND'); };
    f.transport.conflict = async () => { throw new SyncError('NOT_FOUND'); };
    f.transport.changes = async () => ({ items: [{ event_id: id(820), object_type: 'review_document', object_id: id(100), revision: 1, deleted: false }], next_cursor: 'partial-revocation', has_more: false });
    await f.runtime.pollChanges(); expect(f.runtime.snapshot().unlocked).toBe(false); expect(f.cache.events).not.toContain('delete');
    f.transport.changes = async () => ({ items: [], next_cursor: 'partial-revocation', has_more: false });
    await f.runtime.unlock(''); expect(f.runtime.snapshot().pending[0].state).toBe('restricted');
    await expect(f.runtime.readDraft(reference)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    f.runtime.close(); const next = new OfflineSyncRuntime(f.cache, f.transport, { enabled: true }); await next.unlock('');
    await expect(next.readDraft(reference)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    expect(next.snapshot().pending[0].state).toBe('restricted'); expect(f.cache.records.size).toBe(1); expect(f.received).toHaveLength(0);
  });

  it('replays only the exact personal write to recover a reauthorized comparison', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    const op = personalOperation();
    await f.runtime.unlock('');
    const reference = await f.runtime.enqueue(op, ancestry, 4);
    const saved = structuredClone(f.cache.records.get(key(reference)));
    const originalReceipt = await receipt(op, 'conflict');
    f.receipts.set(op.op_id, originalReceipt);
    let reauthorized = false;
    let recovered = false;
    let detailReads = 0;
    const pushes: [SyncOperation, string][] = [];
    f.transport.conflict = async () => {
      detailReads++;
      if (!reauthorized) throw new AuthError('NOT_FOUND', 404);
      if (!recovered) throw new AuthError('INCOMPATIBLE_CLIENT', 409);
      return { id: id(300), object_id: id(100), base_revision: 1, server_revision: 2,
        server_content: reviewRevision(id(801)), local_operation: op, resolved: false };
    };
    f.transport.push = async (value, batchId) => {
      pushes.push([structuredClone(value), batchId]);
      recovered = true;
      return { receipts: [originalReceipt], cursor: 'unconsumed-server-hint' };
    };

    await f.runtime.flush();
    await expect(f.runtime.inspectConflict(reference)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    expect(pushes).toEqual([]);
    expect(f.cache.records.get(key(reference))).toEqual(saved);
    reauthorized = true;
    await f.runtime.unlock(''); await f.runtime.flush();
    expect(pushes).toEqual([]);
    await expect(f.runtime.inspectConflict(reference)).resolves.toMatchObject({
      id: originalReceipt.conflict_id, local_operation: op, server_content: { id: id(801) }, server_revision: 2,
    });
    expect(pushes).toEqual([[op, op.op_id]]);
    expect(detailReads).toBe(3);
    expect(f.runtime.snapshot()).toMatchObject({ cursor: 'consumed', pending: [{ reference, state: 'conflict' }] });
    expect(f.cache.records.get(key(reference))).toEqual(saved);
  });

  it('does not fetch or acknowledge a repaired comparison if authorization changes during the replay', async () => {
    const op = personalOperation();
    const f = await editableConflict(op);
    let detailReads = 0;
    f.transport.conflict = async () => { detailReads++; throw new AuthError('INCOMPATIBLE_CLIENT', 409); };
    f.transport.push = async () => { f.cache.lock(); return { receipts: [await receipt(op, 'conflict')], cursor: 'late' }; };
    await expect(f.runtime.inspectConflict(f.reference)).rejects.toMatchObject({ code: 'LOCKED' });
    expect(detailReads).toBe(1);
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, cursor: 'consumed' });
    expect(f.cache.records.get(key(f.reference))?.reference).toEqual(f.reference);
  });

  it('never acknowledges a legacy comparison replay with a mismatched conflict receipt', async () => {
    const op = personalOperation();
    const f = await editableConflict(op);
    let detailReads = 0;
    f.transport.conflict = async () => { detailReads++; throw new AuthError('INCOMPATIBLE_CLIENT', 409); };
    f.transport.push = async () => ({ receipts: [await receipt(op, 'applied')], cursor: 'unconsumed-server-hint' });
    await expect(f.runtime.inspectConflict(f.reference)).rejects.toMatchObject({ code: 'INVALID_RECEIPT' });
    expect(detailReads).toBe(1);
    expect(f.cache.records.get(key(f.reference))?.reference).toEqual(f.reference);
  });

  it('locks a conflicted draft and an in-flight export on a workspace cascade before the next offline poll', async () => {
    const f = await editableConflict(personalOperation());
    const ledger = createRevocationLedger({ client: new QueryClient(), accountKey: 'student:session' });
    const stop = watchOfflineRevocations(ledger, f.runtime, id(980));
    try {
      f.transport.reviewRevision = f.transport.conflict = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
      expect((await exportDraftText(f.runtime)).items[0].text).toContain('SOURCE B PRIVATE DRAFT');
      const started = exportDraftText(f.runtime);
      ledger.applyScopeReceipt({ kind: 'course', id: id(990), mode: 'cascade' });
      expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, unlockedScopes: [], pending: [] });
      await expect(started).rejects.toMatchObject({ code: 'LOCKED' });
      await expect(exportDraftText(f.runtime)).rejects.toMatchObject({ code: 'LOCKED' });
      await expect(f.runtime.readDraftPayload(f.reference)).rejects.toMatchObject({ code: 'LOCKED' });
      expect(f.cache.records.size).toBe(1);
      expect(f.received).toHaveLength(0);
      f.setProjections([]);
      await f.runtime.unlock('');
      expect(f.runtime.snapshot().pending[0].state).toBe('restricted');
      await expect(f.runtime.readDraftPayload(f.reference)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
      expect(f.cache.records.size).toBe(1);
    } finally { stop(); f.runtime.close(); }
  });

  it('narrows a learning-only denial to the named document but always closes the draft window', async () => {
    const f = fixture();
    f.setProjections([projection(id(100), 'review_document'), projection(id(101), 'review_document')]);
    await f.runtime.unlockLearning('');
    f.runtime.lockNow(id(100));
    expect(f.runtime.snapshot().unlockedScopes).toEqual(['learning']);
    expect(f.runtime.snapshot().revocations).toEqual({ [id(100)]: 1 });
    await f.runtime.unlock('');
    f.runtime.lockNow(id(100));
    expect(f.runtime.snapshot().unlockedScopes).toEqual([]);
  });

  it('locks matching tabs without rebroadcast, affecting neither another account nor a detached runtime', async () => {
    const ledger = createRevocationLedger({ client: new QueryClient(), accountKey: 'student:session' });
    const peer = createRevocationLedger({ client: new QueryClient(), accountKey: 'student:session' });
    const a = fixture(), b = fixture(), other = fixture(), closed = fixture();
    const owner = crypto.randomUUID();
    const stops = [watchOfflineRevocations(ledger, a.runtime, owner), watchOfflineRevocations(peer, b.runtime, owner),
      watchOfflineRevocations(peer, other.runtime, crypto.randomUUID())];
    watchOfflineRevocations(ledger, closed.runtime, owner)();
    try {
      for (const runtime of [a.runtime, b.runtime, other.runtime, closed.runtime]) await runtime.unlock('');
      ledger.revokeClass(id(101));
      expect(a.runtime.snapshot().unlocked).toBe(false);
      await vi.waitFor(() => expect(b.runtime.snapshot().unlocked).toBe(false));
      await a.runtime.unlock('');
      expect(other.runtime.snapshot().unlocked).toBe(true);
      expect(closed.runtime.snapshot().unlocked).toBe(true);
      expect(a.runtime.snapshot().unlocked).toBe(true);
    } finally {
      for (const stop of stops) stop();
      for (const runtime of [a.runtime, b.runtime, other.runtime, closed.runtime]) runtime.close();
    }
  });

  it.each(['drafts', 'learning'] as const)('rejects a %s unlock racing an external denial during reconciliation', async scope => {
    const f = fixture();
    f.cache.reconcileLearning = async () => { f.runtime.lockNow(); };
    await expect(scope === 'drafts' ? f.runtime.unlock('') : f.runtime.unlockLearning('')).rejects.toMatchObject({ code: 'LOCKED' });
    expect(f.cache.events).not.toContain('unlock');
    expect(f.runtime.snapshot().unlockedScopes).toEqual([]);
  });

  it('uses exact authority only for its current unlock epoch and permits previously authorized offline drafts', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]); await f.runtime.unlock('');
    await f.runtime.readReviewRevision(id(100), id(800));
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    const reference = await f.runtime.enqueue(personalOperation(), ancestry, 1);
    expect((await f.runtime.readDraft(reference)).payload).toMatchObject({ body_markdown: 'SOURCE B PRIVATE DRAFT' });
    f.cache.lock(); await f.runtime.unlock('');
    await expect(f.runtime.readDraft(reference)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' }); expect(f.cache.records.size).toBe(1);
  });

  it('requires a verified note document for null-base personal drafts', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]); await f.runtime.unlock('');
    const document = f.transport.document;
    f.transport.document = async id => ({ ...await document(id), kind: 'summary' });
    await expect(f.runtime.enqueue(personalOperation(null), ancestry, 1)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    expect(f.cache.records.size).toBe(0); f.transport.document = document;
    await f.runtime.enqueue(personalOperation(null), ancestry, 1); expect(f.cache.records.size).toBe(1);
  });

  it('rejects revision identity mismatch and a late exact-authorization response after locking', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]); await f.runtime.unlock('');
    f.transport.reviewRevision = async revisionId => ({ ...reviewRevision(revisionId), document_id: id(999) });
    await expect(f.runtime.enqueue(personalOperation(), ancestry, 1)).rejects.toMatchObject({ code: 'INCOMPATIBLE_CLIENT' });
    f.transport.reviewRevision = async revisionId => { f.cache.lock(); return reviewRevision(revisionId); };
    await expect(f.runtime.enqueue(personalOperation(), ancestry, 1)).rejects.toMatchObject({ code: 'LOCKED' }); expect(f.cache.records.size).toBe(0);
  });

  it('invalidates an in-flight exact revision read before it can deliver a revoked body', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]); await f.runtime.unlock('');
    let finish!: (revision: S['ReviewRevision']) => void;
    f.transport.reviewRevision = async () => new Promise(resolve => { finish = resolve; });
    const pending = f.runtime.readReviewRevision(id(100), id(800));
    f.transport.changes = async () => ({ items: [{ event_id: id(822), object_type: 'review_document', object_id: id(100), revision: 1, deleted: false }], next_cursor: 'partial-revocation', has_more: false });
    await f.runtime.pollChanges(); finish(reviewRevision(id(800)));
    await expect(pending).rejects.toMatchObject({ code: 'LOCKED' }); expect(f.runtime.snapshot().unlocked).toBe(false);
  });

  it('reauthorizes the exact frozen conflict before reopening an unconfirmed resolution envelope', async () => {
    const f = fixture(); await f.runtime.unlock(''); const original = await f.runtime.enqueue(operation(), ancestry, 1);
    f.receipts.set(id(1), await receipt(operation(), 'conflict')); await f.runtime.flush();
    f.transport.resolve = async () => { throw new SyncError('RESULT_UNKNOWN'); };
    await f.runtime.resolve(original, { base_revision: 2, resolution: 'use_server' }, 2);
    const resolution = f.runtime.snapshot().pending.find(value => value.reference.generation === 2)!.reference;
    f.cache.lock(); f.transport.conflict = async () => { throw new SyncError('NOT_FOUND'); };
    await f.runtime.unlock('');
    expect(f.runtime.snapshot().pending.find(value => value.reference.generation === 2)?.state).toBe('restricted');
    await expect(f.runtime.readDraft(resolution)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' }); expect(f.cache.records.size).toBe(2);
  });

  it('requires exact review-body authority and never rehydrates revoked learning content', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]); await f.runtime.unlockLearning('');
    const reference: LearningReference = { scope: 'learning', objectType: 'review_document', objectId: id(100), revision: 1, generation: 1, ancestry, contentRevisionId: id(800) };
    await expect(f.runtime.cacheLearning({ ...reference, contentRevisionId: undefined }, async () => ({ objectId: id(100), revision: 1, bytes: new Uint8Array() }))).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    await expect(f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(801), bytes: new Uint8Array() }))).rejects.toMatchObject({ code: 'INVALID_HYDRATION' });
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('SOURCE B PRIVATE BODY') }));
    f.transport.reviewRevision = async () => { throw new SyncError('NOT_FOUND'); };
    f.transport.changes = async () => ({ items: [{ event_id: id(821), object_type: 'review_document', object_id: id(100), revision: 1, deleted: false }], next_cursor: 'partial-revocation', has_more: false });
    await f.runtime.pollChanges(); expect(f.runtime.snapshot().unlockedScopes).toEqual([]);
    f.transport.changes = async () => ({ items: [], next_cursor: 'partial-revocation', has_more: false });
    await f.runtime.unlockLearning(''); await expect(f.runtime.readLearning(reference)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    let hydrated = false;
    await expect(f.runtime.cacheLearning(reference, async () => { hydrated = true; return { objectId: id(100), revision: 1, bytes: new Uint8Array() }; })).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    expect(hydrated).toBe(false);
  });

  it('stores only the latest editor snapshot without altering or sending the frozen original operation', async () => {
    const f = await editableConflict();
    await f.runtime.saveConflictDraft(f.reference, 'first', 'first note', id(900), 1);
    await f.runtime.saveConflictDraft(f.reference, 'unique latest body', 'unique latest note', id(900), 2);
    await f.runtime.awaitEditorDraftSaves(); await f.runtime.flush();
    expect(f.cache.records.size).toBe(2); expect(f.runtime.snapshot().pending).toHaveLength(1); expect(f.received).toHaveLength(0);
    expect(await f.runtime.readDraft(f.reference)).toEqual(operation());
    expect(await f.runtime.readConflictDrafts(f.reference)).toMatchObject([{ body: 'unique latest body', note: 'unique latest note' }]);
  });

  it('restores unsent merge input after an ordinary remote event locks the view', async () => {
    const f = await editableConflict(personalOperation());
    await f.runtime.saveConflictDraft(f.reference, 'UNSUBMITTED UNIQUE MERGE', 'UNSUBMITTED UNIQUE NOTE', id(900), 1);
    f.transport.changes = async () => ({ items: [{ event_id: id(822), object_type: 'review_document', object_id: id(100), revision: 1, deleted: false }], next_cursor: 'ordinary-update', has_more: false });
    await f.runtime.pollChanges();
    await expect(f.runtime.readConflictDrafts(f.reference)).rejects.toMatchObject({ code: 'LOCKED' });
    f.transport.changes = async () => ({ items: [], next_cursor: 'ordinary-update', has_more: false });
    await f.runtime.unlock(''); await f.runtime.flush();
    expect(await f.runtime.readConflictDrafts(f.reference)).toMatchObject([{ body: 'UNSUBMITTED UNIQUE MERGE', note: 'UNSUBMITTED UNIQUE NOTE' }]);
    expect(f.runtime.snapshot().pending).toHaveLength(1); expect(f.received).toHaveLength(0);
  });

  it('retains unsent merge ciphertext but refuses recovery after exact source revocation', async () => {
    const f = await editableConflict(personalOperation());
    await f.runtime.saveConflictDraft(f.reference, 'B SOURCE UNIQUE MERGE', 'B SOURCE UNIQUE NOTE', id(900), 1);
    f.cache.lock(); f.transport.reviewRevision = async () => { throw new SyncError('NOT_FOUND'); };
    await f.runtime.unlock('');
    await expect(f.runtime.readConflictDrafts(f.reference)).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    expect(f.cache.records.size).toBe(2); expect(f.runtime.snapshot().pending[0].state).toBe('restricted');
  });

  it('keeps independent editor branches for explicit recovery and never automatically flushes them', async () => {
    const f = await editableConflict();
    await f.runtime.saveConflictDraft(f.reference, 'TAB A UNIQUE', 'note A', id(900), 1);
    await f.runtime.saveConflictDraft(f.reference, 'TAB B UNIQUE', 'note B', id(901), 1);
    await f.runtime.flush();
    expect((await f.runtime.readConflictDrafts(f.reference)).map(value => value.body).sort()).toEqual(['TAB A UNIQUE', 'TAB B UNIQUE']);
    expect(f.received).toHaveLength(0); expect(f.runtime.snapshot().pending).toHaveLength(1); expect(f.cache.records.size).toBe(3);
  });

  it('keeps a later editor generation when an old explicit resolution receipt arrives', async () => {
    const f = await editableConflict(personalOperation(null));
    const first = await f.runtime.saveConflictDraft(f.reference, 'submitted merge', 'submitted note', id(900), 1);
    const resolve = f.transport.resolve;
    let finish!: () => void; let started!: () => void;
    const sending = new Promise<void>(accept => { started = accept; });
    f.transport.resolve = async (...args) => { started(); await new Promise<void>(accept => { finish = accept; }); return resolve(...args); };
    const local = personalOperation(null);
    const resolving = f.runtime.resolve(f.reference, { base_revision: 2, resolution: 'edited_merge', merged_operation: { ...local, op_id: id(3), base_revision: 2,
      payload: { ...local.payload, base_revision: 2, body_markdown: 'submitted merge', personal_note: 'submitted note' } } as SyncOperation }, 2, [first]);
    await sending;
    const savedResolution = [...f.cache.records.values()].map(value => JSON.parse(new TextDecoder().decode(value.bytes))).find(value => value.kind === 'resolve');
    expect(savedResolution.recoveryReferences).toEqual([first]);
    const newer = await f.runtime.saveConflictDraft(f.reference, 'LATER UNIQUE MERGE', 'LATER UNIQUE NOTE', id(900), 2);
    finish(); await resolving;
    expect(f.cache.records.size).toBe(1); expect(await f.cache.read(newer)).not.toBeNull();
    expect(await f.runtime.readConflictDrafts(f.reference)).toMatchObject([{ body: 'LATER UNIQUE MERGE', note: 'LATER UNIQUE NOTE' }]);
    expect(f.runtime.snapshot().pending).toEqual([]);
  });

  it('discovers orphan recovery in a fresh runtime without a retained source reference', async () => {
    const f = await editableConflict();
    const saved = await f.runtime.saveConflictDraft(f.reference, 'UNSUBMITTED ORPHAN', 'ORPHAN NOTE', id(900), 1);
    await f.runtime.resolve(f.reference, { base_revision: 2, resolution: 'use_server' }, 2, [saved]);
    f.runtime.close(); const next = new OfflineSyncRuntime(f.cache, f.transport, { enabled: true }); await next.unlock('');
    expect(next.snapshot().pending).toEqual([]);
    const sources = await next.listConflictDraftSources(); expect(sources).toHaveLength(1); expect(sources[0].state).toBe('available');
    expect(await next.readConflictDrafts(sources[0].source!)).toMatchObject([{ body: 'UNSUBMITTED ORPHAN', note: 'ORPHAN NOTE' }]);
  });

  it('does not let one tombstoned recovery hide another authorized branch from discovery', async () => {
    const f = await editableConflict();
    const deleted = await f.runtime.saveConflictDraft(f.reference, 'RESTRICTED BRANCH', '', id(900), 1);
    await f.runtime.saveConflictDraft(f.reference, 'AVAILABLE BRANCH', '', id(901), 1);
    const read = f.cache.read.bind(f.cache);
    f.cache.read = async reference => { if (reference.objectId === deleted.objectId) throw new SyncError('GONE'); return read(reference); };
    f.runtime.close(); const next = new OfflineSyncRuntime(f.cache, f.transport, { enabled: true }); await next.unlock('');
    const sources = await next.listConflictDraftSources();
    expect(sources.map(value => value.state).sort()).toEqual(['available', 'restricted']);
    expect(sources.find(value => value.state === 'restricted')?.source).toBeNull();
    const available = sources.find(value => value.state === 'available')?.source;
    expect(await next.readConflictDrafts(available!)).toMatchObject([{ body: 'AVAILABLE BRANCH' }]);
  });

  it('acknowledges only the recovery whose effective parent was submitted', async () => {
    const original = personalOperation(null);
    const f = await editableConflict(original);
    const body = 'Identical recovered body', note = 'Identical recovered note';
    await f.runtime.readReviewRevision(original.object_id, id(801));
    const inherited = await f.runtime.saveConflictDraft(f.reference, body, note, id(900), 1);
    const alternate = await f.runtime.saveConflictDraft(f.reference, body, note, id(901), 1, id(801));
    const sourceFree = await f.runtime.saveConflictDraft(f.reference, body, note, id(902), 1, null);
    expect(sourceFree.contentRevisionId).toBeUndefined();
    expect((await f.runtime.readConflictDrafts(f.reference)).map(draft => draft.baseContentRevisionId)).toEqual([null, id(801), null]);
    if (original.object_type !== 'personal_revision') throw new Error('Expected personal operation');
    const merged = { ...original, op_id: id(903), base_revision: 2, payload: { ...original.payload,
      base_revision: 2, base_content_revision_id: id(801), body_markdown: body, personal_note: note } };
    await f.runtime.resolve(f.reference, { resolution: 'edited_merge', base_revision: 2, merged_operation: merged },
      2, [inherited, alternate, sourceFree]);
    expect(f.cache.records.has(key(alternate))).toBe(false);
    expect(f.cache.records.has(key(inherited))).toBe(true);
    expect(f.cache.records.has(key(sourceFree))).toBe(true);
  });

  it('refuses unverified source-free overrides and malformed revisions before rewriting a draft', async () => {
    const f = await editableConflict(personalOperation(id(800)));
    const saved = await f.runtime.saveConflictDraft(f.reference, 'Saved source-bound input', '', id(900), 1);
    expect(() => f.runtime.saveConflictDraft(f.reference, 'Missing note authority', '', id(900), 2, null))
      .toThrow(expect.objectContaining({ code: 'AUTHORITY_UNAVAILABLE' }));
    expect(() => f.runtime.saveConflictDraft(f.reference, 'Malformed revision', '', id(900), 2, ''))
      .toThrow(expect.objectContaining({ code: 'INVALID_RESOLUTION' }));
    expect(f.cache.records.has(key(saved))).toBe(true);
    expect(await f.runtime.readConflictDrafts(f.reference)).toMatchObject([{ body: 'Saved source-bound input' }]);
  });

  it('reports failed editor persistence without acknowledging it as saved', async () => {
    const f = await editableConflict();
    await f.runtime.saveConflictDraft(f.reference, 'saved earlier', 'saved note', id(900), 1); f.cache.denied = true;
    await expect(f.runtime.saveConflictDraft(f.reference, 'unsaved later', 'unsaved note', id(900), 2)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    await expect(f.runtime.awaitEditorDraftSaves()).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect(await f.runtime.readConflictDrafts(f.reference)).toMatchObject([{ body: 'saved earlier' }]);
  });

  it('INT-7b-2 exports a peer draft written after unlock without sending, acknowledging or changing the queue', async () => {
    const reader = fixture(), writer = fixture();
    writer.cache.records = reader.cache.records;
    await reader.runtime.unlock('');
    await writer.runtime.unlock('');
    const reference = await writer.runtime.enqueue(operation(), ancestry, 1);
    expect(reader.runtime.snapshot().pending).toEqual([]);
    const result = await exportDraftText(reader.runtime);
    expect(result.withheld).toBe(0);
    expect(result.items).toHaveLength(1);
    expect(JSON.parse(result.items[0].text)).toEqual(operation().payload);
    expect(reader.runtime.snapshot().pending).toEqual([]);
    expect(writer.cache.records.has(key(reference))).toBe(true);
    expect(writer.runtime.snapshot().pending).toHaveLength(1);
    expect([...reader.received, ...writer.received]).toEqual([]);
  });

  it('INT-7b-2 rejects an export if the draft window closes during the reference scan', async () => {
    const f = fixture();
    await f.runtime.unlock('');
    f.cache.pendingDraftReferences = async () => { f.cache.lock(); return []; };
    await expect(exportDraftText(f.runtime)).rejects.toMatchObject({ code: 'LOCKED' });
    expect(f.received).toEqual([]);
  });

  it('INT-7b-2 holds the peer warning through a failed conflict save and a stale retry until the latest save succeeds', async () => {
    const f = await editableConflict();
    const held = new Set<string>();
    vi.stubGlobal('navigator', { locks: {
      request: async (name: string, hold: () => Promise<void>) => {
        held.add(name);
        try { await hold(); } finally { held.delete(name); }
      },
    } });
    const close = registerExitPage(id(901), createViewerClassroomShell(id(902)), true, f.runtime);
    try {
      const cache: SyncCache = f.cache;
      const save = cache.saveRecoveryDraft.bind(cache);
      let reject!: (error: unknown) => void;
      cache.saveRecoveryDraft = () => new Promise<void>((_, fail) => { reject = fail; });
      const pending = f.runtime.saveConflictDraft(f.reference, 'unique merge text', '', id(900), 2);
      await vi.waitFor(() => expect(held.size).toBe(1));
      expect([...held][0]).not.toContain('unique merge text');
      expect([...held][0]).not.toContain(id(901));
      reject(new SyncError('QUOTA_EXCEEDED'));
      await expect(pending).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
      cache.retryRecoveryDrafts = async () => [{ objectId: id(900), generation: 1 }];
      await expect(f.runtime.retryEditorDraftSaves()).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
      expect(f.runtime.hasUnsavedEditorDrafts()).toBe(true);
      expect(held.size).toBe(1);
      cache.saveRecoveryDraft = save;
      await f.runtime.saveConflictDraft(f.reference, 'unique merge text', '', id(900), 3);
      await vi.waitFor(() => expect(held.size).toBe(0));
      expect(f.runtime.hasUnsavedEditorDrafts()).toBe(false);
    } finally { close(); vi.unstubAllGlobals(); }
  });

  it('INT-7b-2 keeps the warning for a newer rejected input when an older write finishes', async () => {
    const f = await editableConflict(personalOperation(id(800)));
    let finish!: () => void;
    f.cache.saveRecoveryDraft = () => new Promise<void>(resolve => { finish = resolve; });
    const pending = f.runtime.saveConflictDraft(f.reference, 'older', '', id(900), 1);
    expect(() => f.runtime.saveConflictDraft(f.reference, 'newer', '', id(900), 2, null))
      .toThrow(expect.objectContaining({ code: 'AUTHORITY_UNAVAILABLE' }));
    finish(); await pending;
    expect(f.runtime.hasUnsavedEditorDrafts()).toBe(true);
    await expect(f.runtime.awaitEditorDraftSaves()).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
  });

  it('tracks write-only encrypted recovery completion across a lock without reopening the view', async () => {
    const f = await editableConflict();
    const save = f.cache.saveRecoveryDraft.bind(f.cache);
    let finish!: () => void;
    f.cache.saveRecoveryDraft = (reference, bytes) => {
      const copy = new Uint8Array(bytes);
      return new Promise<void>(resolve => { finish = () => { void save(reference, copy).then(resolve); copy.fill(0); }; });
    };
    const saving = f.runtime.saveConflictDraft(f.reference, 'RACING UNIQUE INPUT', 'RACING UNIQUE NOTE', id(900), 1);
    f.cache.lock(); finish(); await saving; await f.runtime.awaitEditorDraftSaves();
    expect(f.runtime.snapshot().unlocked).toBe(false); expect(f.cache.records.size).toBe(2);
    await f.runtime.unlock(''); await f.runtime.flush();
    expect(await f.runtime.readConflictDrafts(f.reference)).toMatchObject([{ body: 'RACING UNIQUE INPUT', note: 'RACING UNIQUE NOTE' }]);
  });
});

describe('INT-7 per-purpose expiry', () => {
  const expire = (cache: EventTarget, scope: string) =>
    cache.dispatchEvent(new CustomEvent('expired', { detail: { scope, classSessionId: null, expiresAt: Date.now() } }));

  it('INT-7: a closed learning window leaves the draft window open', async () => {
    const f = fixture();
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const seen: string[] = [];
    f.runtime.addEventListener('expired', event => seen.push((event as CustomEvent<{ scope: string }>).detail.scope));
    expire(f.cache, 'learning');
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: true, unlockedScopes: ['drafts'] });
    expect(seen).toEqual(['learning']);
    await expect(f.runtime.enqueue(operation(), ancestry, 1)).resolves.toBeTruthy();
  });

  it('INT-7: a closed draft window stops editing but keeps learning open', async () => {
    const f = fixture();
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    expire(f.cache, 'drafts');
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: false, unlockedScopes: ['learning'] });
    await expect(f.runtime.enqueue(operation(), ancestry, 1)).rejects.toMatchObject({ code: 'LOCKED' });
    expect(f.cache.events).not.toContain('delete');
  });

  it('INT-7: forwards the pre-expiry warning of its own purposes only', async () => {
    const f = fixture();
    await f.runtime.unlock('');
    const seen: string[] = [];
    f.runtime.addEventListener('expiring', event => seen.push((event as CustomEvent<{ scope: string }>).detail.scope));
    for (const scope of ['drafts', 'recording_recovery'])
      f.cache.dispatchEvent(new CustomEvent('expiring', { detail: { scope, classSessionId: null, expiresAt: Date.now() } }));
    expect(seen).toEqual(['drafts']);
  });

  const closable = () => {
    const f = fixture();
    (f.cache as SyncCache).closeScope = scope => { f.cache.events.push(`close:${scope}`); expire(f.cache, scope); };
    return f;
  };

  it('INT-7: a closed draft window keeps the revision authority behind open learning content', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const reference: LearningReference = { scope: 'learning', objectType: 'review_document', objectId: id(100), revision: 1, generation: 1, contentRevisionId: id(800), ancestry };
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('note') }));
    expire(f.cache, 'drafts');
    // Offline now: a second revision check would fail.
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    expect(new TextDecoder().decode((await f.runtime.readLearning(reference))!)).toBe('note');
  });

  it('INT-7: a draft window closing under a poll leaves learning open', async () => {
    const f = fixture();
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const locks = f.cache.events.filter(event => event === 'lock').length;
    f.transport.changes = async () => { expire(f.cache, 'drafts'); return { items: [], next_cursor: 'after', has_more: false }; };
    await f.runtime.pollChanges();
    expect(f.cache.events.filter(event => event === 'lock').length).toBe(locks);
    expect(f.runtime.snapshot().unlockedScopes).toEqual(['learning']);
  });

  it('INT-7: unlocking drafts keeps an open learning window, and a refused draft unlock closes only drafts', async () => {
    const f = closable();
    await f.runtime.unlockLearning('');
    const locks = f.cache.events.filter(event => event === 'lock').length;
    await f.runtime.unlock('');
    expect(f.runtime.snapshot().unlockedScopes.sort()).toEqual(['drafts', 'learning']);
    f.cache.unlockScope = async () => { throw new SyncError('REAUTH_REQUIRED'); };
    await expect(f.runtime.unlock('')).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
    expect(f.runtime.snapshot().unlockedScopes).toEqual(['learning']);
    expect(f.cache.events.filter(event => event === 'lock').length).toBe(locks);
    expect(f.cache.events).toContain('close:drafts');
  });

  const reviewSetup = async () => {
    const f = closable();
    f.setProjections([projection(id(101), 'class_session'), { ...projection(id(100), 'review_document'), parent_id: id(101), adopted_revision_id: null }]);
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    return f;
  };

  it('INT-7: each content revision of one document version is its own learning record, and the default one is found offline', async () => {
    const f = await reviewSetup();
    const first = f.runtime.reviewReference(id(100), id(800))!, second = f.runtime.reviewReference(id(100), id(801))!;
    expect(first.generation).not.toBe(second.generation);
    expect(first.ancestry.classSessionId).toBe(id(101));
    for (const [reference, text] of [[first, 'one'], [second, 'two']] as const) {
      const contentRevisionId = reference.contentRevisionId;
      if (!contentRevisionId) throw new Error('Expected the cached review revision to be identified');
      await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId, bytes: new TextEncoder().encode(text) }));
    }
    // No adopted revision: without a remembered default there is nothing to open by default.
    expect(f.runtime.reviewReference(id(100))).toBeNull();
    f.runtime.rememberDefaultRevision(id(100), 1, id(801));
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    expect(new TextDecoder().decode((await f.runtime.readLearning(f.runtime.reviewReference(id(100))!))!)).toBe('two');
    expect(new TextDecoder().decode((await f.runtime.readLearning(first))!)).toBe('one');
  });

  it('INT-7: a refused document loses its grants at once', async () => {
    const f = await reviewSetup();
    const reference = f.runtime.reviewReference(id(100), id(800))!;
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('one') }));
    f.runtime.revokeDocument(id(100));
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    await expect(f.runtime.readLearning(reference)).rejects.toBeTruthy();
  });

  it('INT-7: a revision read in flight when the document is refused grants nothing', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock('');
    const original = f.transport.reviewRevision;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    f.transport.reviewRevision = async revisionId => { await gate; return original(revisionId); };
    const priming = f.runtime.primeEditorBase(id(100), id(800));
    f.runtime.revokeDocument(id(100));
    open();
    await expect(priming).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    // No grant survived: the next prime has to ask the server again.
    let reads = 0;
    f.transport.reviewRevision = async revisionId => { reads++; return original(revisionId); };
    await f.runtime.primeEditorBase(id(100), id(800));
    expect(reads).toBe(1);
  });

  it('INT-7: a refusal through any spelling of the UUID drops the canonical grants', async () => {
    const f = fixture();
    const upper = 'ABCDEF00-0000-4000-8000-000000000100', lower = upper.toLowerCase();
    f.setProjections([projection(lower, 'review_document')]);
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    f.transport.reviewRevision = async revisionId => ({ ...(await (fixture().transport.reviewRevision(revisionId))), document_id: lower });
    await f.runtime.primeEditorBase(upper, id(800));
    f.runtime.rememberDefaultRevision(upper, 1, id(800));
    expect(f.runtime.reviewReference(upper)?.objectId).toBe(lower);
    f.runtime.revokeDocument(upper);
    expect(f.runtime.reviewReference(lower)).toBeNull();
    let reads = 0;
    f.transport.reviewRevision = async revisionId => { reads++; return { ...(await (fixture().transport.reviewRevision(revisionId))), document_id: lower }; };
    await f.runtime.primeEditorBase(lower, id(800));
    expect(reads).toBe(1);
  });

  it('INT-7: an applied write is announced so pages read server data again', async () => {
    const f = fixture(); await f.runtime.unlock('');
    const applied: string[] = [];
    f.runtime.addEventListener('applied', event => applied.push((event as CustomEvent<{ objectId: string }>).detail.objectId));
    await f.runtime.enqueue(operation(), ancestry, 1);
    await f.runtime.flush();
    expect(applied).toEqual([operation().object_id]);
  });

  it('INT-hardening: a revision the server no longer lists loses its grant and its default place', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    await f.runtime.primeEditorBase(id(100), id(800));
    await f.runtime.primeEditorBase(id(100), id(801));
    f.runtime.rememberDefaultRevision(id(100), 1, id(800));
    // A source of 800 was revoked: the fresh list still has 801 only.
    f.runtime.listedRevisions(id(100), [id(801)], Date.now());
    expect(f.runtime.reviewReference(id(100))).toBeNull();
    let reads = 0;
    const original = f.transport.reviewRevision;
    f.transport.reviewRevision = async revisionId => { reads++; return original(revisionId); };
    await f.runtime.primeEditorBase(id(100), id(801));
    expect(reads).toBe(0);
    // The withdrawn revision has no grant left: only the server can grant it again, and here it refuses.
    f.transport.reviewRevision = async () => { reads++; throw new SyncError('FORBIDDEN'); };
    await expect(f.runtime.primeEditorBase(id(100), id(800))).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
    expect(reads).toBe(1);
  });

  it('INT-hardening: a read in flight for a revision a newer list omits grants nothing, even with no grant to drop', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock('');
    const original = f.transport.reviewRevision;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    f.transport.reviewRevision = async revisionId => { await gate; return original(revisionId); };
    const priming = f.runtime.primeEditorBase(id(100), id(800));
    f.runtime.listedRevisions(id(100), [id(801)], Date.now());
    open();
    await expect(priming).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
  });

  it('INT-hardening: a learning read needing a server check survives the draft window closing meanwhile', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const reference = f.runtime.reviewReference(id(100), id(800))!;
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('note') }));
    f.cache.lock(); await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const original = f.transport.reviewRevision;
    f.transport.reviewRevision = async revisionId => { expire(f.cache, 'drafts'); return original(revisionId); };
    expect(new TextDecoder().decode((await f.runtime.readLearning(f.runtime.reviewReference(id(100), id(800))!))!)).toBe('note');
  });

  it('INT-hardening: renewing learning re-reads retained copies even while a draft grant is held, and a refusal ends it', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    (f.cache as SyncCache).learningHeaders = async () => [...f.cache.records.values()].filter(value => value.reference.scope === 'learning').map(value => structuredClone(value.reference));
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const reference = f.runtime.reviewReference(id(100), id(800))!;
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('copy') }));
    expire(f.cache, 'learning');
    // Drafts still hold the exact grant; the source has since been revoked.
    f.transport.reviewRevision = async () => { throw new SyncError('FORBIDDEN'); };
    await f.runtime.unlockLearning('');
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    await expect(f.runtime.readLearning(f.runtime.reviewReference(id(100), id(800))!)).rejects.toBeTruthy();
  });

  it('INT-hardening: restoring copies holds up neither polls nor the window check before reporting success', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    (f.cache as SyncCache).learningHeaders = async () => [...f.cache.records.values()].filter(value => value.reference.scope === 'learning').map(value => structuredClone(value.reference));
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const reference = f.runtime.reviewReference(id(100), id(800))!;
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('copy') }));
    f.cache.lock();
    await f.runtime.unlock('');
    const original = f.transport.reviewRevision;
    let open!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    f.transport.reviewRevision = async revisionId => { started(); await gate; return original(revisionId); };
    const unlocking = f.runtime.unlockLearning('');
    await reading;
    let polled = false;
    const changes = f.transport.changes;
    f.transport.changes = async (...args) => { polled = true; return changes(...args); };
    await f.runtime.pollChanges();
    expect(polled).toBe(true);
    // The window closes while the restore waits: the unlock does not report success.
    f.cache.lock();
    open();
    await expect(unlocking).rejects.toMatchObject({ code: 'LOCKED' });
  });

  it('INT-hardening r1: a refusal during restore fences an earlier read of that copy still in flight', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    (f.cache as SyncCache).learningHeaders = async () => [...f.cache.records.values()].filter(value => value.reference.scope === 'learning').map(value => structuredClone(value.reference));
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    await f.runtime.cacheLearning(f.runtime.reviewReference(id(100), id(800))!, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('copy') }));
    f.cache.lock(); await f.runtime.unlock('');
    const original = f.transport.reviewRevision;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    // An earlier draft read is answered late; the restore's own read is refused.
    f.transport.reviewRevision = async revisionId => { await gate; return original(revisionId); };
    const earlier = f.runtime.primeEditorBase(id(100), id(800));
    f.transport.reviewRevision = async () => { throw new SyncError('FORBIDDEN'); };
    await f.runtime.unlockLearning('');
    open();
    await expect(earlier).rejects.toBeTruthy();
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    await expect(f.runtime.readLearning(f.runtime.reviewReference(id(100), id(800))!)).rejects.toBeTruthy();
  });

  it('INT-hardening r1: an unrelated course change seen during restore neither aborts it nor fails the unlock', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document'), projection(id(101), 'course')]);
    (f.cache as SyncCache).learningHeaders = async () => [...f.cache.records.values()].filter(value => value.reference.scope === 'learning').map(value => structuredClone(value.reference));
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    await f.runtime.cacheLearning(f.runtime.reviewReference(id(100), id(800))!, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('copy') }));
    f.cache.lock(); await f.runtime.unlock('');
    const original = f.transport.reviewRevision;
    let open!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const reading = new Promise<void>(resolve => { started = resolve; });
    f.transport.reviewRevision = async revisionId => { started(); await gate; return original(revisionId); };
    const unlocking = f.runtime.unlockLearning('');
    await reading;
    f.transport.changes = async () => ({ items: [{ event_id: id(701), object_type: 'course', object_id: id(101), revision: 2, deleted: false }], next_cursor: 'course-moved', has_more: false });
    await f.runtime.pollChanges().catch(() => undefined);
    open();
    await unlocking;
    expect(f.runtime.reviewReference(id(100))?.contentRevisionId).toBe(id(800));
  });

  it('INT-hardening r2: a cached read overlapping a refused restore is discarded, not returned', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    (f.cache as SyncCache).learningHeaders = async () => [...f.cache.records.values()].filter(value => value.reference.scope === 'learning').map(value => structuredClone(value.reference));
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    await f.runtime.cacheLearning(f.runtime.reviewReference(id(100), id(800))!, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('copy') }));
    f.cache.lock(); await f.runtime.unlock('');
    const original = f.transport.reviewRevision;
    let refuse!: () => void, restoring!: () => void, release!: () => void, reading!: () => void;
    const refusal = new Promise<void>(resolve => { refuse = resolve; });
    const restoreStarted = new Promise<void>(resolve => { restoring = resolve; });
    const readGate = new Promise<void>(resolve => { release = resolve; });
    const readStarted = new Promise<void>(resolve => { reading = resolve; });
    let calls = 0;
    // The restore's read is refused late; the overlapping read's own server check succeeds at once.
    f.transport.reviewRevision = async revisionId => {
      if (++calls === 1) { restoring(); await refusal; throw new SyncError('FORBIDDEN'); }
      return original(revisionId);
    };
    const unlocking = f.runtime.unlockLearning('');
    await restoreStarted;
    const read = f.cache.read.bind(f.cache);
    f.cache.read = async reference => { reading(); await readGate; return read(reference); };
    const overlapping = f.runtime.readLearning(f.runtime.reviewReference(id(100), id(800))!);
    await readStarted;
    refuse();
    await unlocking;
    release();
    await expect(overlapping).rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
  });

  it('INT-7b: a list still cached from before a revision was added does not withdraw it, whatever the document version', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock('');
    const listedAt = Date.now() - 1000;
    f.runtime.listedRevisions(id(100), [id(800)], listedAt);
    // Another tab added revision 801, so the document moved to version 2; this tab unlocks against the new snapshot.
    f.setProjections([{ ...projection(id(100), 'review_document'), revision: 2 }]);
    f.cache.lock(); await f.runtime.unlock('');
    await f.runtime.primeEditorBase(id(100), id(801));
    // The reader reopens and hands over the same old list: the grant read after it stands, without a new read.
    const revocations = f.runtime.snapshot().revocations;
    f.runtime.listedRevisions(id(100), [id(800)], listedAt);
    expect(f.runtime.snapshot().revocations).toEqual(revocations);
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    await f.runtime.primeEditorBase(id(100), id(801));
    // A list that arrives later and omits it does withdraw it.
    f.runtime.listedRevisions(id(100), [id(800)], Date.now() + 1);
    await expect(f.runtime.primeEditorBase(id(100), id(801))).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    expect(f.runtime.snapshot().revocations[id(100)]).toBeGreaterThan(revocations[id(100)] ?? 0);
  });

  it('INT-hardening: a restored default follows the reader rule (newest personal revision, else newest candidate)', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    (f.cache as SyncCache).learningHeaders = async () => [...f.cache.records.values()].filter(value => value.reference.scope === 'learning').map(value => structuredClone(value.reference));
    const original = f.transport.reviewRevision;
    f.transport.reviewRevision = async revisionId => ({ ...(await original(revisionId)), kind: revisionId === id(801) ? 'personal' : 'ai_candidate' });
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    for (const content of [id(801), id(800)]) {
      const reference = f.runtime.reviewReference(id(100), content)!;
      await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: content, bytes: new TextEncoder().encode(content) }));
    }
    f.cache.lock();
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    expect(f.runtime.reviewReference(id(100))?.contentRevisionId).toBe(id(801));
  });

  it('INT-hardening: the last window closing drops the shared server authority, as a lock does', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    await f.runtime.primeEditorBase(id(100), id(800));
    expire(f.cache, 'drafts');
    expire(f.cache, 'learning');
    await f.runtime.unlock('');
    let reads = 0;
    const original = f.transport.reviewRevision;
    f.transport.reviewRevision = async revisionId => { reads++; return original(revisionId); };
    await f.runtime.primeEditorBase(id(100), id(800));
    expect(reads).toBe(1);
  });

  it('INT-hardening: a learning read in flight survives the draft window closing', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const reference = f.runtime.reviewReference(id(100), id(800))!;
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('note') }));
    const read = f.cache.read.bind(f.cache);
    f.cache.read = async value => { expire(f.cache, 'drafts'); return read(value); };
    expect(new TextDecoder().decode((await f.runtime.readLearning(reference))!)).toBe('note');
  });

  it('INT-hardening: the service coming back closes every window', async () => {
    const f = fixture(); await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    f.runtime.reconnected();
    expect(f.runtime.snapshot().unlockedScopes).toEqual([]);
    const locks = f.cache.events.filter(event => event === 'lock').length;
    f.runtime.reconnected();
    expect(f.cache.events.filter(event => event === 'lock').length).toBe(locks);
  });

  it('INT-hardening: an online learning unlock grants the retained copies again and restores the last shown default', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    (f.cache as SyncCache).learningHeaders = async () => [...f.cache.records.values()].filter(value => value.reference.scope === 'learning').map(value => structuredClone(value.reference));
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const reference = f.runtime.reviewReference(id(100), id(800))!;
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('copy') }));
    // A reload or lock forgets every grant and default.
    f.cache.lock();
    expect(f.runtime.reviewReference(id(100))).toBeNull();
    const original = f.transport.reviewRevision;
    f.transport.reviewRevision = async revisionId => revisionId === id(800) ? original(revisionId) : Promise.reject(new SyncError('STORAGE_UNAVAILABLE'));
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    const restored = f.runtime.reviewReference(id(100))!;
    expect(restored.contentRevisionId).toBe(id(800));
    expect(new TextDecoder().decode((await f.runtime.readLearning(restored))!)).toBe('copy');
  });

  it('INT-hardening: a refused revision is not granted again by the learning unlock', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    (f.cache as SyncCache).learningHeaders = async () => [...f.cache.records.values()].filter(value => value.reference.scope === 'learning').map(value => structuredClone(value.reference));
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    const reference = f.runtime.reviewReference(id(100), id(800))!;
    await f.runtime.cacheLearning(reference, async () => ({ objectId: id(100), revision: 1, contentRevisionId: id(800), bytes: new TextEncoder().encode('copy') }));
    f.cache.lock();
    f.transport.reviewRevision = async () => { throw new SyncError('FORBIDDEN'); };
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    expect(f.runtime.reviewReference(id(100))).toBeNull();
    await expect(f.runtime.readLearning(reference)).rejects.toBeTruthy();
  });

  it('INT-7: a base primed online lets an offline edit queue without a server read', async () => {
    const f = fixture(); f.setProjections([projection(id(100), 'review_document')]);
    await f.runtime.unlock('');
    let reads = 0;
    const original = f.transport.reviewRevision;
    f.transport.reviewRevision = async revisionId => { reads++; return original(revisionId); };
    await f.runtime.primeEditorBase(id(100), id(800));
    expect(reads).toBe(1);
    f.transport.reviewRevision = async () => { throw new SyncError('STORAGE_UNAVAILABLE'); };
    await expect(f.runtime.enqueue(personalOperation(), ancestry, 1)).resolves.toBeTruthy();
  });

  it('INT-7: a cursor gap while unlocking drafts closes learning too and rebuilds from a clean lock', async () => {
    const f = closable();
    await f.runtime.unlockLearning('');
    let first = true;
    f.transport.changes = async () => { if (first) { first = false; throw new SyncError('CURSOR_EXPIRED'); } return { items: [], next_cursor: 'after', has_more: false }; };
    const locks = f.cache.events.filter(event => event === 'lock').length;
    await f.runtime.unlock('');
    expect(f.cache.events.filter(event => event === 'lock').length).toBeGreaterThan(locks);
    expect(f.runtime.snapshot().unlockedScopes).toEqual(['drafts']);
  });

  it('INT-7: a refused learning unlock closes only learning', async () => {
    const f = closable();
    await f.runtime.unlock(''); await f.runtime.unlockLearning('');
    f.cache.unlockScope = async () => { throw new SyncError('REAUTH_REQUIRED'); };
    await expect(f.runtime.unlockLearning('')).rejects.toMatchObject({ code: 'REAUTH_REQUIRED' });
    expect(f.runtime.snapshot()).toMatchObject({ unlocked: true, unlockedScopes: ['drafts'] });
  });
});

describe('INT-hardening offline window deadlines', () => {
  it('caps all decrypt windows at 30 minutes from the request start, whatever the browser clock says', async () => {
    const { windowDeadlines } = await import('../src/cache/trusted-cache');
    const minute = 60_000, started = 1_000, wall = 10_000_000;
    // The browser clock is an hour behind: the server's 30-minute grant looks like 90 minutes here.
    expect(windowDeadlines('learning', started, wall, wall + 90 * minute)).toEqual({ deadline: started + 30 * minute, wallDeadline: wall + 30 * minute });
    // An earlier server (or session) deadline still wins.
    expect(windowDeadlines('drafts', started, wall, wall + 10 * minute)).toEqual({ deadline: started + 10 * minute, wallDeadline: wall + 10 * minute });
    // D2: only an encrypt-only key can follow the recording lease beyond 30 minutes.
    expect(windowDeadlines('recording_recovery', started, wall, wall + 90 * minute)).toEqual({ deadline: started + 30 * minute, wallDeadline: wall + 30 * minute });
    expect(windowDeadlines('recording_recovery', started, wall, wall + 10 * minute)).toEqual({ deadline: started + 10 * minute, wallDeadline: wall + 10 * minute });
  });
});

describe('INT-hardening server deadline on the local clock', () => {
  it('reads the server deadline on this browser clock, so a slow clock cannot lengthen a short lease', async () => {
    const { onLocalClock } = await import('../src/cache/auth-cache');
    const { windowDeadlines } = await import('../src/cache/trusted-cache');
    const minute = 60_000;
    // The server's session ends in 2 minutes; this browser's clock is 10 minutes behind (server - local = +10 min).
    const serverNow = Date.parse('2026-12-11T12:00:00Z'), local = serverNow - 10 * minute;
    const local_expiry = Date.parse(onLocalClock(new Date(serverNow + 2 * minute).toISOString(), 10 * minute));
    expect(local_expiry).toBe(local + 2 * minute - 1000);
    expect(windowDeadlines('learning', 0, local, local_expiry).deadline).toBe(2 * minute - 1000);
    expect(onLocalClock('2026-12-11T12:00:00.000Z', null)).toBe('2026-12-11T12:00:00.000Z');
  });

  it('measures the offset from the request sending, so a slow answer cannot move the deadline later', async () => {
    const { AuthClient } = await import('../src/api/auth-client');
    const { onLocalClock } = await import('../src/cache/auth-cache');
    let now = Date.parse('2026-12-11T12:00:00Z');
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // Clocks agree; the server stamps its answer at once, which then takes 5 s to arrive.
      const client = new AuthClient(vi.fn(async () => {
        const reply = new Response('{}', { status: 200, headers: { Date: new Date(now).toUTCString(), 'Content-Type': 'application/json' } });
        now += 5_000;
        return reply;
      }));
      await client.request('/meta').catch(() => undefined);
      const offset = client.serverClockOffset();
      expect(offset).toBe(0);
      // A 2-second lease from the server's stamp ends, on this clock, no later than the server's own deadline.
      const lease = new Date(Date.parse('2026-12-11T12:00:02Z')).toISOString();
      expect(Date.parse(onLocalClock(lease, offset))).toBeLessThanOrEqual(Date.parse('2026-12-11T12:00:02Z'));
    } finally { clock.mockRestore(); }
  });
});

describe('INT-7b moving a recovered draft into this device\'s queue', () => {
  it('keeps the original operation ID and removes the old copy only after the new one is stored', async () => {
    const f = await editableConflict();
    const target = fixture(); await target.runtime.unlock('');
    target.cache.denied = true;
    await expect(f.runtime.moveDraft(f.reference, target.runtime)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    expect(f.cache.records.size).toBe(1);
    expect(f.runtime.snapshot().pending).toHaveLength(1);
    target.cache.denied = false;
    await f.runtime.moveDraft(f.reference, target.runtime);
    expect(f.cache.records.size).toBe(0);
    expect(f.runtime.snapshot().pending).toEqual([]);
    expect(target.runtime.snapshot().pending.map(row => row.reference.operationId)).toEqual([id(1)]);
    // The server already answered this operation: the new queue finds its receipt and sends nothing again.
    target.receipts.set(id(1), await receipt(operation(), 'conflict'));
    await target.runtime.flush();
    expect(target.received).toEqual([]);
    expect(target.runtime.snapshot().pending[0].state).toBe('conflict');
  });

  it('refuses to split a saved resolution from the edit it resolves, and exports the merged text', async () => {
    const f = await editableConflict();
    f.transport.resolve = async () => { throw new SyncError('RESULT_UNKNOWN'); };
    const merged: SyncOperation = { op_id: id(7), object_type: 'course', object_id: id(100), draft_id: id(200), base_revision: 2, payload: { base_revision: 2, name: '合并后的名称' } };
    await f.runtime.resolve(f.reference, { base_revision: 2, resolution: 'edited_merge', merged_operation: merged }, 2).catch(() => undefined);
    const rows = f.runtime.snapshot().pending;
    const resolution = rows.find(row => row.reference.resolutionOf)!.reference;
    const target = fixture(); await target.runtime.unlock('');
    await expect(f.runtime.moveDraft(f.reference, target.runtime)).rejects.toMatchObject({ code: 'INVALID_RESOLUTION' });
    await expect(f.runtime.moveDraft(resolution, target.runtime)).rejects.toMatchObject({ code: 'INVALID_RESOLUTION' });
    expect(target.cache.records.size).toBe(0);
    expect((await f.runtime.readDraftPayload(resolution)).payload).toMatchObject({ name: '合并后的名称' });
    expect((await f.runtime.readDraftPayload(f.reference)).payload).toMatchObject({ name: '课程 1' });
  });
});
