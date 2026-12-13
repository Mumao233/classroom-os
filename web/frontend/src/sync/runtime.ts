import type { components } from '../generated/openapi';
import type { CacheAncestry, CacheReference, CacheWrite, DeletionNotice, RejectedResolutionReplacement } from '../cache/types';
import { decodeSyncDraftEnvelope, isSyncOperation, syncDraftMatchesReference } from '../cache/sync-draft-envelope';
import type { Envelope, ResolutionEnvelope, WriteEnvelope } from '../cache/sync-draft-envelope';
import { syncFingerprint } from './client';
import type { SyncConflict, SyncOperation, SyncReceipt, SyncResolution, SyncTransport } from './client';

type S = components['schemas'];
type Projection = S['BootstrapProjection'];
export type SyncState = 'local_only' | 'syncing' | 'synced' | 'conflict' | 'failed' | 'restricted';
export type PendingDraft = { reference: CacheWrite; state: SyncState; conflictId: string | null; error: string | null };
export type LearningReference = CacheReference & { scope: 'learning'; objectType: Projection['object_type']; ancestry: CacheAncestry };
export type ConflictDraft = { reference: CacheWrite; body: string; note: string; baseContentRevisionId?: string | null };
export type ConflictDraftSource = { source: CacheWrite | null; reference?: CacheWrite; state: 'available' | 'restricted' };
type EditorEnvelope = { schema: 1; kind: 'editor_recovery'; source: CacheWrite; conflictId: string;
  sourceHash: string; body: string; note: string; contentRevisionId?: string | null };
type SavedResolution = { reference: CacheWrite; envelope: ResolutionEnvelope };
type ResolutionOutcome = { status: 'unknown' | 'rejected' | 'applied' };
type ReceiptBinding = {
  operation: 'syncOperation' | 'resolveConflict'; operationId: string; requestHash: string;
  objectId: string; allowsNewObject: boolean; baseContentRevisionId?: string | null;
};

/** Storage remains behind PR-08a's encryption, namespace, deadline and tombstone checks. */
export interface SyncCache extends EventTarget {
  lock(): void;
  lockForDeletion(ids: readonly string[]): Promise<void>;
  pendingDeletionIds(): Promise<readonly string[]>;
  close(): void;
  unlockScope(scope: 'drafts' | 'learning', password: string, mfaCode?: string): Promise<void>;
  reconcileLearning(projections: Projection[], options?: { preserveKeys?: boolean }): Promise<void>;
  pendingDraftReferences(): Promise<CacheWrite[]>;
  bindLegacyDraftAuthority?(check: (header: CacheWrite) => boolean): void;
  put(write: CacheWrite, plaintext: Uint8Array, replacement?: RejectedResolutionReplacement): Promise<void>;
  saveRecoveryDraft(write: CacheWrite, plaintext: Uint8Array): Promise<void>;
  retryRecoveryDrafts(): Promise<Array<{ objectId: string; generation: number; error?: unknown }>>;
  read(reference: CacheReference): Promise<Uint8Array | null>;
  acknowledgeDraft(reference: CacheReference, operationId: string): Promise<void>;
  applyDeletion(notice: DeletionNotice, options: { retainDrafts: true; completeFence?: boolean }): Promise<void>;
  /** Purposes that currently hold a key and their wall-clock deadlines (TrustedCache provides it). */
  unlockedScopes?(): Array<{ scope: string; classSessionId: string | null; expiresAt: number }>;
  /** Closes one purpose's window and leaves the others open (TrustedCache provides it). */
  closeScope?(scope: 'drafts' | 'learning'): void;
  /** Metadata of the retained learning records, no plaintext (TrustedCache provides it). */
  learningHeaders?(): Promise<CacheWrite[]>;
}

export class SyncError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'SyncError'; }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value);
/** A positive safe integer from the whole content revision id (a polynomial hash below 2^48), so time-ordered ids that share a prefix still differ. */
const canonical = (id: string) => id.toLowerCase();
/** Retained review copies whose grants an online learning unlock checks again (most recently shown first). */
const RESTORE_LIMIT = 50;
const contentGeneration = (id: string) => [...id.toLowerCase()].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 281_474_976_710_597, 7) + 1;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const errorCode = (error: unknown) => object(error) && typeof error.code === 'string' ? error.code : 'SYNC_FAILED';
const restrictedRecovery = (error: unknown) => ['AUTHORITY_UNAVAILABLE', 'GONE', 'KEY_REQUIRED'].includes(errorCode(error));
const keyOf = (reference: CacheReference) => JSON.stringify([reference.objectId, reference.revision, reference.generation]);
const operationKey = (reference: CacheWrite) => JSON.stringify([reference.scope, keyOf(reference), reference.operationId]);
const projectionType = (operation: SyncOperation) => operation.object_type === 'personal_revision' ? 'review_document' : operation.object_type;
const validChange = (change: unknown) => object(change) && uuid(change.event_id) && uuid(change.object_id)
  && positive(change.revision) && typeof change.deleted === 'boolean' && typeof change.object_type === 'string'
  && ['semester', 'course', 'class_session', 'transcript', 'slide', 'question', 'review_document', 'mark',
    'preferences', 'task', 'deletion', 'notification'].includes(change.object_type);
const resolvesDraft = (reference: CacheWrite, original: CacheWrite) => reference.objectId === original.objectId
  && reference.resolutionOf !== undefined && reference.resolutionOf.operationId === original.operationId
  && reference.resolutionOf.revision === original.revision && reference.resolutionOf.generation === original.generation;

function validateOperation(value: unknown): asserts value is SyncOperation {
  if (!isSyncOperation(value)) throw new SyncError('INVALID_SYNC_OPERATION');
}

function effectiveRecoveryParent(operation: SyncOperation, override?: string | null): string | null | undefined {
  if (operation.object_type !== 'personal_revision') return undefined;
  return override === undefined ? operation.payload.base_content_revision_id : override;
}

/** One runtime per authenticated cache. Durable operations remain immutable across retries and reloads. */
export class OfflineSyncRuntime extends EventTarget {
  private unlocked = false;
  private scopes = new Set<'drafts' | 'learning'>();
  private learningEpoch = 0;
  /** Per document: advanced by a refusal, so a read that was in flight when the refusal arrived cannot grant again. */
  private documentGenerations = new Map<string, number>();
  /** Advanced only when every purpose's authority goes (lock, or the last window closing): learning reads survive a draft expiry. */
  private lockEpoch = 0;
  /** External revocation is distinct from an expected cache lock during an authority refresh. */
  private accessVersion = 0;
  /** Advances only when the learning window closes (expiry, lock), unlike learningEpoch, which metadata changes advance too. */
  private learningWindow = 0;
  /**
   * Per document: the revisions the server's latest complete list named, and when that list arrived. It decides only
   * about exact reads that started no later than that: the server checks a later exact read itself, so a list still
   * cached from before another tab added a revision cannot withdraw that revision.
   */
  private listed = new Map<string, { at: number; ids: Set<string> }>();
  /** When the server read behind each held revision grant started. */
  private revisionReadAt = new Map<string, number>();
  /** Counts draft windows that closed on their own, so work they interrupted is not mistaken for lost authority. */
  private draftExpiries = 0;
  private defaultRevisions = new Map<string, { revision: number; contentRevisionId: string }>();
  private epoch = 0;
  private closing = false;
  private refreshInProgress = false;
  private flushing: Promise<void> | null = null;
  private polling: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cursor: string | null = null;
  private identity: string | null | undefined;
  private projections = new Map<string, Projection>();
  private authority = new Map<string, Projection['object_type']>();
  /** Successful exact reads only; no body is retained here, and every lock clears these grants. */
  private exactAuthority = new Set<string>();
  private protectedDocuments = new Set<string>();
  private metadataDirty = false;
  private rows = new Map<string, PendingDraft>();
  private bindings = new Map<string, ReceiptBinding>();
  private resolutionOutcomes = new Map<string, ResolutionOutcome>();
  private editorSaves = new Set<Promise<void>>();
  private editorErrors = new Map<string, unknown>();
  private editorGenerations = new Map<string, number>();
  private readonly onLocked = () => {
    this.epoch++;
    this.lockEpoch++;
    this.learningWindow++;
    this.unlocked = false;
    this.scopes.clear();
    this.learningEpoch++;
    this.defaultRevisions.clear();
    this.exactAuthority.clear();
    this.protectedDocuments.clear();
    this.rows.clear();
    this.bindings.clear();
    this.resolutionOutcomes.clear();
    this.dispatchEvent(new Event('locked'));
    this.changed();
  };
  /** One purpose's window closed: drop only that purpose's in-memory state, keep the other running. */
  private readonly onExpired = (event: Event) => {
    const detail = (event as CustomEvent<{ scope: string; classSessionId: string | null; expiresAt: number }>).detail;
    if (detail?.scope === 'learning' && this.scopes.has('learning')) {
      this.scopes.delete('learning');
      this.learningWindow++;
      this.learningEpoch++;
    } else if (detail?.scope === 'drafts' && this.scopes.has('drafts')) {
      // Draft work in flight stops here. Server authority (verified revisions, protected documents) still
      // backs the open learning window, so it is kept.
      this.epoch++;
      this.draftExpiries++;
      this.unlocked = false;
      this.scopes.delete('drafts');
      this.rows.clear();
      this.bindings.clear();
      this.resolutionOutcomes.clear();
    } else return;
    if (!this.scopes.size) {
      // No purpose holds a live window: the server authority they shared goes too, as on a lock, so the next unlock
      // checks every exact revision and protected document again.
      this.epoch++;
      this.lockEpoch++;
      this.defaultRevisions.clear();
      this.exactAuthority.clear();
      this.protectedDocuments.clear();
    }
    this.dispatchEvent(new CustomEvent('expired', { detail }));
    this.changed();
  };
  private readonly onExpiring = (event: Event) => {
    const detail = (event as CustomEvent<{ scope: string }>).detail;
    if (detail?.scope === 'learning' || detail?.scope === 'drafts') this.dispatchEvent(new CustomEvent('expiring', { detail }));
  };
  private readonly onOnline = () => { this.cache.lock(); };
  /**
   * The service became reachable again (also without a browser 'online' event, e.g. after the API itself was down):
   * every offline window closes, as on reconnecting, and queued drafts wait for drafts to be unlocked online.
   */
  reconnected() { if (this.scopes.size) this.cache.lock(); }

  /** A workspace denial can concern a source behind any draft. Invalidate even an unfinished unlock. */
  lockNow(documentId?: string) {
    const hadAccess = this.scopes.size > 0;
    this.accessVersion++;
    // Learning alone can drop the exact refused document without closing other documents.
    // Drafts (including pending unlocks) and historical views always require fresh authority.
    const selective = !!documentId && !this.refreshInProgress && this.scopes.has('learning') && !this.scopes.has('drafts');
    if (selective) this.revokeDocument(documentId);
    else this.cache.lock();
    this.dispatchEvent(new CustomEvent('authority-changed', { detail: { hadAccess: hadAccess && !selective } }));
  }

  /** A lock followed by a fresh unlock cannot authorize plaintext prepared in the earlier window. */
  get authorizationWindow() { return this.lockEpoch; }

  constructor(
    protected readonly cache: SyncCache,
    private readonly transport: SyncTransport,
    private readonly options: { enabled?: boolean; newId?: () => string; pollIntervalMs?: number; identity?: () => string | null } = {},
  ) {
    super();
    cache.addEventListener('locked', this.onLocked);
    cache.addEventListener('expired', this.onExpired);
    cache.addEventListener('expiring', this.onExpiring);
    if (options.enabled && typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline);
      this.timer = setInterval(() => { void this.pollChanges(); }, options.pollIntervalMs ?? 5000);
    }
  }

  /** `revocations` counts, per document, the refusals and withdrawals seen: a copy shown under an older count must go. */
  snapshot(): { unlocked: boolean; unlockedScopes: Array<'drafts' | 'learning'>; cursor: string | null; pending: PendingDraft[]; revocations: Record<string, number> } {
    return { unlocked: this.unlocked, unlockedScopes: [...this.scopes], cursor: this.cursor, pending: structuredClone([...this.rows.values()]),
      revocations: Object.fromEntries(this.documentGenerations) };
  }

  /**
   * The learning reference of one review document as the last authority snapshot describes it: its revision,
   * its ancestry from the parent chain, and the content revision to cache or read (the adopted one by default).
   * Null while learning is locked or the snapshot does not list the document.
   */
  reviewReference(documentId: string, contentRevisionId?: string | null): LearningReference | null {
    documentId = canonical(documentId);
    const projection = this.projections.get(documentId);
    if (!this.scopes.has('learning') || projection?.object_type !== 'review_document') return null;
    const remembered = this.defaultRevisions.get(documentId);
    const content = contentRevisionId ?? projection.adopted_revision_id ?? (remembered?.revision === projection.revision ? remembered.contentRevisionId : null);
    if (!content || !uuid(content)) return null;
    // Each content revision of one document version is its own record: the generation is derived from its id.
    return { scope: 'learning', objectType: 'review_document', objectId: documentId, revision: projection.revision, generation: contentGeneration(content), contentRevisionId: content, ancestry: this.ancestryOf(documentId) };
  }

  /** The revision the reader opens by default for this document version (adopted, else latest personal, else a candidate). */
  rememberDefaultRevision(documentId: string, revision: number, contentRevisionId: string) {
    this.defaultRevisions.set(canonical(documentId), { revision, contentRevisionId });
  }

  /**
   * The server refused this document outright (403, 404, 410): its exact grants go now, before any poll
   * reports the revocation, so no cached copy of it can be authorized again in this session.
   */
  revokeDocument(documentId: string) {
    // Routes may spell a UUID in any case; grants and projections use the server's canonical form.
    documentId = canonical(documentId);
    this.documentGenerations.set(documentId, this.documentGeneration(documentId) + 1);
    for (const key of [...this.exactAuthority]) if ((JSON.parse(key) as unknown[])[1] === documentId) this.exactAuthority.delete(key);
    this.defaultRevisions.delete(documentId);
    this.learningEpoch++;
    this.changed();
  }

  /**
   * The server's complete revision list for a document it answered for: a revision it no longer lists (e.g. after one
   * of its sources was revoked) loses its grant and its place as the default, and reads in flight for it grant nothing.
   * `listedAt` is when the list arrived (Date.now()); an exact read started after it is newer evidence and stands.
   */
  listedRevisions(documentId: string, revisionIds: readonly string[], listedAt: number) {
    documentId = canonical(documentId);
    if (listedAt < (this.listed.get(documentId)?.at ?? -Infinity)) return;
    // Kept even when nothing was granted yet: a read already in flight for an omitted revision is refused on arrival.
    this.listed.set(documentId, { at: listedAt, ids: new Set(revisionIds.map(canonical)) });
    const withdrawn = (revisionId: string) =>
      this.omitted(documentId, revisionId, this.revisionReadAt.get(JSON.stringify(['revision', documentId, revisionId])) ?? -Infinity);
    let dropped = false;
    for (const key of [...this.exactAuthority]) {
      const [kind, document, revision] = JSON.parse(key) as unknown[];
      if (kind === 'revision' && document === documentId && typeof revision === 'string' && withdrawn(revision)) { this.exactAuthority.delete(key); dropped = true; }
    }
    const remembered = this.defaultRevisions.get(documentId);
    if (remembered && withdrawn(remembered.contentRevisionId)) { this.defaultRevisions.delete(documentId); dropped = true; }
    if (!dropped) return;
    this.documentGenerations.set(documentId, this.documentGeneration(documentId) + 1);
    this.learningEpoch++;
    this.changed();
  }

  /** The server refused this revision: its grant and default place go, and reads of the document in flight grant nothing. */
  private revokeRevision(documentId: string, revisionId: string) {
    this.exactAuthority.delete(JSON.stringify(['revision', documentId, revisionId]));
    if (this.defaultRevisions.get(documentId)?.contentRevisionId === revisionId) this.defaultRevisions.delete(documentId);
    this.documentGenerations.set(documentId, this.documentGeneration(documentId) + 1);
    this.changed();
  }

  /** The latest complete list omits this revision, and the exact read that started at `readAt` is not newer than it. */
  private omitted(documentId: string, revisionId: string, readAt: number) {
    const listed = this.listed.get(documentId);
    return !!listed && readAt <= listed.at && !listed.ids.has(canonical(revisionId));
  }

  /** While online, grants the base an offline edit of this document will start from, so a later offline save needs no server read. */
  async primeEditorBase(documentId: string, contentRevisionId: string | null): Promise<void> {
    documentId = canonical(documentId);
    const epoch = this.epoch;
    if (contentRevisionId) await this.authorizeRevision(documentId, contentRevisionId, epoch);
    else await this.authorizeNote(documentId, epoch);
  }

  /** Semester, course and classroom above an object, from the parent chain of the last authority snapshot. */
  ancestryOf(objectId: string): CacheAncestry {
    objectId = canonical(objectId);
    const ancestry: CacheAncestry = { semesterId: null, courseId: null, classSessionId: null };
    const seen = new Set<string>();
    for (let parent = this.projections.get(objectId)?.parent_id ?? null; parent && !seen.has(parent); parent = this.projections.get(parent)?.parent_id ?? null) {
      seen.add(parent);
      const kind = this.projections.get(parent)?.object_type;
      if (kind === 'class_session') ancestry.classSessionId = parent;
      else if (kind === 'course') ancestry.courseId = parent;
      else if (kind === 'semester') ancestry.semesterId = parent;
    }
    return ancestry;
  }

  /** Open offline windows of this runtime's purposes, for display. */
  windows(): Array<{ scope: 'drafts' | 'learning'; expiresAt: number }> {
    return (this.cache.unlockedScopes?.() ?? []).flatMap(window =>
      (window.scope === 'drafts' || window.scope === 'learning') && this.scopes.has(window.scope) ? [{ scope: window.scope, expiresAt: window.expiresAt }] : []);
  }

  private changed() { this.dispatchEvent(new Event('change')); }
  /** The server applied a queued write: pages showing server data for that object should read it again. */
  private applied(objectId: string) { this.dispatchEvent(new CustomEvent('applied', { detail: { objectId } })); }
  private documentGeneration(documentId: string) { return this.documentGenerations.get(documentId) ?? 0; }
  /** A refusal of this document arrived while the read was in flight: its answer grants nothing. */
  private sameDocument(documentId: string, generation: number) {
    if (this.documentGeneration(documentId) !== generation) throw new SyncError('AUTHORITY_UNAVAILABLE');
  }
  private enabled() { if (!this.options.enabled || this.closing) throw new SyncError('DISABLED'); }
  private sameEpoch(epoch: number) {
    if (epoch !== this.epoch || this.closing || (this.options.identity && this.options.identity() !== this.identity)) throw new SyncError('LOCKED');
  }
  private current(epoch: number) { this.sameEpoch(epoch); if (!this.unlocked) throw new SyncError('LOCKED'); }
  private scoped(epoch: number) { this.sameEpoch(epoch); if (!this.scopes.size) throw new SyncError('LOCKED'); }
  private newId() { return this.options.newId?.() ?? crypto.randomUUID(); }

  /** The caller has established its authenticated session before calling this entry point. */
  async unlock(password: string, mfaCode?: string): Promise<void> {
    this.enabled();
    if (this.refreshInProgress) throw new SyncError('SYNC_BUSY');
    this.refreshInProgress = true;
    const access = this.accessVersion;
    // An open learning window of the same session survives a draft unlock; anything else starts from a clean lock.
    let keepLearning = this.scopes.has('learning') && !!this.cache.closeScope
      && (!this.options.identity || this.options.identity() === this.identity);
    if (!keepLearning) { this.identity = this.options.identity?.(); this.cache.lock(); }
    try {
      if (this.flushing) await this.flushing.catch(() => undefined);
      if (this.polling) await this.polling;
      try { await this.refreshAuthority(keepLearning); }
      catch (error) {
        if (errorCode(error) !== 'CURSOR_EXPIRED') throw error;
        // A gap in the change feed may hide a revocation: every view and exact grant goes before the rebuild.
        keepLearning = false;
        this.cache.lock();
        await this.refreshAuthority(false);
      }
      if (access !== this.accessVersion) throw new SyncError('LOCKED');
      const epoch = this.epoch;
      await this.cache.unlockScope('drafts', password, mfaCode);
      this.sameEpoch(epoch);
      this.unlocked = true;
      this.scopes.add('drafts');
      this.cache.bindLegacyDraftAuthority?.(header => this.legacyDraftAvailable(header, epoch));
      await this.restore();
    } catch (error) { if (keepLearning && errorCode(error) !== 'CURSOR_EXPIRED') this.cache.closeScope!('drafts'); else this.cache.lock(); throw error; }
    finally { this.refreshInProgress = false; }
  }

  /** Adds the learning scope after fresh online authority checks. Existing draft keys keep their original deadline. */
  async unlockLearning(password: string, mfaCode?: string): Promise<void> {
    this.enabled();
    if (this.refreshInProgress) throw new SyncError('SYNC_BUSY');
    this.refreshInProgress = true;
    const access = this.accessVersion;
    if (!this.scopes.size) this.identity = this.options.identity?.();
    const keepDrafts = this.scopes.has('drafts') && !!this.cache.closeScope;
    try {
      if (this.flushing) await this.flushing;
      if (this.polling) await this.polling;
      await this.refreshAuthority(true);
      if (access !== this.accessVersion) throw new SyncError('LOCKED');
      const epoch = this.epoch;
      await this.cache.unlockScope('learning', password, mfaCode);
      this.sameEpoch(epoch);
      this.scopes.add('learning');
      this.changed();
    } catch (error) { if (keepDrafts && errorCode(error) !== 'CURSOR_EXPIRED') this.cache.closeScope!('learning'); else this.cache.lock(); throw error; }
    finally { this.refreshInProgress = false; }
    // Online now: the retained review copies are authorized again by fresh server reads, so they stay readable after a
    // reload. This runs after the refresh guard is released, so polls and sends are not held up by a slow read.
    // Fenced by the window's lifetime only: an unrelated course change seen by a poll meanwhile does not abort it.
    const lock = this.lockEpoch, windowId = this.learningWindow;
    await this.restoreLearningGrants(lock, windowId);
    // Success is reported only if the window this unlock opened is still open.
    this.learningOpen(lock, windowId);
  }

  /**
   * The learning window open at `lock`/`windowId` is still the open one; with `learningEpoch`, learning metadata has
   * not changed since either (as a read of cached plaintext requires).
   */
  private learningOpen(lock: number, windowId: number, learningEpoch?: number) {
    if (lock !== this.lockEpoch || windowId !== this.learningWindow || (learningEpoch !== undefined && learningEpoch !== this.learningEpoch)
      || !this.scopes.has('learning') || this.closing
      || (this.options.identity && this.options.identity() !== this.identity)) throw new SyncError('LOCKED');
  }

  /**
   * Re-reads from the server the exact revision of each retained review copy (most recently verified first, at most
   * RESTORE_LIMIT): a fresh read even where a grant is still held, so a revision the server now refuses loses its grant.
   * A copy that cannot be checked now is skipped; losing the learning window stops the restore. For a document without
   * an adopted revision, the default is chosen as the reader chooses it: the newest personal revision, else the newest
   * candidate, among the copies the server confirmed.
   */
  private async restoreLearningGrants(lock: number, windowId: number) {
    if (!this.cache.learningHeaders) return;
    const headers = (await this.cache.learningHeaders()).filter(header => header.objectType === 'review_document' && uuid(header.contentRevisionId)
      && this.projections.get(header.objectId)?.object_type === 'review_document' && this.projections.get(header.objectId)?.revision === header.revision)
      .sort((a, b) => (b.verifiedAt ?? 0) - (a.verifiedAt ?? 0)).slice(0, RESTORE_LIMIT);
    const confirmed = new Map<string, Array<{ header: CacheWrite; revision: S['ReviewRevision'] }>>();
    for (const header of headers) {
      this.learningOpen(lock, windowId);
      const documentId = canonical(header.objectId);
      // Checked again per copy: a change seen meanwhile may have moved this document past the cached version.
      if (this.projections.get(documentId)?.revision !== header.revision) continue;
      const key = JSON.stringify(['revision', documentId, header.contentRevisionId]);
      // Withdrawn first, so a refusal ends the grant rather than locking every window.
      this.exactAuthority.delete(key);
      let revision: S['ReviewRevision'];
      // A definitive refusal withdraws the revision and fences reads of this document already in flight.
      try { revision = await this.exactRevision(documentId, header.contentRevisionId!, () => this.learningOpen(lock, windowId), true); }
      catch (error) { if (errorCode(error) === 'LOCKED') throw error; continue; }
      confirmed.set(documentId, [...(confirmed.get(documentId) ?? []), { header, revision }]);
    }
    for (const [documentId, copies] of confirmed) {
      const projection = this.projections.get(documentId);
      if (!projection || projection.adopted_revision_id || this.defaultRevisions.has(documentId)
        || copies.some(copy => copy.header.revision !== projection.revision)) continue;
      const newest = (kind: string) => copies.filter(copy => copy.revision.kind === kind).sort((a, b) => Date.parse(b.revision.created_at) - Date.parse(a.revision.created_at))[0];
      const pick = newest('personal') ?? newest('ai_candidate');
      if (pick) this.defaultRevisions.set(documentId, { revision: pick.header.revision, contentRevisionId: pick.header.contentRevisionId! });
    }
    this.changed();
  }

  private async refreshAuthority(preserveKeys = false): Promise<void> {
    let epoch = this.epoch;
    const start = this.cursor;
    const bootstrap = await this.transport.bootstrap();
    this.sameEpoch(epoch);
    this.installBootstrap(bootstrap);
    await this.consumeChanges(start ?? bootstrap.watermark);
    const reconcile = this.cache.reconcileLearning([...this.projections.values()], { preserveKeys });
    epoch = this.epoch;
    await reconcile;
    this.sameEpoch(epoch);
  }

  private installBootstrap(bootstrap: S['SyncBootstrap']) {
    const projections = this.parseBootstrap(bootstrap);
    // A complete snapshot can establish revocation even when its event cursor has expired.
    // Keep this authority baseline separate from projections invalidated by ordinary changes.
    const lostAuthority = [...this.authority].some(([id, kind]) => projections.get(id)?.object_type !== kind);
    this.projections = projections;
    this.authority = new Map([...projections].map(([id, value]) => [id, value.object_type]));
    this.metadataDirty = false;
    if (lostAuthority && this.scopes.size) this.cache.lock();
  }

  private parseBootstrap(bootstrap: S['SyncBootstrap']): Map<string, Projection> {
    if (!bootstrap || bootstrap.projection_complete !== true || !Array.isArray(bootstrap.projections)
      || !positive(bootstrap.maximum_projection_count) || bootstrap.projections.length > bootstrap.maximum_projection_count
      || typeof bootstrap.watermark !== 'string' || !bootstrap.watermark) throw new SyncError('INCOMPATIBLE_CLIENT');
    const projections = new Map<string, Projection>();
    for (const projection of bootstrap.projections) {
      if (!uuid(projection.object_id) || !positive(projection.revision)
        || !['semester', 'course', 'class_session', 'review_document', 'mark', 'preferences'].includes(projection.object_type)
        || (projection.parent_id !== null && !uuid(projection.parent_id))
        || (projection.adopted_revision_id !== null && !uuid(projection.adopted_revision_id))
        || !Number.isFinite(Date.parse(projection.updated_at)) || projections.has(projection.object_id)) throw new SyncError('INCOMPATIBLE_CLIENT');
      projections.set(projection.object_id, structuredClone(projection));
    }
    return projections;
  }

  private async consumeChanges(start: string): Promise<void> {
    let epoch = this.epoch;
    let cursor = start;
    // Keep the bootstrap watermark until the pending changes can be applied.
    this.cursor ??= start;
    const reconciled = new Set<string>();
    let pending: readonly string[];
    try { pending = await this.cache.pendingDeletionIds(); }
    catch (error) {
      this.sameEpoch(epoch);
      this.cache.lock();
      throw error;
    }
    this.sameEpoch(epoch);
    if (pending.length) {
      const fencing = this.cache.lockForDeletion(pending);
      epoch = this.epoch;
      await fencing;
      this.sameEpoch(epoch);
      for (const id of pending) {
        epoch = await this.reconcileDeletionDetail(id, epoch);
        reconciled.add(id);
      }
    }
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      let page: S['Changes'];
      try { page = await this.transport.changes(cursor); }
      catch (error) {
        this.sameEpoch(epoch);
        if (errorCode(error) === 'CURSOR_EXPIRED') this.cursor = null;
        throw error;
      }
      this.sameEpoch(epoch);
      if (!page || !Array.isArray(page.items)) {
        this.cache.lock();
        throw new SyncError('INCOMPATIBLE_CLIENT');
      }
      const malformed = typeof page.next_cursor !== 'string' || !page.next_cursor || typeof page.has_more !== 'boolean'
        || (page.has_more && page.next_cursor === cursor) || !page.items.every(validChange);
      if (malformed) {
        this.cache.lock();
        epoch = this.epoch;
      }
      const discovered = page.items.filter(change => validChange(change) && change.object_type === 'deletion'
        && !reconciled.has(change.object_id)).map(change => change.object_id);
      if (discovered.length) {
        // Persist and announce the revocation barrier before querying its scope.
        const fencing = this.cache.lockForDeletion(discovered);
        epoch = this.epoch;
        await fencing;
        this.sameEpoch(epoch);
      }
      if (malformed) {
        // A malformed neighbor cannot erase notice of a valid deletion.
        throw new SyncError('INCOMPATIBLE_CLIENT');
      }
      for (const change of page.items) {
        if (change.object_type === 'deletion') {
          if (!reconciled.has(change.object_id)) {
            epoch = await this.reconcileDeletionDetail(change.object_id, epoch);
            reconciled.add(change.object_id);
          }
        } else if (change.deleted) {
          const applying = this.cache.applyDeletion({ object_type: change.object_type, object_id: change.object_id, deletion_id: change.event_id, state: 'access_revoked' }, { retainDrafts: true });
          epoch = this.epoch;
          await applying;
          this.sameEpoch(epoch);
          this.removeProjection(change.object_type, change.object_id);
        }
        else {
          // A retained document projection does not authorize every historical source-backed body.
          // Revoke delivered and in-flight plaintext before reauthorizing exact revisions on unlock.
          if (change.object_type === 'review_document' && this.scopes.size && this.protectedDocuments.has(change.object_id)) { this.cache.lock(); epoch = this.epoch; }
          // The old metadata cannot authorize a newly changed body or moved object. Hydrate on a new snapshot.
          const previous = this.projections.get(change.object_id);
          if (['semester', 'course', 'class_session', 'review_document', 'mark', 'preferences'].includes(change.object_type)) {
            if (!previous || previous.revision < change.revision) this.projections.delete(change.object_id);
            this.metadataDirty = true;
            this.learningEpoch++;
            const invalidating = this.cache.reconcileLearning([...this.projections.values()].filter(value => value.object_id !== change.object_id), { preserveKeys: true });
            epoch = this.epoch;
            await invalidating;
            this.sameEpoch(epoch);
          }
        }
      }
      cursor = page.next_cursor;
      this.cursor = cursor;
      if (!page.has_more) return;
    }
    throw new SyncError('CAPACITY_EXCEEDED');
  }

  private async reconcileDeletionDetail(id: string, epoch: number): Promise<number> {
    const deletion = await this.transport.deletion(id);
    this.sameEpoch(epoch);
    // INT fix A1: a course or semester deletion also closed the classrooms moved out of it but bound to its material.
    const moved: unknown = deletion?.moved_class_session_ids;
    if (!deletion || deletion.id !== id || !uuid(deletion.scope_id)
      || !['account', 'semester', 'course', 'class_session', 'audio', 'media_asset'].includes(deletion.scope_type)
      || !['access_revoked', 'pending_delete', 'delete_failed', 'deleted'].includes(deletion.state)
      || !Array.isArray(moved) || moved.length > 5000 || !moved.every(uuid) || new Set(moved).size !== moved.length
      || (moved.length && !['course', 'semester'].includes(deletion.scope_type))) throw new SyncError('INCOMPATIBLE_CLIENT');
    // The moved classrooms first, the scope last: only the scope lifts the persistent fence. An interruption
    // leaves the fence in place, and the next pass applies the whole (idempotent) detail again.
    let lockedEpoch = epoch;
    for (const classId of moved as string[]) {
      const closing = this.cache.applyDeletion({ object_type: 'class_session', object_id: classId,
        deletion_id: deletion.id, state: deletion.state }, { retainDrafts: true });
      lockedEpoch = this.epoch;
      await closing;
      this.sameEpoch(lockedEpoch);
    }
    const applying = this.cache.applyDeletion({ object_type: deletion.scope_type, object_id: deletion.scope_id,
      deletion_id: deletion.id, state: deletion.state }, { retainDrafts: true, completeFence: true });
    lockedEpoch = this.epoch;
    await applying;
    this.sameEpoch(lockedEpoch);
    this.removeProjection(deletion.scope_type, deletion.scope_id);
    for (const classId of moved as string[]) this.removeProjection('class_session', classId);
    return lockedEpoch;
  }

  private removeProjection(kind: string, id: string) {
    if (kind === 'account') { this.projections.clear(); return; }
    if (kind === 'audio' || kind === 'media_asset') return;
    const removed = new Set([id]);
    for (let pass = 0; pass < 4; pass++) {
      for (const [objectId, projection] of this.projections) {
        if (removed.has(objectId) || (projection.parent_id && removed.has(projection.parent_id))) {
          removed.add(objectId); this.projections.delete(objectId);
        }
      }
    }
  }

  /** The full bootstrap filters classrooms against both the current and material-owning courses.
   * Recheck its live projection on every access, including historical and conflict-editor drafts. */
  private legacyDraftAvailable(header: CacheWrite, epoch: number): boolean {
    if (epoch !== this.epoch || !this.unlocked || this.closing
      || (this.options.identity && this.options.identity() !== this.identity)) return false;
    const objectId = header.objectType === 'sync_editor_recovery' ? header.recoverySourceObjectId : header.objectId;
    if (!objectId || !this.permitted({ ...header, objectId })) return false;
    const source = this.projections.get(objectId)!;
    const classroom = header.ancestry.classSessionId;
    if (source.object_type === 'preferences' || source.object_type === 'course') return classroom === null;
    return (source.object_type === 'review_document' || source.object_type === 'mark')
      && !!source.parent_id && (!classroom || classroom === source.parent_id)
      && this.projections.get(source.parent_id)?.object_type === 'class_session';
  }

  private permitted(reference: CacheWrite, operation?: SyncOperation): boolean {
    const projection = this.projections.get(reference.objectId);
    const ancestry = reference.ancestry;
    return !!projection && (!operation || projection.object_type === projectionType(operation))
      && (!ancestry.semesterId || this.projections.get(ancestry.semesterId)?.object_type === 'semester')
      && (!ancestry.courseId || this.projections.get(ancestry.courseId)?.object_type === 'course')
      && (!ancestry.classSessionId || this.projections.get(ancestry.classSessionId)?.object_type === 'class_session');
  }

  private row(reference: CacheWrite, state: SyncState, error: string | null = null, conflictId: string | null = null) {
    this.rows.set(keyOf(reference), { reference: structuredClone(reference), state, error, conflictId });
    this.changed();
  }

  private async restore() {
    const epoch = this.epoch;
    const references = await this.cache.pendingDraftReferences();
    this.current(epoch);
    for (const reference of references) {
      if (reference.objectType === 'sync_editor_recovery') continue;
      if (!this.permitted(reference)) { this.row(reference, 'restricted', 'AUTHORITY_UNAVAILABLE'); continue; }
      try { await this.load(reference); this.current(epoch); this.row(reference, 'local_only'); }
      catch (error) { this.current(epoch); this.row(reference, ['GONE', 'AUTHORITY_UNAVAILABLE'].includes(errorCode(error)) ? 'restricted' : 'failed', errorCode(error)); }
    }
  }

  /** Privately inspect the authenticated local envelope before deciding which exact sources to authorize. */
  private async readStoredEnvelope(reference: CacheWrite, epoch: number): Promise<Envelope> {
    if (!this.permitted(reference)) throw new SyncError('AUTHORITY_UNAVAILABLE');
    const bytes = await this.cache.read(reference);
    if (!bytes) throw new SyncError('DRAFT_UNAVAILABLE');
    try {
      this.current(epoch);
      const envelope = decodeSyncDraftEnvelope(bytes);
      if (!envelope) throw new SyncError('UNSUPPORTED_DRAFT');
      if (!syncDraftMatchesReference(envelope, reference) || !this.permitted(reference, envelope.operation)
        || (reference.resolutionOf && (envelope.kind !== 'resolve' || !resolvesDraft(reference, envelope.original)))) {
        throw new SyncError('CORRUPT_DRAFT');
      }
      return envelope;
    } finally { bytes.fill(0); }
  }

  private async authorizeStoredEnvelope(reference: CacheWrite, envelope: Envelope, epoch: number) {
    const value = envelope.kind === 'write' ? envelope.operation : { conflict_id: envelope.conflictId, body: envelope.resolution };
    if (await syncFingerprint(value) !== envelope.requestHash) throw new SyncError('CORRUPT_DRAFT');
    this.current(epoch);
    await this.authorizeOperation(envelope.operation, epoch);
    if (envelope.kind === 'resolve') {
      if (!this.exactAuthority.has(JSON.stringify(['conflict', reference.objectId, envelope.conflictId]))) await this.fetchConflict(envelope.conflictId, reference.objectId, epoch);
      if (envelope.resolution.merged_operation) await this.authorizeOperation(envelope.resolution.merged_operation, epoch);
    }
    this.current(epoch);
    this.bindings.set(keyOf(reference), this.receiptBinding(envelope));
  }

  private async load(reference: CacheWrite): Promise<Envelope> {
    const epoch = this.epoch;
    const envelope = await this.readStoredEnvelope(reference, epoch);
    await this.authorizeStoredEnvelope(reference, envelope, epoch);
    return envelope;
  }

  private authorizationFailure(error: unknown, key: string): never {
    if (['NOT_FOUND', 'FORBIDDEN', 'GONE'].includes(errorCode(error))) {
      if (this.exactAuthority.has(key)) this.cache.lock();
      throw new SyncError('AUTHORITY_UNAVAILABLE');
    }
    throw error;
  }

  /** Online exact hydration also primes a bounded, memory-only authority grant for offline edits. */
  async readReviewRevision(documentId: string, revisionId: string): Promise<S['ReviewRevision']> {
    const epoch = this.epoch;
    return this.exactRevision(canonical(documentId), revisionId, () => this.scoped(epoch));
  }

  /**
   * One exact revision read from the server, granting it on success. `check` is the caller's own fence: draft work
   * uses the draft epoch, learning work its learning window, so a draft window closing does not stop a learning read.
   */
  private async exactRevision(documentId: string, revisionId: string, check: () => void, withdrawOnRefusal = false): Promise<S['ReviewRevision']> {
    this.enabled();
    const generation = this.documentGeneration(documentId);
    check();
    if (!uuid(revisionId) || this.projections.get(documentId)?.object_type !== 'review_document') throw new SyncError('AUTHORITY_UNAVAILABLE');
    const key = JSON.stringify(['revision', documentId, revisionId]);
    this.protectedDocuments.add(documentId);
    const readAt = Date.now();
    let revision: S['ReviewRevision'];
    try { revision = await this.transport.reviewRevision(revisionId); }
    catch (error) {
      check();
      // A restore's refusal withdraws this revision only (fencing reads of it in flight), even if one of them granted
      // it meanwhile; elsewhere a refusal of a held grant locks every window.
      if (withdrawOnRefusal && ['NOT_FOUND', 'FORBIDDEN', 'GONE'].includes(errorCode(error))) { this.revokeRevision(documentId, revisionId); throw new SyncError('AUTHORITY_UNAVAILABLE'); }
      this.authorizationFailure(error, key);
    }
    check();
    this.sameDocument(documentId, generation);
    // A complete list that arrived meanwhile and omits this revision withdraws it.
    if (this.omitted(documentId, revisionId, readAt)) throw new SyncError('AUTHORITY_UNAVAILABLE');
    if (revision.id !== revisionId || canonical(revision.document_id) !== documentId || !positive(revision.revision)) throw new SyncError('INCOMPATIBLE_CLIENT');
    this.exactAuthority.add(key);
    this.revisionReadAt.set(key, readAt);
    return structuredClone(revision);
  }

  private async authorizeRevision(documentId: string, revisionId: string, epoch: number) {
    this.scoped(epoch);
    if (!this.exactAuthority.has(JSON.stringify(['revision', documentId, revisionId]))) await this.readReviewRevision(documentId, revisionId);
    this.scoped(epoch);
  }

  /** Exact authority for a learning read or write, fenced by the learning window only. */
  private async authorizeLearningRevision(documentId: string, revisionId: string, lock: number, windowId: number, learningEpoch: number) {
    const check = () => this.learningOpen(lock, windowId, learningEpoch);
    check();
    if (!this.exactAuthority.has(JSON.stringify(['revision', documentId, revisionId]))) await this.exactRevision(canonical(documentId), revisionId, check);
    check();
  }

  private async authorizeOperation(operation: SyncOperation, epoch: number) {
    if (operation.object_type !== 'personal_revision') return;
    const revisionId = operation.payload.base_content_revision_id;
    if (revisionId !== null) { await this.authorizeRevision(operation.object_id, revisionId, epoch); return; }
    await this.authorizeNote(operation.object_id, epoch);
  }

  private async authorizeNote(documentId: string, epoch: number) {
    this.scoped(epoch);
    const key = JSON.stringify(['note', documentId]);
    if (!this.exactAuthority.has(key)) {
      const generation = this.documentGeneration(documentId);
      let document: S['ReviewDocument'];
      try { document = await this.transport.document(documentId); }
      catch (error) { this.scoped(epoch); this.authorizationFailure(error, key); }
      this.scoped(epoch);
      this.sameDocument(documentId, generation);
      if (document.id !== documentId || document.kind !== 'note') throw new SyncError('AUTHORITY_UNAVAILABLE');
      this.exactAuthority.add(key);
    }
    this.scoped(epoch);
  }

  private async fetchConflict(id: string, documentId: string, epoch: number, original?: WriteEnvelope): Promise<SyncConflict> {
    this.current(epoch);
    const key = JSON.stringify(['conflict', documentId, id]);
    this.protectedDocuments.add(documentId);
    const generation = this.documentGeneration(documentId);
    let conflict: SyncConflict;
    try { conflict = await this.transport.conflict(id); }
    catch (error) {
      this.current(epoch);
      if (!original || !object(error) || error.status !== 409 || error.code !== 'INCOMPATIBLE_CLIENT') {
        this.authorizationFailure(error, key);
      }
      // The original receipt can predate the authorized comparison. Replay its exact write once.
      const receipt = await this.pushWrite(original);
      this.current(epoch);
      this.validateReceipt(receipt, this.receiptBinding(original));
      if (receipt.status !== 'conflict' || receipt.conflict_id !== id || receipt.object_id !== documentId
        || !positive(receipt.revision)) {
        throw new SyncError('INVALID_RECEIPT');
      }
      const recovered = await this.fetchConflict(id, documentId, epoch);
      this.current(epoch);
      if (recovered.server_revision !== receipt.revision) throw new SyncError('INCOMPATIBLE_CLIENT');
      return recovered;
    }
    this.current(epoch);
    this.sameDocument(documentId, generation);
    if (conflict.id !== id || conflict.object_id !== documentId) throw new SyncError('INCOMPATIBLE_CLIENT');
    this.exactAuthority.add(key);
    return conflict;
  }

  /** A persistence rejection leaves the caller responsible for keeping the current editor input. */
  async enqueue(operation: SyncOperation, ancestry: CacheAncestry, generation: number): Promise<CacheWrite> {
    this.enabled();
    const epoch = this.epoch;
    this.current(epoch);
    const frozen = structuredClone(operation);
    validateOperation(frozen);
    if (!positive(generation)) throw new SyncError('INVALID_SYNC_OPERATION');
    const reference: CacheWrite = { scope: 'drafts', objectId: frozen.object_id, revision: frozen.base_revision, generation,
      ancestry: structuredClone(ancestry), operationId: frozen.op_id };
    if (!this.permitted(reference, frozen)) throw new SyncError('AUTHORITY_UNAVAILABLE');
    const envelope: WriteEnvelope = { schema: 1, kind: 'write', operation: frozen, requestHash: await syncFingerprint(frozen), batchId: frozen.op_id };
    this.current(epoch);
    await this.authorizeOperation(frozen, epoch);
    this.current(epoch);
    await this.persist(reference, envelope);
    this.current(epoch);
    this.row(reference, 'local_only');
    return structuredClone(reference);
  }

  private async persist(reference: CacheWrite, envelope: Envelope, replacement?: RejectedResolutionReplacement) {
    const epoch = this.epoch;
    const bytes = encoder.encode(JSON.stringify(envelope));
    try {
      await this.cache.put(reference, bytes, replacement);
      this.current(epoch);
      this.bindings.set(keyOf(reference), this.receiptBinding(envelope));
    }
    finally { bytes.fill(0); }
  }

  async readDraft(reference: CacheWrite): Promise<SyncOperation> {
    const epoch = this.epoch;
    this.current(epoch);
    const envelope = await this.load(structuredClone(reference));
    this.current(epoch);
    return structuredClone(envelope.operation);
  }

  /** Another tab can queue or acknowledge work after unlock. Enumerate storage without flushing or changing queue state. */
  async draftReferencesForExport(): Promise<CacheWrite[]> {
    const epoch = this.epoch;
    this.current(epoch);
    const references = await this.cache.pendingDraftReferences();
    this.current(epoch);
    // Editor branches have separate source and conflict checks in readConflictDrafts.
    return references.filter(reference => reference.objectType !== 'sync_editor_recovery');
  }

  /** What the user wrote in one stored draft: a resolution gives its merged text, anything else its own payload. */
  async readDraftPayload(reference: CacheWrite): Promise<SyncOperation> {
    const epoch = this.epoch;
    this.current(epoch);
    const envelope = await this.load(structuredClone(reference));
    this.current(epoch);
    return structuredClone((envelope.kind === 'resolve' ? envelope.resolution.merged_operation : undefined) ?? envelope.operation);
  }

  /**
   * Moves a stored write, unchanged and with its original operation ID, into another runtime's queue. The copy here goes
   * only after the other one is stored. Both look up the receipt of that ID before sending, so it is applied at most once.
   */
  async moveDraft(reference: CacheWrite, target: OfflineSyncRuntime): Promise<void> {
    const epoch = this.epoch;
    this.current(epoch);
    const frozen = structuredClone(reference);
    if (frozen.resolutionOf || [...this.rows.values()].some(row => resolvesDraft(row.reference, frozen))) throw new SyncError('INVALID_RESOLUTION');
    const envelope = await this.load(frozen);
    this.current(epoch);
    if (envelope.kind !== 'write') throw new SyncError('INVALID_RESOLUTION');
    await target.enqueue(envelope.operation, frozen.ancestry, frozen.generation);
    this.current(epoch);
    await this.cache.acknowledgeDraft(frozen, envelope.operation.op_id);
    this.current(epoch);
    this.removeRow(frozen);
    this.changed();
  }

  /** Accept input only while authorized; the cache immediately starts write-only encryption. */
  saveConflictDraft(source: CacheWrite, body: string, note: string, editorId: string, generation: number,
    contentRevisionId?: string | null): Promise<CacheWrite> {
    try { return this.startConflictDraft(source, body, note, editorId, generation, contentRevisionId); }
    catch (error) {
      // A rejected edit can precede encryption. A late success for an earlier generation cannot clear it.
      if (positive(generation) && generation > (this.editorGenerations.get(editorId) ?? 0)) this.editorGenerations.set(editorId, generation);
      this.editorErrors.set(editorId, error);
      this.editorRiskChanged();
      throw error;
    }
  }

  private startConflictDraft(source: CacheWrite, body: string, note: string, editorId: string, generation: number,
    contentRevisionId?: string | null): Promise<CacheWrite> {
    this.current(this.epoch);
    const original = structuredClone(source);
    const row = this.rows.get(keyOf(original));
    const binding = this.bindings.get(keyOf(original));
    if (!uuid(editorId) || !positive(generation) || generation <= (this.editorGenerations.get(editorId) ?? 0)
      || !row?.conflictId || !binding || typeof body !== 'string' || typeof note !== 'string'
      || body.length > 120000 || note.length > 12000
      || !this.exactAuthority.has(JSON.stringify(['conflict', original.objectId, row.conflictId]))) throw new SyncError('INVALID_RESOLUTION');
    if (contentRevisionId !== undefined && contentRevisionId !== null && !uuid(contentRevisionId)) {
      throw new SyncError('INVALID_RESOLUTION');
    }
    const parentOverride = contentRevisionId === binding.baseContentRevisionId ? undefined : contentRevisionId;
    if ((parentOverride === null && !this.exactAuthority.has(JSON.stringify(['note', original.objectId])))
      || (parentOverride && !this.exactAuthority.has(JSON.stringify(['revision', original.objectId, parentOverride])))) {
      throw new SyncError('AUTHORITY_UNAVAILABLE');
    }
    this.editorGenerations.set(editorId, generation);
    const revisionAuthority = parentOverride === undefined ? {} : { contentRevisionId: parentOverride };
    const reference: CacheWrite = { scope: 'drafts', objectType: 'sync_editor_recovery', objectId: editorId, revision: original.revision,
      generation, operationId: this.newId(), ancestry: structuredClone(original.ancestry), recoveryFor: original.operationId,
      recoveryConflictId: row.conflictId, recoverySourceObjectId: original.objectId, ...revisionAuthority };
    const bytes = encoder.encode(JSON.stringify({ schema: 1, kind: 'editor_recovery', source: original, conflictId: row.conflictId,
      sourceHash: binding.requestHash, body, note, ...revisionAuthority } satisfies EditorEnvelope));
    let writing: Promise<void>;
    try { writing = this.cache.saveRecoveryDraft(reference, bytes); }
    catch (error) { this.editorErrors.set(editorId, error); this.editorRiskChanged(); throw error; }
    finally { bytes.fill(0); }
    const tracked = writing.then(() => { if (this.editorGenerations.get(editorId) === generation) this.editorErrors.delete(editorId); }, error => {
      if (this.editorGenerations.get(editorId) === generation) this.editorErrors.set(editorId, error);
      throw error;
    });
    this.editorSaves.add(tracked);
    this.editorRiskChanged();
    void tracked.finally(() => { this.editorSaves.delete(tracked); this.editorRiskChanged(); }).catch(() => undefined);
    // The result contains routing metadata only; ciphertext completion never reopens the view.
    return tracked.then(() => structuredClone(reference));
  }

  /** Only this boolean is needed to guard sign-out in another tab. A lock does not finish an editor write. */
  hasUnsavedEditorDrafts() { return this.editorSaves.size > 0 || this.editorErrors.size > 0; }
  private editorRiskChanged() { this.dispatchEvent(new Event('editorrisk')); }

  async awaitEditorDraftSaves(): Promise<void> {
    await Promise.all([...this.editorSaves]);
    if (this.editorErrors.size) throw this.editorErrors.values().next().value;
  }

  async retryEditorDraftSaves(): Promise<void> {
    await Promise.allSettled([...this.editorSaves]);
    for (const result of await this.cache.retryRecoveryDrafts()) {
      if (this.editorGenerations.get(result.objectId) !== result.generation) continue;
      if (result.error) this.editorErrors.set(result.objectId, result.error);
      else this.editorErrors.delete(result.objectId);
    }
    this.editorRiskChanged();
    if (this.editorErrors.size) throw this.editorErrors.values().next().value;
  }

  async readConflictDrafts(source: CacheWrite): Promise<ConflictDraft[]> {
    return this.collectConflictDrafts(source, true);
  }

  private async collectConflictDrafts(source: CacheWrite, requireAvailable: boolean): Promise<ConflictDraft[]> {
    const epoch = this.epoch;
    this.current(epoch);
    const original = structuredClone(source);
    if (!this.permitted(original)) throw new SyncError('AUTHORITY_UNAVAILABLE');
    const references = await this.cache.pendingDraftReferences();
    this.current(epoch);
    const drafts: ConflictDraft[] = [];
    let restricted: unknown;
    for (const reference of references.filter(value => value.objectType === 'sync_editor_recovery' && value.recoveryFor === original.operationId)) {
      try {
        const authorized = await this.authorizedEditorEnvelope(reference, epoch);
        if (!authorized) continue;
        const { saved, baseContentRevisionId } = authorized;
        if (keyOf(saved.source) !== keyOf(original) || saved.source.operationId !== original.operationId) {
          throw new SyncError('CORRUPT_DRAFT');
        }
        drafts.push({ reference: structuredClone(reference), body: saved.body, note: saved.note, baseContentRevisionId });
      } catch (error) {
        if (epoch !== this.epoch || !restrictedRecovery(error)) throw error;
        restricted ??= error;
      }
    }
    this.current(epoch);
    if (requireAvailable && !drafts.length && restricted) throw restricted;
    return drafts;
  }

  /** Find retained editor branches after reload without relying on an in-memory original outbox ref. */
  async listConflictDraftSources(): Promise<ConflictDraftSource[]> {
    const epoch = this.epoch;
    this.current(epoch);
    const references = await this.cache.pendingDraftReferences();
    this.current(epoch);
    const sources = new Map<string, ConflictDraftSource>();
    for (const reference of references.filter(value => value.objectType === 'sync_editor_recovery')) {
      try {
        const authorized = await this.authorizedEditorEnvelope(reference, epoch);
        if (authorized) {
          const { source } = authorized.saved;
          sources.set(JSON.stringify([keyOf(source), source.operationId]), { source: structuredClone(source), state: 'available' });
        }
      } catch (error) {
        this.current(epoch);
        if (!restrictedRecovery(error)) throw error;
        sources.set(`restricted:${reference.objectId}`, { source: null, reference: structuredClone(reference), state: 'restricted' });
      }
    }
    this.current(epoch);
    return [...sources.values()];
  }

  private async authorizedEditorEnvelope(reference: CacheWrite, epoch: number) {
    const saved = await this.readEditorEnvelope(reference, epoch);
    if (!saved) return null;
    if (!this.permitted(saved.source)) throw new SyncError('AUTHORITY_UNAVAILABLE');
    const conflict = await this.fetchConflict(saved.conflictId, saved.source.objectId, epoch);
    await this.authorizeOperation(conflict.local_operation, epoch);
    if (await syncFingerprint(conflict.local_operation) !== saved.sourceHash) throw new SyncError('CORRUPT_DRAFT');
    if (saved.contentRevisionId) await this.readReviewRevision(saved.source.objectId, saved.contentRevisionId);
    else if (saved.contentRevisionId === null) await this.authorizeNote(saved.source.objectId, epoch);
    this.current(epoch);
    return { saved, baseContentRevisionId: effectiveRecoveryParent(conflict.local_operation, saved.contentRevisionId) };
  }

  private async readEditorEnvelope(reference: CacheWrite, epoch: number): Promise<EditorEnvelope | null> {
    const bytes = await this.cache.read(reference);
    try {
      this.current(epoch);
      if (!bytes) return null;
      const saved = JSON.parse(decoder.decode(bytes)) as EditorEnvelope;
      if (saved.kind !== 'editor_recovery' || saved.schema !== 1 || !saved.source || !uuid(saved.source.operationId)
        || saved.source.objectId !== reference.recoverySourceObjectId
        || saved.source.operationId !== reference.recoveryFor || saved.conflictId !== reference.recoveryConflictId
        || (saved.contentRevisionId !== undefined && saved.contentRevisionId !== null && !uuid(saved.contentRevisionId))
        || saved.contentRevisionId !== reference.contentRevisionId
        || typeof saved.sourceHash !== 'string' || typeof saved.body !== 'string' || typeof saved.note !== 'string') throw new SyncError('CORRUPT_DRAFT');
      return saved;
    } finally { bytes?.fill(0); }
  }

  private learningAllowed(reference: LearningReference, lock: number, learningEpoch: number) {
    if (lock !== this.lockEpoch || this.closing || (this.options.identity && this.options.identity() !== this.identity)) throw new SyncError('LOCKED');
    const projection = this.projections.get(reference.objectId);
    if (!this.scopes.has('learning')) throw new SyncError('LOCKED');
    if (learningEpoch !== this.learningEpoch || reference.scope !== 'learning' || !positive(reference.generation)
      || !projection || projection.object_type !== reference.objectType || projection.revision !== reference.revision
      || (reference.objectType === 'review_document' && !uuid(reference.contentRevisionId))
      || !this.permitted(reference)) throw new SyncError('AUTHORITY_UNAVAILABLE');
  }

  async readLearning(reference: LearningReference): Promise<Uint8Array | null> {
    const frozen = structuredClone(reference);
    // A draft window closing meanwhile does not discard this read: only a lock or learning's own change does.
    const lock = this.lockEpoch, windowId = this.learningWindow;
    const learningEpoch = this.learningEpoch;
    // A refusal or withdrawal of this document's revision meanwhile (e.g. by a restore) advances its generation:
    // the plaintext read under the old grant is then discarded, not returned.
    const review = frozen.objectType === 'review_document', documentId = canonical(frozen.objectId);
    const generation = review ? this.documentGeneration(documentId) : 0;
    const current = () => {
      this.learningAllowed(frozen, lock, learningEpoch);
      if (review && this.documentGeneration(documentId) !== generation) throw new SyncError('AUTHORITY_UNAVAILABLE');
    };
    current();
    if (review) await this.authorizeLearningRevision(frozen.objectId, frozen.contentRevisionId!, lock, windowId, learningEpoch);
    current();
    const bytes = await this.cache.read(frozen);
    try { current(); return bytes; }
    catch (error) { bytes?.fill(0); throw error; }
  }

  /** The hydration port performs the existing authorized HTTP read for this exact cloud revision. */
  async cacheLearning(reference: LearningReference, hydrate: () => Promise<{ objectId: string; revision: number; contentRevisionId?: string; bytes: Uint8Array }>): Promise<void> {
    const frozen = structuredClone(reference);
    const lock = this.lockEpoch, windowId = this.learningWindow;
    const learningEpoch = this.learningEpoch;
    this.learningAllowed(frozen, lock, learningEpoch);
    if (frozen.objectType === 'review_document') await this.authorizeLearningRevision(frozen.objectId, frozen.contentRevisionId!, lock, windowId, learningEpoch);
    this.learningAllowed(frozen, lock, learningEpoch);
    const hydrated = await hydrate();
    this.learningAllowed(frozen, lock, learningEpoch);
    if (hydrated.objectId !== frozen.objectId || hydrated.revision !== frozen.revision || !(hydrated.bytes instanceof Uint8Array)
      || (frozen.objectType === 'review_document' && hydrated.contentRevisionId !== frozen.contentRevisionId)) throw new SyncError('INVALID_HYDRATION');
    const bytes = new Uint8Array(hydrated.bytes);
    try {
      await this.cache.put({ scope: 'learning', objectId: frozen.objectId, revision: frozen.revision, generation: frozen.generation,
        objectType: frozen.objectType, contentRevisionId: frozen.contentRevisionId, ancestry: frozen.ancestry, verifiedAt: Date.now() }, bytes);
      this.learningAllowed(frozen, lock, learningEpoch);
    } finally { bytes.fill(0); }
  }

  flush(): Promise<void> {
    this.enabled();
    if (this.refreshInProgress) return Promise.reject(new SyncError('SYNC_BUSY'));
    if (!this.flushing) this.flushing = (async () => {
      if (this.polling) await this.polling;
      await this.flushPending();
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  /** Polling consumes the same cursor as replay and never extends the cache's bounded key window. */
  pollChanges(): Promise<void> {
    if (this.polling) return this.polling;
    if (!this.scopes.size || !this.cursor || this.flushing || this.refreshInProgress || this.closing) return Promise.resolve();
    const expiries = this.draftExpiries;
    this.polling = this.consumeChanges(this.cursor).then(async () => {
      if (this.scopes.size && this.metadataDirty) await this.refreshChangedMetadata();
    }).catch(error => {
      // The draft window closed under this poll: the other purpose stays open and the next poll resumes from the cursor.
      if (errorCode(error) === 'LOCKED' && expiries !== this.draftExpiries && this.scopes.size) return;
      // A transport outage retains the existing deadline. Definitive failures require a fresh unlock.
      if (!['STORAGE_UNAVAILABLE', 'RESULT_UNKNOWN'].includes(errorCode(error))) this.cache.lock();
    }).finally(() => { this.polling = null; });
    return this.polling;
  }

  private async refreshChangedMetadata() {
    const epoch = this.epoch;
    const start = this.cursor;
    const bootstrap = await this.transport.bootstrap();
    this.sameEpoch(epoch);
    this.installBootstrap(bootstrap);
    await this.consumeChanges(start ?? bootstrap.watermark);
    this.sameEpoch(epoch);
  }

  private async flushPending() {
    const epoch = this.epoch;
    this.current(epoch);
    const start = this.cursor;
    // A fresh authority snapshot precedes each replay. It never replaces the local queue.
    const latest = await this.transport.bootstrap();
    this.current(epoch);
    this.installBootstrap(latest);
    try { await this.consumeChanges(start ?? latest.watermark); }
    catch (error) {
      // An expired feed cannot establish that an already visible body remains authorized.
      // Rebuild the snapshot only through the explicit unlock flow, with views locked first.
      if (errorCode(error) === 'CURSOR_EXPIRED') this.cache.lock();
      throw error;
    }
    this.current(epoch);
    if (this.metadataDirty) await this.refreshChangedMetadata();
    this.current(epoch);
    const known = [...this.rows.values()].map(value => structuredClone(value.reference));
    const references = (await this.cache.pendingDraftReferences()).filter(value => value.objectType !== 'sync_editor_recovery');
    this.current(epoch);
    const persisted = new Set(references.map(keyOf));
    for (const reference of known) {
      if (!persisted.has(keyOf(reference))) await this.reconcileMissing(reference, epoch);
    }
    for (const reference of references) {
      this.current(epoch);
      if (!this.permitted(reference)) { this.row(reference, 'restricted', 'AUTHORITY_UNAVAILABLE'); continue; }
      try {
        const envelope = await this.load(reference);
        this.current(epoch);
        this.row(reference, 'syncing');
        await this.send(reference, envelope, epoch);
      } catch (error) {
        this.current(epoch);
        if (errorCode(error) === 'DRAFT_UNAVAILABLE') { await this.reconcileMissing(reference, epoch); continue; }
        this.row(reference, ['GONE', 'AUTHORITY_UNAVAILABLE'].includes(errorCode(error)) ? 'restricted' : 'failed', errorCode(error));
      }
    }
  }

  private receiptBinding(envelope: Envelope): ReceiptBinding {
    return { operation: envelope.kind === 'write' ? 'syncOperation' : 'resolveConflict',
      operationId: envelope.operation.op_id, requestHash: envelope.requestHash, objectId: envelope.operation.object_id,
      baseContentRevisionId: effectiveRecoveryParent(envelope.operation),
      allowsNewObject: envelope.kind === 'resolve' && envelope.resolution.resolution === 'copy_to_new_note' };
  }

  private validateReceipt(receipt: SyncReceipt, binding: ReceiptBinding) {
    if (receipt.op_id !== binding.operationId || receipt.operation !== binding.operation || receipt.request_sha256 !== binding.requestHash
      || !['applied', 'conflict', 'deleted', 'rejected', 'pending'].includes(receipt.status)
      || (receipt.status === 'applied' && (!positive(receipt.revision) || !uuid(receipt.object_id)
        || (!binding.allowsNewObject && receipt.object_id !== binding.objectId)))) throw new SyncError('INVALID_RECEIPT');
  }

  private removeRow(reference: CacheWrite) {
    this.rows.delete(keyOf(reference));
    this.bindings.delete(keyOf(reference));
  }

  private recordResolutionOutcome(reference: CacheWrite, status: 'applied' | 'rejected') {
    const observed = this.resolutionOutcomes.get(operationKey(reference));
    if (observed) observed.status = status;
  }

  /** Another tab can ACK the shared record. Missing local bytes alone never establish cloud persistence. */
  private async reconcileMissing(reference: CacheWrite, epoch: number) {
    const binding = this.bindings.get(keyOf(reference));
    if (!binding) { this.row(reference, 'failed', 'DRAFT_UNAVAILABLE'); return; }
    try {
      const receipt = await this.transport.receipt(binding.operationId, binding.operation);
      this.current(epoch);
      this.validateReceipt(receipt, binding);
      if (receipt.status === 'applied') {
        this.applied(reference.objectId);
        if (binding.operation === 'resolveConflict') this.recordResolutionOutcome(reference, 'applied');
        this.removeRow(reference); this.changed();
      }
      else if (receipt.status === 'conflict' && binding.operation === 'syncOperation' && uuid(receipt.conflict_id)) {
        const conflict = await this.transport.conflict(receipt.conflict_id);
        this.current(epoch);
        const originalHash = await syncFingerprint(conflict.local_operation);
        this.current(epoch);
        if (conflict.id === receipt.conflict_id && conflict.object_id === binding.objectId && conflict.resolved === true
          && originalHash === binding.requestHash) { this.applied(reference.objectId); this.removeRow(reference); this.changed(); }
        else this.row(reference, 'failed', 'DRAFT_UNAVAILABLE');
      }
      else this.row(reference, receipt.status === 'deleted' ? 'restricted' : 'failed', 'DRAFT_UNAVAILABLE');
    } catch (error) {
      this.current(epoch);
      this.row(reference, 'failed', errorCode(error) === 'NOT_FOUND' ? 'DRAFT_UNAVAILABLE' : errorCode(error));
    }
  }

  private async pushWrite(envelope: WriteEnvelope): Promise<SyncReceipt> {
    const result = await this.transport.push(envelope.operation, envelope.batchId);
    if (!result || !Array.isArray(result.receipts) || result.receipts.length !== 1) throw new SyncError('INVALID_RECEIPT');
    // Only consumed changes can advance the local watermark.
    return result.receipts[0];
  }

  private async send(reference: CacheWrite, envelope: Envelope, epoch: number) {
    const operation = envelope.kind === 'write' ? 'syncOperation' : 'resolveConflict';
    let receipt: SyncReceipt;
    try { receipt = await this.transport.receipt(envelope.operation.op_id, operation); }
    catch (error) {
      this.current(epoch);
      if (errorCode(error) !== 'NOT_FOUND') throw error;
      if (envelope.kind === 'resolve') {
        const saved = await this.savedResolution(envelope.original, epoch);
        if (!saved || operationKey(saved.reference) !== operationKey(reference)) throw new SyncError('RESULT_UNKNOWN');
        try { receipt = await this.transport.resolve(envelope.conflictId, envelope.resolution, envelope.operation.op_id); }
        catch (rejection) {
          this.current(epoch);
          if (object(rejection) && ((rejection.status === 422 && rejection.code === 'VALIDATION_FAILED')
            || (envelope.resolution.resolution === 'edited_merge' && rejection.status === 409 && rejection.code === 'CAPACITY_EXCEEDED')
            || (envelope.resolution.resolution === 'copy_to_new_note' && rejection.status === 410 && rejection.code === 'GONE'))) {
            this.recordResolutionOutcome(reference, 'rejected');
          }
          throw rejection;
        }
      } else receipt = await this.pushWrite(envelope);
    }
    this.current(epoch);
    this.validateReceipt(receipt, this.receiptBinding(envelope));
    if (receipt.status === 'applied') {
      this.applied(reference.objectId);
      if (envelope.kind === 'resolve') {
        this.recordResolutionOutcome(reference, 'applied');
        for (const recovery of envelope.recoveryReferences ?? []) {
          await this.cache.acknowledgeDraft(recovery, recovery.operationId!);
          this.current(epoch);
        }
        for (const superseded of envelope.supersedes ?? []) {
          await this.cache.acknowledgeDraft(superseded, superseded.operationId!);
          this.current(epoch);
          this.removeRow(superseded);
        }
        await this.cache.acknowledgeDraft(envelope.original, envelope.original.operationId!);
        this.current(epoch);
        this.removeRow(envelope.original);
      }
      await this.cache.acknowledgeDraft(reference, envelope.operation.op_id);
      this.current(epoch);
      this.removeRow(reference);
      this.changed();
    } else if (receipt.status === 'conflict' && uuid(receipt.conflict_id)) this.row(reference, 'conflict', null, receipt.conflict_id);
    else this.row(reference, receipt.status === 'deleted' ? 'restricted' : 'failed', receipt.status.toUpperCase());
  }

  async inspectConflict(reference: CacheWrite): Promise<SyncConflict> {
    const epoch = this.epoch;
    this.current(epoch);
    const frozen = structuredClone(reference);
    const row = this.rows.get(keyOf(frozen));
    if (!row?.conflictId) throw new SyncError('CONFLICT_UNAVAILABLE');
    const envelope = await this.load(frozen);
    const original = envelope.kind === 'write' && envelope.operation.object_type === 'personal_revision' ? envelope : undefined;
    const conflict = await this.fetchConflict(row.conflictId, frozen.objectId, epoch, original);
    this.current(epoch);
    if (conflict.id !== row.conflictId || conflict.object_id !== frozen.objectId || conflict.resolved
      || conflict.base_revision !== envelope.operation.base_revision
      || await syncFingerprint(conflict.local_operation) !== await syncFingerprint(envelope.operation)) throw new SyncError('INCOMPATIBLE_CLIENT');
    this.current(epoch);
    return structuredClone(conflict);
  }

  /** Explicitly request a new comparison after another device changed the cloud version again. */
  async recheckConflict(reference: CacheWrite, generation: number): Promise<CacheWrite> {
    const epoch = this.epoch;
    this.current(epoch);
    const previous = structuredClone(reference);
    if (this.rows.get(keyOf(previous))?.state !== 'conflict') throw new SyncError('CONFLICT_UNAVAILABLE');
    // First recover every related unknown response using its original key.
    await this.flush();
    this.current(epoch);
    await this.inspectConflict(previous);
    this.current(epoch);
    const envelope = await this.load(previous);
    this.current(epoch);
    if (envelope.kind !== 'write' || !positive(generation) || generation <= previous.generation) throw new SyncError('INVALID_RESOLUTION');
    const operation = structuredClone(envelope.operation);
    const supersedes = [...(envelope.supersedes ?? []), previous];
    const references = await this.cache.pendingDraftReferences();
    this.current(epoch);
    let latestMergeGeneration = 0;
    for (const candidate of references) {
      if (candidate.objectId !== previous.objectId || keyOf(candidate) === keyOf(previous)) continue;
      const pending = await this.load(candidate);
      this.current(epoch);
      if (pending.kind !== 'resolve' || keyOf(pending.original) !== keyOf(previous)) continue;
      if (this.rows.get(keyOf(candidate))?.error !== 'REVISION_CONFLICT') throw new SyncError('RESULT_UNKNOWN');
      supersedes.push(candidate);
      if (pending.resolution.resolution === 'edited_merge' && pending.resolution.merged_operation && candidate.generation > latestMergeGeneration) {
        operation.payload = structuredClone(pending.resolution.merged_operation.payload);
        operation.payload.base_revision = operation.base_revision;
        latestMergeGeneration = candidate.generation;
      }
    }
    operation.op_id = this.newId();
    const next: CacheWrite = { ...previous, generation, operationId: operation.op_id };
    const replacement: WriteEnvelope = { ...envelope, operation, batchId: operation.op_id,
      requestHash: await syncFingerprint(operation), supersedes };
    this.current(epoch);
    await this.persist(next, replacement);
    this.current(epoch);
    this.row(next, 'local_only');
    await this.flush();
    return structuredClone(next);
  }

  private async savedResolution(original: CacheWrite, epoch: number): Promise<SavedResolution | null> {
    const references = await this.cache.pendingDraftReferences();
    this.current(epoch);
    let saved: SavedResolution | null = null;
    for (const reference of references) {
      if (reference.objectId !== original.objectId || reference.generation <= original.generation
        || reference.objectType === 'sync_editor_recovery' || (reference.resolutionOf && !resolvesDraft(reference, original))) continue;
      let envelope: Envelope;
      try { envelope = await this.readStoredEnvelope(reference, epoch); }
      catch (error) {
        this.current(epoch);
        if (!reference.resolutionOf && errorCode(error) === 'UNSUPPORTED_DRAFT') continue;
        throw error;
      }
      if (envelope.kind !== 'resolve' || operationKey(envelope.original) !== operationKey(original)) continue;
      await this.authorizeStoredEnvelope(reference, envelope, epoch);
      if (saved) throw new SyncError('RESULT_UNKNOWN');
      saved = { reference, envelope };
    }
    return saved;
  }

  private async retrySavedResolution(saved: SavedResolution, body: SyncResolution, epoch: number): Promise<boolean> {
    const fingerprint = await syncFingerprint({ conflict_id: saved.envelope.conflictId, body });
    this.current(epoch);
    if (saved.envelope.requestHash !== fingerprint) return false;
    await this.flush();
    return true;
  }

  private async recoverResolutionOutcome(saved: SavedResolution, epoch: number): Promise<ResolutionOutcome['status']> {
    const key = operationKey(saved.reference);
    const result: ResolutionOutcome = this.resolutionOutcomes.get(key) ?? { status: 'unknown' };
    this.resolutionOutcomes.set(key, result);
    try {
      await this.flush();
      this.current(epoch);
      return result.status;
    } finally {
      if (this.resolutionOutcomes.get(key) === result) this.resolutionOutcomes.delete(key);
    }
  }

  private async matchesMergedInput(body: string, note: string, merged: SyncOperation): Promise<boolean> {
    if (merged.object_type === 'personal_revision') {
      return body === merged.payload.body_markdown && note === merged.payload.personal_note;
    }
    if (note !== '') return false;
    try {
      const payload: unknown = JSON.parse(body);
      return object(payload) && await syncFingerprint({ ...payload, base_revision: merged.payload.base_revision })
        === await syncFingerprint(merged.payload);
    }
    catch { return false; }
  }

  private async preserveRejectedMerge(original: CacheWrite, saved: SavedResolution, epoch: number): Promise<CacheWrite | undefined> {
    const merged = saved.envelope.resolution.merged_operation;
    if (!merged) return;
    const body = merged.object_type === 'personal_revision' ? merged.payload.body_markdown : JSON.stringify(merged.payload, null, 2);
    const note = merged.object_type === 'personal_revision' ? merged.payload.personal_note : '';
    const editorId = saved.envelope.operation.op_id;
    const mergedRevision = effectiveRecoveryParent(merged);
    const originalRevision = effectiveRecoveryParent(saved.envelope.operation);
    const contentRevisionId = mergedRevision !== originalRevision ? mergedRevision : undefined;
    if (contentRevisionId) await this.readReviewRevision(original.objectId, contentRevisionId);
    this.current(epoch);
    const recovered = await this.collectConflictDrafts(original, false);
    this.current(epoch);
    for (const draft of recovered) {
      if (draft.baseContentRevisionId === mergedRevision && await this.matchesMergedInput(draft.body, draft.note, merged)) {
        this.current(epoch);
        return draft.reference;
      }
    }
    this.current(epoch);
    // Retrying an interrupted correction updates the same recovery stream for the rejected key.
    const reference = await this.startConflictDraft(original, body, note, editorId,
      (this.editorGenerations.get(editorId) ?? 0) + 1, contentRevisionId);
    this.current(epoch);
    return reference;
  }

  /** Each explicit resolution is itself persisted before sending, so an unknown response is recoverable. */
  async resolve(reference: CacheWrite, resolution: SyncResolution, generation: number, recoveryReferences: CacheWrite[] = []): Promise<void> {
    const epoch = this.epoch;
    this.current(epoch);
    const original = structuredClone(reference);
    const body = structuredClone(resolution);
    if (!original.operationId || original.resolutionOf || !positive(generation) || generation <= original.generation
      || !['edited_merge', 'copy_to_new_note', 'use_server'].includes(body.resolution)) throw new SyncError('INVALID_RESOLUTION');
    const saved = await this.savedResolution(original, epoch);
    let pendingGeneration = generation;
    if (saved) {
      if (await this.retrySavedResolution(saved, body, epoch)) return;
      // An applied receipt settles the existing decision. A new choice requires a definitive rejection and a fresh conflict read.
      const outcome = await this.recoverResolutionOutcome(saved, epoch);
      if (outcome === 'applied') return;
      if (outcome !== 'rejected') throw new SyncError('RESULT_UNKNOWN');
      pendingGeneration = Math.max(generation, saved.reference.generation + 1);
      if (!positive(pendingGeneration)) throw new SyncError('INVALID_RESOLUTION');
    }
    // Other resolutions do not submit the manually edited recovery body, so its ciphertext stays.
    const requestedRecoveries = body.resolution === 'edited_merge' ? structuredClone(recoveryReferences) : [];
    const recoveries: CacheWrite[] = [];
    const originalEnvelope = await this.load(original);
    this.current(epoch);
    const conflict = await this.inspectConflict(original);
    this.current(epoch);
    if (body.base_revision !== conflict.server_revision) throw new SyncError('INVALID_RESOLUTION');
    if (body.resolution === 'edited_merge') {
      validateOperation(body.merged_operation);
      if (body.merged_operation.object_type !== conflict.local_operation.object_type || body.merged_operation.object_id !== conflict.object_id
        || body.merged_operation.base_revision !== body.base_revision || body.merged_operation.op_id === conflict.local_operation.op_id) throw new SyncError('INVALID_RESOLUTION');
    }
    if (body.resolution === 'copy_to_new_note' && (!uuid(body.destination_class_session_id)
      || this.projections.get(body.destination_class_session_id)?.object_type !== 'class_session')) throw new SyncError('INVALID_RESOLUTION');
    const sourceReferences = new Map([original, ...(originalEnvelope.supersedes ?? [])].map(value => [value.operationId, value]));
    const sourceOperations = new Set(sourceReferences.keys());
    if (requestedRecoveries.some(value => value.objectType !== 'sync_editor_recovery' || !sourceOperations.has(value.recoveryFor)
      || !uuid(value.operationId) || !positive(value.generation))) throw new SyncError('INVALID_RESOLUTION');
    for (const recovery of requestedRecoveries) {
      const saved = await this.readEditorEnvelope(recovery, epoch);
      if (!saved) continue;
      const expectedSource = sourceReferences.get(saved.source.operationId);
      if (!expectedSource || keyOf(expectedSource) !== keyOf(saved.source)) throw new SyncError('INVALID_RESOLUTION');
      const frozenConflict = await this.fetchConflict(saved.conflictId, saved.source.objectId, epoch);
      await this.authorizeOperation(frozenConflict.local_operation, epoch);
      if (await syncFingerprint(frozenConflict.local_operation) !== saved.sourceHash) throw new SyncError('CORRUPT_DRAFT');
      if (saved.contentRevisionId) await this.readReviewRevision(saved.source.objectId, saved.contentRevisionId);
      else if (saved.contentRevisionId === null) await this.authorizeNote(saved.source.objectId, epoch);
      const merged = body.merged_operation!;
      const sourceParent = effectiveRecoveryParent(frozenConflict.local_operation, saved.contentRevisionId);
      const included = sourceParent === effectiveRecoveryParent(merged)
        && await this.matchesMergedInput(saved.body, saved.note, merged);
      this.current(epoch);
      if (included) recoveries.push(recovery);
    }
    const opId = this.newId();
    const operation = structuredClone(conflict.local_operation);
    operation.op_id = opId;
    operation.base_revision = body.base_revision;
    operation.payload.base_revision = body.base_revision;
    const pending: CacheWrite = { ...original, revision: body.base_revision, generation: pendingGeneration, operationId: opId,
      resolutionOf: { operationId: original.operationId, revision: original.revision, generation: original.generation } };
    const envelope: ResolutionEnvelope = { schema: 1, kind: 'resolve', operation, conflictId: conflict.id, resolution: body, original,
      requestHash: await syncFingerprint({ conflict_id: conflict.id, body }), supersedes: originalEnvelope.supersedes, recoveryReferences: recoveries };
    this.current(epoch);
    const replacement = saved ? { rejected: saved.reference, retainedRecovery: await this.preserveRejectedMerge(original, saved, epoch) } : undefined;
    try { await this.persist(pending, envelope, replacement); }
    catch (error) {
      // Two tabs can both look up the original before either writes. Reuse only an identical durable request.
      if (errorCode(error) === 'REVISION_CONFLICT') {
        const concurrent = await this.savedResolution(original, epoch);
        if (concurrent && await this.retrySavedResolution(concurrent, body, epoch)) return;
        if (concurrent) throw new SyncError('RESULT_UNKNOWN');
      }
      throw error;
    }
    this.current(epoch);
    if (saved) this.removeRow(saved.reference);
    this.row(pending, 'local_only');
    await this.flush();
  }

  close() {
    this.closing = true;
    if (typeof window !== 'undefined') window.removeEventListener('online', this.onOnline);
    if (this.timer) clearInterval(this.timer);
    this.cache.removeEventListener('locked', this.onLocked);
    this.cache.removeEventListener('expired', this.onExpired);
    this.cache.removeEventListener('expiring', this.onExpiring);
    this.onLocked(); this.cache.close();
  }
}
