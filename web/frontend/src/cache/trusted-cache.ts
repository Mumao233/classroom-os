import canonicalize from 'canonicalize';
import type { components } from '../generated/openapi';
import { cacheTransaction, DATABASE_NAME, deleteCacheRecord, putCacheRecord } from './indexed-db';
import { packRecording, unpackRecording } from './recording-codec';
import { commitRecording, epochRows, recordingAddress, stateId } from './recording-pool';
import { decodeSyncDraftEnvelope, syncDraftMatchesReference } from './sync-draft-envelope';
import { CacheError, LEARNING_LIMITS, namespaceOf, recordId } from './types';
import type {
  AudioDescriptor, AudioReceipt, CacheAncestry, CacheGrant, CacheHeader, CacheIdentity,
  CacheMetadata, CacheOptions, CacheReference, CacheScope, CacheWrite, CipherRecord, DeletionNotice,
  NamespaceState, RejectedResolutionReplacement, Tombstone,
} from './types';

const encoder = new TextEncoder();
const scopes: CacheScope[] = ['learning', 'drafts', 'recording_recovery'];
/** D2 applies the same cap to reading a recording, independently of the live encrypt-only lease. */
const WINDOW_CAP_MS: Record<CacheScope, number> = { drafts: 30 * 60_000, learning: 30 * 60_000, recording_recovery: 30 * 60_000 };
/**
 * When an unlocked window closes, on the monotonic clock and on this browser's wall clock. `serverExpiresAt` is the
 * server's deadline already read on this browser's clock (AuthenticatedCache converts it with the answer's Date header),
 * carried over as a duration from the request start. A shorter server/session/key-destruction deadline wins.
 */
export function windowDeadlines(scope: CacheScope, started: number, startedWall: number, serverExpiresAt: number) {
  const cap = WINDOW_CAP_MS[scope];
  const span = Math.min(serverExpiresAt - startedWall, cap);
  return { deadline: started + span, wallDeadline: Math.min(serverExpiresAt, startedWall + cap) };
}
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const equalBytes = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((value, index) => value === right[index]);
const aad = (header: CacheHeader) => encoder.encode(canonicalize(header) ?? '');
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const slot = (scope: CacheScope, classroom: string | null) => JSON.stringify([scope, scope === 'recording_recovery' ? classroom : null]);
const recordingId = (descriptor: AudioDescriptor) => JSON.stringify([descriptor.class_session_id, descriptor.capture_epoch_id, descriptor.seq]);
const writerSlot = (classroom: string | null) => JSON.stringify(['recording_recovery', classroom, 'encrypt']);
type Writer = {
  fence?: number;
  /** While reading is locked an ACK can still name the exact immutable chunk this writer encrypted. */
  chunks: Map<string, { descriptor: string; nonce: Uint8Array }>;
};
type MemoryKey = {
  key: CryptoKey | null; slot: string; id: string; version: number; deadline: number; wallDeadline: number;
  generation: number; recoveryGeneration: number; epochId?: string; destroyAt?: string | null; writer?: Writer;
  allowsLegacyDraft?: (header: CacheWrite) => boolean;
};
/** Each purpose warns this long before its own window closes (half the window when shorter). */
export const EXPIRY_WARNING_MS = 5 * 60 * 1000;
export type CacheExpiryDetail = { scope: CacheScope; classSessionId: string | null; expiresAt: number };
type Authorized = { localGeneration: number; namespace: string; identity: CacheIdentity; key: MemoryKey };
type KnownDeletion = { deletionId: string; kind: string; objectId: string; retainDrafts: boolean };
type OrdinaryDeletion = KnownDeletion & { token: string };
type OrdinaryDeletionDecision = { id: string; binding: string; allowed: boolean };

function ordinaryDeletion(value: unknown): value is OrdinaryDeletion {
  return object(value) && typeof value.token === 'string' && !!value.token
    && typeof value.deletionId === 'string' && !!value.deletionId && typeof value.kind === 'string' && !!value.kind
    && typeof value.objectId === 'string' && !!value.objectId && typeof value.retainDrafts === 'boolean';
}

function isLegacySyncDraft(header: CacheWrite, plaintext: Uint8Array): boolean {
  const envelope = decodeSyncDraftEnvelope(plaintext);
  return !!envelope && syncDraftMatchesReference(envelope, header);
}

/** Production adapter. Only ciphertext and minimal routing metadata enter IndexedDB. */
export class TrustedCache extends EventTarget {
  private identity: CacheIdentity | null = null;
  private localGeneration = 0;
  private keys = new Map<string, MemoryKey>();
  private unlockAttempts = new Map<string, number>();
  private transactions = new Map<IDBTransaction, string>();
  private channel: BroadcastChannel | null = null;
  private timers = new Map<string, Array<ReturnType<typeof setTimeout>>>();
  private barrier: Promise<void> = Promise.resolve();
  private deletionLocks = new Set<string>();
  private activeServerDeletions = new Set<string>();
  private recoveryPending = new Map<string, { record: CipherRecord; recoveryGeneration: number }>();
  private readonly databaseName: string;
  private readonly hide = () => this.lock();

  /** Only the private Sync adapter performs the additional exact-source checks. */
  protected get allowsSyncRecords(): boolean { return false; }
  /** A historical key is imported for reading only, so nothing new can ever be written under it. */
  protected get keyUsages(): KeyUsage[] { return ['encrypt', 'decrypt']; }

  constructor(private readonly options: CacheOptions = {}) {
    super();
    this.databaseName = options.databaseName ?? DATABASE_NAME;
    if (options.enabled) {
      this.channel = new BroadcastChannel(`${this.databaseName}:invalidation`);
      this.channel.onmessage = ({ data }) => {
        const identity = this.identity;
        if (!identity) return;
        if (data === 'lock') { this.lock(); return; }
        if (!object(data) || data.namespace !== namespaceOf(identity)) return;
        if (ordinaryDeletion(data.ordinaryDecision)) {
          void this.queueOrdinaryDeletion(identity, data.ordinaryDecision)
            .catch(() => this.dispatchEvent(new Event('storage-failed')));
          return;
        }
        if (!Array.isArray(data.deletionIds)) { this.lock(); return; }
        const ids = data.deletionIds.filter((value): value is string =>
          typeof value === 'string' && value.length > 0 && !this.deletionLocks.has(value));
        if (data.pending === false) {
          // An ordinary notice locks the view but never claims a server deletion ID.
          if (ids.length) this.lock();
          return;
        }
        if (ids.length && data.pending === true) {
          void this.fenceDeletions(namespaceOf(identity), ids).catch(() => this.dispatchEvent(new Event('storage-failed')));
        }
        this.rememberDeletionLocks(ids);
      };
      window.addEventListener('pagehide', this.hide);
    }
  }

  bind(identity: CacheIdentity | null) {
    if (JSON.stringify(identity) === JSON.stringify(this.identity)) return;
    this.lock();
    this.deletionLocks.clear();
    this.activeServerDeletions.clear();
    this.identity = identity ? { ...identity } : null;
  }

  private enabled(scope?: CacheScope) {
    if (!this.options.enabled || (scope === 'recording_recovery' && !this.options.recordingEnabled)) throw new CacheError('DISABLED');
  }

  lock() {
    this.localGeneration++;
    this.keys.clear();
    for (const slotTimers of this.timers.values()) slotTimers.forEach(clearTimeout);
    this.timers.clear();
    for (const tx of this.transactions.keys()) {
      try { tx.abort(); } catch { /* The transaction may already have completed. */ }
    }
    this.dispatchEvent(new Event('locked'));
  }

  private notifyLock(identity: CacheIdentity | null, deletionIds?: readonly string[], pending?: boolean) {
    if (identity) this.channel?.postMessage({ namespace: namespaceOf(identity), deletionIds, pending });
  }

  private rememberDeletionLocks(ids: readonly string[]): boolean {
    const changed = ids.some(id => !this.deletionLocks.has(id));
    for (const id of ids) this.deletionLocks.add(id);
    if (changed) this.lock();
    return changed;
  }

  /** Lock matching views before detail I/O and persist the fence independently of the view. */
  lockForDeletion(ids: readonly string[]): Promise<void> {
    const identity = this.identity;
    this.enabled();
    this.requireSyncAuthority();
    if (!identity) throw new CacheError('LOCKED');
    const pending = [...new Set(ids)];
    const fencing = this.fenceDeletions(namespaceOf(identity), pending);
    if (this.rememberDeletionLocks(pending)) this.notifyLock(identity, pending, true);
    return fencing;
  }

  private fenceDeletions(namespace: string, ids: readonly string[]): Promise<void> {
    for (const id of ids) this.activeServerDeletions.add(id);
    this.barrier = this.barrier.then(() => cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done) => {
      const states = tx.objectStore('namespaces');
      const loadState = states.get(namespace);
      loadState.onsuccess = () => {
        const state = loadState.result as NamespaceState | undefined;
        const pending = new Set(state?.pendingDeletionIds);
        const known = tx.objectStore('tombstones').getAll();
        known.onsuccess = () => {
          const complete = new Set((known.result as Tombstone[]).filter(value => value.namespace === namespace)
            .flatMap(value => value.deletionIds ?? []));
          const size = pending.size;
          for (const id of ids) if (!complete.has(id)) pending.add(id);
          if (pending.size !== size) states.put({ ...state, id: namespace,
            generation: (state?.generation ?? 0) + 1, pendingDeletionIds: [...pending] });
          done();
        };
      };
    }));
    return this.barrier;
  }

  async pendingDeletionIds(): Promise<readonly string[]> {
    this.enabled();
    this.requireSyncAuthority();
    await this.awaitBarrier();
    const identity = this.identity;
    if (!identity) throw new CacheError('LOCKED');
    const state = await this.namespaceState(namespaceOf(identity));
    if (this.identity !== identity) throw new CacheError('STALE_OPERATION');
    return state?.pendingDeletionIds ?? [];
  }

  /** Called immediately on logout, account change, or known revocation, including failed logout. */
  invalidate(): Promise<void> {
    const identity = this.identity;
    this.lock();
    this.deletionLocks.clear();
    this.activeServerDeletions.clear();
    this.identity = null;
    this.notifyLock(identity);
    if (!identity || !this.options.enabled) return this.barrier;
    const namespace = namespaceOf(identity);
    this.barrier = this.barrier.then(() => cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done) => {
      const store = tx.objectStore('namespaces');
      const request = store.get(namespace);
      request.onsuccess = () => {
        const state = request.result as NamespaceState | undefined;
        store.put({ ...state, id: namespace, generation: (state?.generation ?? 0) + 1 });
        done();
      };
    }));
    // Retain a failed barrier. Reopening this instance must not silently bypass failed invalidation.
    void this.barrier.catch(() => this.dispatchEvent(new Event('storage-failed')));
    return this.barrier;
  }

  close() { this.lock(); this.channel?.close(); this.channel = null; window.removeEventListener('pagehide', this.hide); }

  private trackFor(auth: Authorized) {
    return (tx: IDBTransaction) => {
      this.transactions.set(tx, auth.key.slot);
      return () => this.transactions.delete(tx);
    };
  }

  private async namespaceState(namespace: string): Promise<NamespaceState | undefined> {
    return cacheTransaction<NamespaceState | undefined>(this.databaseName, 'readonly', (tx, done) => {
      const request = tx.objectStore('namespaces').get(namespace);
      request.onsuccess = () => done(request.result as NamespaceState | undefined);
    });
  }

  private async awaitBarrier(): Promise<void> {
    let current: Promise<void>;
    do {
      current = this.barrier;
      await current;
    } while (current !== this.barrier);
  }

  /** The issuer performs authenticated, purpose-bound online reauthorization. Its result is never persisted. */
  async unlock(scope: CacheScope, classroom: string | null, issue: () => Promise<CacheGrant>, epochId?: string) {
    this.enabled(scope);
    if (!this.identity || !scopes.includes(scope) || (scope === 'recording_recovery') !== (classroom !== null)) throw new CacheError('INVALID_INPUT');
    await this.awaitBarrier();
    if (!this.identity) throw new CacheError('LOCKED');
    const identity = { ...this.identity };
    const generation = this.localGeneration;
    const namespace = namespaceOf(identity);
    const keySlot = slot(scope, classroom);
    const attempt = (this.unlockAttempts.get(keySlot) ?? 0) + 1;
    this.unlockAttempts.set(keySlot, attempt);
    const state = await this.namespaceState(namespace);
    if (state?.pendingDeletionIds?.length) throw new CacheError('LOCKED');
    const persistedGeneration = state?.generation ?? 0;
    const recoveryGeneration = state?.recoveryGeneration ?? 0;
    const startedWall = Date.now();
    const started = performance.now();
    const grant = await issue();
    let material: Uint8Array<ArrayBuffer>;
    try { material = Uint8Array.from(atob(grant.key_material_b64), value => value.charCodeAt(0)); }
    catch { throw new CacheError('INVALID_GRANT'); }
    finally { grant.key_material_b64 = ''; }
    let key: CryptoKey;
    let encryptOnly: CryptoKey | undefined;
    try {
      if (material.length !== 32 || grant.scope !== scope || !positive(grant.key_epoch)
        || !grant.key_id || !grant.cache_policy_revision || !Number.isFinite(Date.parse(grant.expires_at))) throw new CacheError('INVALID_GRANT');
      if (grant.capture_epoch_id !== epochId || (!epochId && grant.recording_destroy_at !== undefined)
        || (epochId !== undefined && (scope !== 'recording_recovery' || !epochId
        || (grant.recording_destroy_at !== null && !Number.isFinite(Date.parse(grant.recording_destroy_at ?? '')))))) throw new CacheError('INVALID_GRANT');
      key = await crypto.subtle.importKey('raw', material, 'AES-GCM', false, epochId ? ['decrypt'] : this.keyUsages);
      if (epochId && grant.recording_destroy_at === null && this.keyUsages.includes('encrypt')) {
        encryptOnly = await crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt']);
      }
    } finally { material.fill(0); }
    const destroyAt = grant.recording_destroy_at ? this.localDeadline(grant.recording_destroy_at) : Infinity;
    const { deadline, wallDeadline } = windowDeadlines(scope, started, startedWall, Math.min(Date.parse(grant.expires_at), destroyAt));
    if (generation !== this.localGeneration || JSON.stringify(this.identity) !== JSON.stringify(identity)) throw new CacheError('STALE_OPERATION');
    if (performance.now() >= deadline || Date.now() >= wallDeadline) throw new CacheError('LOCKED');
    const latestState = await this.namespaceState(namespace);
    if (latestState?.pendingDeletionIds?.length) throw new CacheError('LOCKED');
    if ((latestState?.generation ?? 0) !== persistedGeneration) throw new CacheError('STALE_OPERATION');
    if (generation !== this.localGeneration || this.unlockAttempts.get(keySlot) !== attempt) throw new CacheError('STALE_OPERATION');
    if (performance.now() >= deadline || Date.now() >= wallDeadline) throw new CacheError('LOCKED');
    const reader: MemoryKey = { key, slot: keySlot, id: grant.key_id, version: grant.key_epoch, deadline, wallDeadline,
      generation: persistedGeneration, recoveryGeneration, epochId, destroyAt: grant.recording_destroy_at };
    this.keys.set(keySlot, reader);
    if (scope === 'recording_recovery') {
      const writeSlot = writerSlot(classroom);
      this.expire(writeSlot);
      if (encryptOnly) {
        const pending = { ...reader, key: encryptOnly, slot: writeSlot, writer: { chunks: new Map() } };
        this.keys.set(writeSlot, pending);
        // A key waiting for its first lease cannot yet be used, and dies with the unlock window at the latest.
        this.scheduleWriterExpiry(pending);
      }
    }
    this.activeServerDeletions.clear();
    this.scheduleExpiry(keySlot);
    this.dispatchEvent(new Event('unlocked'));
  }

  /** Each purpose keeps its own window: a warning before it closes, then only that key is dropped. */
  private scheduleExpiry(keySlot: string) {
    this.timers.get(keySlot)?.forEach(clearTimeout);
    const key = this.keys.get(keySlot);
    if (!key) { this.timers.delete(keySlot); return; }
    const remaining = key.deadline - performance.now();
    const delay = (ms: number) => Math.max(0, Math.min(ms, 2_147_483_647));
    const warnAt = remaining - Math.min(EXPIRY_WARNING_MS, remaining / 2);
    this.timers.set(keySlot, [
      setTimeout(() => { if (this.keys.get(keySlot) === key) this.dispatchEvent(new CustomEvent<CacheExpiryDetail>('expiring', { detail: this.expiryDetail(keySlot, key) })); }, delay(warnAt)),
      setTimeout(() => this.expire(keySlot, key), delay(remaining)),
    ]);
  }

  private scheduleWriterExpiry(key: MemoryKey) {
    this.timers.get(key.slot)?.forEach(clearTimeout);
    const remaining = Math.min(key.deadline - performance.now(), key.wallDeadline - Date.now());
    this.timers.set(key.slot, [setTimeout(() => this.expire(key.slot, key), Math.max(0, Math.ceil(remaining)))]);
  }

  protected localDeadline(expiresAt: string): number { return Date.parse(expiresAt); }

  /** Only server leases for this active epoch and its original fence can extend the encrypt-only capability. */
  renewRecordingLease(lease: components['schemas']['CaptureLease']) {
    const key = this.authorized('recording_recovery', lease.class_session_id, true).key;
    if (!key.key || !key.writer || lease.capture_epoch_id !== key.epochId || !positive(lease.fence_token)
      || (key.writer.fence !== undefined && key.writer.fence !== lease.fence_token)
      || !positive(lease.renew_after_seconds)) throw new CacheError('INVALID_GRANT');
    const now = Date.now();
    const wallDeadline = Math.min(this.localDeadline(lease.expires_at), now + lease.renew_after_seconds * 2000);
    if (!Number.isFinite(wallDeadline) || wallDeadline <= now) {
      this.expire(key.slot, key);
      throw new CacheError('LOCKED');
    }
    key.writer.fence = lease.fence_token;
    key.deadline = performance.now() + wallDeadline - now;
    key.wallDeadline = wallDeadline;
    this.scheduleWriterExpiry(key);
  }

  recordingWritable(classroom: string, epochId: string): boolean {
    try {
      const key = this.authorized('recording_recovery', classroom, true).key;
      return key.epochId === epochId && !!key.writer?.fence;
    } catch { return false; }
  }

  recordingReadable(classroom: string, epochId: string): boolean {
    try { return this.authorized('recording_recovery', classroom).key.epochId === epochId; }
    catch { return false; }
  }

  recordingUploadAllowed(descriptor: AudioDescriptor): boolean {
    try {
      const key = this.authorized('recording_recovery', descriptor.class_session_id, true).key;
      const live = key.writer?.chunks.get(recordingId(descriptor));
      return key.epochId === descriptor.capture_epoch_id && !!live && live.descriptor === canonicalize(descriptor);
    } catch { return false; }
  }

  recordingDestroyAt(classroom: string, epochId: string): string | null {
    const key = this.keys.get(slot('recording_recovery', classroom));
    return key?.epochId === epochId ? key.destroyAt ?? null : null;
  }

  endRecordingLease(classroom: string, epochId: string) {
    const key = this.keys.get(writerSlot(classroom));
    if (!key || key.epochId !== epochId || !key.key) return;
    if (!key.writer?.chunks.size || performance.now() >= key.deadline || Date.now() >= key.wallDeadline) {
      this.expire(key.slot, key);
      return;
    }
    // An in-flight upload of the tail can finish just after stop. Keep only the descriptor/nonce allowlist:
    // no Web Crypto capability, no lease renewal, and no revival after a lock, deletion or account change.
    const receipts = { ...key, key: null, writer: { chunks: key.writer.chunks },
      deadline: performance.now() + 60_000, wallDeadline: Date.now() + 60_000 };
    this.keys.set(key.slot, receipts);
    this.scheduleWriterExpiry(receipts);
  }

  /** The key behind an open window, for reports about it. Never key material. */
  openKeyId(scope: CacheScope): string | null { return this.keys.get(slot(scope, null))?.id ?? null; }

  private expiryDetail(keySlot: string, key: MemoryKey): CacheExpiryDetail {
    const [scope, classSessionId] = JSON.parse(keySlot) as [CacheScope, string | null];
    return { scope, classSessionId, expiresAt: key.wallDeadline };
  }

  /** Expiry stops decryption and editing for one purpose only; ciphertext in IndexedDB is kept. */
  /** Closes one purpose's window, but only while `key` still occupies the slot: a stale reader never closes a renewed lease. */
  private expire(keySlot: string, key: MemoryKey | undefined = this.keys.get(keySlot)) {
    if (!key || this.keys.get(keySlot) !== key) return;
    this.keys.delete(keySlot);
    this.timers.get(keySlot)?.forEach(clearTimeout);
    this.timers.delete(keySlot);
    for (const [tx, owner] of this.transactions) {
      if (owner !== keySlot) continue;
      try { tx.abort(); } catch { /* The transaction may already have completed. */ }
    }
    this.dispatchEvent(new CustomEvent<CacheExpiryDetail>(key.writer ? 'recording-ended' : 'expired', { detail: this.expiryDetail(keySlot, key) }));
  }

  /** Closes one purpose's window now, as if it had expired; the other purposes stay open. */
  closeScope(scope: CacheScope, classroom: string | null = null) {
    this.expire(slot(scope, classroom));
    if (scope === 'recording_recovery') this.expire(writerSlot(classroom));
  }

  /** Purposes that currently hold a key, with their wall-clock deadlines. */
  unlockedScopes(): CacheExpiryDetail[] {
    return [...this.keys.entries()].filter(([, key]) => !key.writer).map(([keySlot, key]) => this.expiryDetail(keySlot, key));
  }

  private authorized(scope: CacheScope, classroom: string | null, writing = false): Authorized {
    this.enabled(scope);
    const keySlot = writing ? writerSlot(classroom) : slot(scope, classroom);
    const key = this.keys.get(keySlot);
    if (!this.identity || !key) throw new CacheError('LOCKED');
    if (performance.now() >= key.deadline || Date.now() >= key.wallDeadline) { this.expire(keySlot, key); throw new CacheError('LOCKED'); }
    return { localGeneration: this.localGeneration, namespace: namespaceOf(this.identity), identity: { ...this.identity }, key };
  }

  private check(auth: Authorized) {
    if (auth.localGeneration !== this.localGeneration || !this.identity || namespaceOf(this.identity) !== auth.namespace) throw new CacheError('STALE_OPERATION');
    const current = this.keys.get(auth.key.slot);
    if (!current) throw new CacheError('LOCKED');
    if (current !== auth.key) throw new CacheError('STALE_OPERATION');
    if (performance.now() >= auth.key.deadline || Date.now() >= auth.key.wallDeadline) { this.expire(auth.key.slot, auth.key); throw new CacheError('LOCKED'); }
  }

  private guardNamespace(tx: IDBTransaction, auth: Authorized, next: () => void, fail: (error: CacheError) => void) {
    const state = tx.objectStore('namespaces').get(auth.namespace);
    state.onsuccess = () => {
      try { this.check(auth); } catch (error) { fail(error as CacheError); return; }
      const stored = state.result as NamespaceState | undefined;
      if (stored?.pendingDeletionIds?.length) { fail(new CacheError('LOCKED')); return; }
      if ((stored?.generation ?? 0) !== auth.key.generation) { fail(new CacheError('STALE_OPERATION')); return; }
      next();
    };
  }

  /** Only the sync runtime has a current projection. The check expires with this exact key. */
  bindLegacyDraftAuthority(check: (header: CacheWrite) => boolean) {
    this.requireSyncAuthority();
    this.authorized('drafts', null).key.allowsLegacyDraft = check;
  }

  private guard(tx: IDBTransaction, auth: Authorized, header: CacheHeader, next: (legacyCascade: boolean) => void,
    fail: (error: CacheError) => void, inserting = false) {
    this.guardNamespace(tx, auth, () => {
      // Read the marker and tombstones in the record's transaction. Evaluate the actual
      // ciphertext header, never caller-supplied ancestry or a stale projection on disk.
      const draft = header.scope === 'drafts' ? tx.objectStore('metadata').get(recordId(auth.namespace, header)) : null;
      const request = tx.objectStore('tombstones').getAll();
      request.onsuccess = () => {
        if (draft && !draft.result && !inserting) { fail(new CacheError('CORRUPT_RECORD')); return; }
        const legacy = (draft?.result as CacheMetadata | undefined)?.legacyCascade === true;
        const denied = legacy && !auth.key.allowsLegacyDraft?.(header);
        const deleted = (request.result as Tombstone[]).some(value => value.namespace === auth.namespace && this.matchesDeletion(header, value));
        if (denied || deleted) fail(new CacheError('GONE'));
        else next(legacy);
      };
    }, fail);
  }

  private matchesDeletion(header: CacheHeader, tombstone: Tombstone): boolean {
    const { kind, objectId } = tombstone;
    return (kind === 'account' && objectId === header.ownerId)
      || (kind === 'semester' && objectId === header.ancestry.semesterId)
      || (kind === 'course' && objectId === header.ancestry.courseId)
      || (kind === 'class_session' && objectId === header.ancestry.classSessionId)
      || (kind === 'audio' && header.scope === 'recording_recovery' && objectId === header.ancestry.classSessionId)
      || (header.objectType === 'sync_editor_recovery' && objectId === header.recoverySourceObjectId)
      || objectId === header.objectId;
  }

  private validate(write: CacheWrite) {
    if (!scopes.includes(write.scope) || !write.objectId || write.objectId.length > 512 || !positive(write.revision)
      || !positive(write.generation) || !write.ancestry || (write.scope === 'drafts' && !write.operationId)
      || (write.scope === 'learning' && (!Number.isFinite(write.verifiedAt) || write.verifiedAt! > Date.now()))
      || (write.scope === 'recording_recovery' && !write.ancestry.classSessionId)) throw new CacheError('INVALID_INPUT');
    const original = write.resolutionOf;
    if (original && (write.scope !== 'drafts' || write.objectType === 'sync_editor_recovery'
      || !original.operationId || original.operationId === write.operationId || !positive(original.revision)
      || !positive(original.generation) || original.generation >= write.generation)) throw new CacheError('INVALID_INPUT');
  }

  private async encrypt(header: CacheHeader, plaintext: Uint8Array, auth: Authorized): Promise<CipherRecord> {
    if (!auth.key.key?.usages.includes('encrypt')) throw new CacheError('LOCKED');
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const copy = new Uint8Array(plaintext);
    let ciphertext: ArrayBuffer;
    try { ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(header) }, auth.key.key, copy); }
    finally { copy.fill(0); }
    this.check(auth);
    return { id: recordId(auth.namespace, header), namespace: auth.namespace, header, nonce, ciphertext,
      bytes: ciphertext.byteLength + nonce.byteLength + aad(header).byteLength, accessedAt: Date.now() };
  }

  private async decrypt(record: CipherRecord, auth: Authorized): Promise<Uint8Array<ArrayBuffer>> {
    this.check(auth);
    if (!auth.key.key?.usages.includes('decrypt')) throw new CacheError('LOCKED');
    if (auth.key.epochId && recordingAddress(record.header.objectId).epoch !== auth.key.epochId) throw new CacheError('KEY_REQUIRED');
    if (record.header.schema !== 1 && record.header.schema !== 2) throw new CacheError('UNSUPPORTED_SCHEMA');
    if (record.namespace !== auth.namespace || record.id !== recordId(auth.namespace, record.header)
      || record.header.ownerId !== auth.identity.ownerId || record.header.deviceId !== auth.identity.deviceId) throw new CacheError('CORRUPT_RECORD');
    if (record.header.keyId !== auth.key.id || record.header.keyVersion !== auth.key.version) throw new CacheError('KEY_REQUIRED');
    let plaintext: ArrayBuffer;
    try { plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.nonce, additionalData: aad(record.header) }, auth.key.key, record.ciphertext); }
    catch { throw new CacheError('CORRUPT_RECORD'); }
    const result = new Uint8Array(plaintext);
    try { this.check(auth); } catch (error) { result.fill(0); throw error; }
    return result;
  }

  async put(write: CacheWrite, plaintext: Uint8Array, replacement?: RejectedResolutionReplacement): Promise<void> {
    return this.store(write, plaintext, false, replacement);
  }

  /** Write-only recovery: authorization and encryption start synchronously, before any lock.
   * Only the resulting ciphertext may complete afterward. It never releases plaintext or a key.
   */
  saveRecoveryDraft(write: CacheWrite, plaintext: Uint8Array): Promise<void> {
    const snapshot = structuredClone(write);
    this.requireSyncAuthority();
    this.validate(snapshot);
    if (snapshot.scope !== 'drafts' || snapshot.objectType !== 'sync_editor_recovery' || !snapshot.recoveryFor || !snapshot.recoveryConflictId || !snapshot.recoverySourceObjectId) throw new CacheError('INVALID_INPUT');
    const auth = this.authorized('drafts', null);
    if (!auth.key.key) throw new CacheError('LOCKED');
    const header: CacheHeader = { ...snapshot, ownerId: auth.identity.ownerId, deviceId: auth.identity.deviceId,
      keyId: auth.key.id, keyVersion: auth.key.version, schema: 2 };
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const copy = new Uint8Array(plaintext);
    let encrypted: Promise<ArrayBuffer>;
    try { encrypted = crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(header) }, auth.key.key, copy); }
    finally { copy.fill(0); }
    const namespace = auth.namespace;
    const recoveryGeneration = auth.key.recoveryGeneration;
    return encrypted.then(ciphertext => this.retainRecovery({ record: { id: recordId(namespace, header), namespace, header, nonce, ciphertext,
      bytes: ciphertext.byteLength + nonce.byteLength + aad(header).byteLength, accessedAt: Date.now() }, recoveryGeneration }));
  }

  private async retainRecovery(value: { record: CipherRecord; recoveryGeneration: number }): Promise<void> {
    const { record } = value;
    const stream = JSON.stringify([record.namespace, record.header.objectId]);
    const newer = this.recoveryPending.get(stream);
    if (newer && newer.record.header.generation > record.header.generation) return;
    const others = [...this.recoveryPending.entries()].filter(([id]) => id !== stream).map(([, item]) => item.record);
    if (!this.options.limits || others.length >= this.options.limits.draftOperations
      || others.reduce((sum, item) => sum + item.bytes, record.bytes) > this.options.limits.draftBytes) throw new CacheError('QUOTA_EXCEEDED');
    this.recoveryPending.set(stream, value);
    try {
      await cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done, fail) => {
        const state = tx.objectStore('namespaces').get(record.namespace);
        state.onsuccess = () => {
          const stored = state.result as NamespaceState | undefined;
          // Only already-authorized sealed recovery reaches this path after a lock.
          if ((stored?.recoveryGeneration ?? 0) !== value.recoveryGeneration) { fail(new CacheError('STALE_OPERATION')); return; }
          const tombstones = tx.objectStore('tombstones').getAll();
          tombstones.onsuccess = () => {
            if ((tombstones.result as Tombstone[]).some(item => item.namespace === record.namespace && item.retainDrafts !== true && this.matchesDeletion(record.header, item))) {
              fail(new CacheError('STALE_OPERATION')); return;
            }
            const heads = tx.objectStore('namespaces');
            const headId = `${record.namespace}:recovery:${record.header.objectId}`;
            const head = heads.get(headId);
            head.onsuccess = () => {
              if (((head.result as NamespaceState | undefined)?.generation ?? 0) >= record.header.generation) { done(); return; }
              const request = tx.objectStore('metadata').index('pool').getAll([record.namespace, 'drafts']);
              request.onsuccess = () => {
                const own = request.result as CacheMetadata[];
                const versions = own.filter(item => item.header.objectType === 'sync_editor_recovery' && item.header.objectId === record.header.objectId);
                if (versions.some(item => item.header.generation >= record.header.generation)) { done(); return; }
                if (versions.some(item => item.legacyCascade)) {
                  // A sealed editor save may arrive after a lock. It cannot discard an older,
                  // still-restricted branch merely because it has a newer generation.
                  const current = this.keys.get(slot('drafts', null));
                  if (!this.identity || namespaceOf(this.identity) !== record.namespace || current?.id !== record.header.keyId
                    || (stored?.generation ?? 0) !== current.generation || stored?.pendingDeletionIds?.length
                    || performance.now() >= current.deadline || Date.now() >= current.wallDeadline
                    || versions.some(item => item.legacyCascade && (item.header.keyId !== current.id || !current.allowsLegacyDraft?.(item.header)))) {
                    fail(new CacheError('GONE')); return;
                  }
                }
                try { this.makeRoom(tx, own.filter(item => !versions.includes(item)), record); }
                catch (error) { fail(error as CacheError); return; }
                for (const version of versions) deleteCacheRecord(tx, version.id);
                tx.objectStore('nonces').add({ id: `${record.header.keyId}:${Array.from(record.nonce).join('.')}`, namespace: record.namespace });
                heads.put({ id: headId, generation: record.header.generation });
                putCacheRecord(tx, record); done();
              };
            };
          };
        };
      }); // Intentionally not tracked: only pre-authorized ciphertext append can survive a lock.
      if (this.recoveryPending.get(stream) === value) this.recoveryPending.delete(stream);
    } catch (error) {
      if (error instanceof CacheError && error.code === 'STALE_OPERATION' && this.recoveryPending.get(stream) === value) this.recoveryPending.delete(stream);
      throw error;
    }
  }

  async retryRecoveryDrafts(): Promise<Array<{ objectId: string; generation: number; error?: unknown }>> {
    return Promise.all([...this.recoveryPending.values()].map(async value => {
      const { objectId, generation } = value.record.header;
      try { await this.retainRecovery(value); return { objectId, generation }; }
      catch (error) { return { objectId, generation, error }; }
    }));
  }

  private async store(write: CacheWrite, plaintext: Uint8Array, ordered: boolean, replacement?: RejectedResolutionReplacement): Promise<void> {
    const frozen = new Uint8Array(plaintext);
    try { await this.storeSnapshot(write, frozen, ordered, replacement); }
    finally { frozen.fill(0); }
  }

  private async storeSnapshot(write: CacheWrite, plaintext: Uint8Array, ordered: boolean, replacement?: RejectedResolutionReplacement): Promise<void> {
    const snapshot = structuredClone(write);
    if (replacement) this.requireSyncAuthority();
    this.requireRecordAuthority(snapshot, plaintext);
    this.validate(snapshot);
    const { rejected, retainedRecovery } = replacement ? structuredClone(replacement) : {};
    if (rejected && (!snapshot.resolutionOf || rejected.scope !== 'drafts' || rejected.objectId !== snapshot.objectId
      || !rejected.operationId || rejected.operationId === snapshot.operationId || !positive(rejected.generation)
      || rejected.generation <= snapshot.resolutionOf.generation || rejected.generation >= snapshot.generation
      || (rejected.resolutionOf && canonicalize(rejected.resolutionOf) !== canonicalize(snapshot.resolutionOf)))) {
      throw new CacheError('INVALID_INPUT');
    }
    if (retainedRecovery && (!rejected || retainedRecovery.scope !== 'drafts' || retainedRecovery.objectType !== 'sync_editor_recovery'
      || !retainedRecovery.operationId || retainedRecovery.recoveryFor !== snapshot.resolutionOf?.operationId
      || retainedRecovery.recoverySourceObjectId !== snapshot.objectId)) throw new CacheError('INVALID_INPUT');
    const auth = this.authorized(snapshot.scope, snapshot.ancestry.classSessionId);
    const header: CacheHeader = { ...snapshot, ownerId: auth.identity.ownerId, deviceId: auth.identity.deviceId,
      keyId: auth.key.id, keyVersion: auth.key.version, schema: 2 };
    const record = await this.encrypt(header, plaintext, auth);
    const existing = await cacheTransaction<CipherRecord | undefined>(this.databaseName, 'readwrite', (tx, done, fail) => {
      this.guard(tx, auth, header, () => {
        const records = tx.objectStore('records');
        const exact = records.get(record.id);
        exact.onsuccess = () => {
          const previous = exact.result as CipherRecord | undefined;
          if (previous) { done(previous); return; }
          const prior = rejected && records.get(recordId(auth.namespace, rejected));
          const recovery = retainedRecovery && records.get(recordId(auth.namespace, retainedRecovery));
          const request = tx.objectStore('metadata').index('pool').getAll([auth.namespace, header.scope]);
          request.onsuccess = () => {
            const own = request.result as CacheMetadata[];
            const versions = ordered ? own.filter(value => value.header.objectId === header.objectId) : [];
            if (versions.some(value => value.header.revision > header.revision
              || (value.header.revision === header.revision && value.header.generation >= header.generation))) { fail(new CacheError('REVISION_CONFLICT')); return; }
            if (rejected) {
              const old = prior?.result as CipherRecord | undefined;
              const metadata = own.find(value => value.id === old?.id);
              if (!old || !metadata || old.header.scope !== rejected.scope || old.header.objectId !== rejected.objectId
                || old.header.revision !== rejected.revision || old.header.generation !== rejected.generation
                || old.header.operationId !== rejected.operationId
                || canonicalize(old.header.resolutionOf) !== canonicalize(rejected.resolutionOf)
                || canonicalize(metadata.header) !== canonicalize(old.header)) {
                fail(new CacheError('REVISION_CONFLICT')); return;
              }
              if (metadata.legacyCascade && !auth.key.allowsLegacyDraft?.(old.header)) { fail(new CacheError('GONE')); return; }
              versions.push(metadata);
            }
            if (retainedRecovery) {
              const saved = recovery?.result as CipherRecord | undefined;
              if (!saved || saved.header.operationId !== retainedRecovery.operationId || saved.header.objectType !== retainedRecovery.objectType
                || saved.header.recoveryFor !== retainedRecovery.recoveryFor || saved.header.recoverySourceObjectId !== retainedRecovery.recoverySourceObjectId
                || saved.header.recoveryConflictId !== retainedRecovery.recoveryConflictId) {
                fail(new CacheError('REVISION_CONFLICT')); return;
              }
            }
            try { this.makeRoom(tx, own.filter(value => !versions.includes(value)), record); }
            catch (error) { fail(error as CacheError); return; }
            for (const version of versions) deleteCacheRecord(tx, version.id);
            tx.objectStore('nonces').add({ id: `${record.header.keyId}:${Array.from(record.nonce).join('.')}`, namespace: auth.namespace });
            putCacheRecord(tx, record);
            done(undefined);
          };
        };
      }, fail, true);
    }, this.trackFor(auth));
    this.check(auth);
    if (existing) {
      if (canonicalize(existing.header) !== canonicalize(header)) throw new CacheError('REVISION_CONFLICT');
      const prior = await this.decrypt(existing, auth);
      try { if (!equalBytes(prior, plaintext)) throw new CacheError('REVISION_CONFLICT'); }
      finally { prior.fill(0); }
    }
  }

  private makeRoom(tx: IDBTransaction, own: CacheMetadata[], incoming: CacheMetadata) {
    const samePool = own.filter(value => value.header.scope === incoming.header.scope);
    if (incoming.header.scope !== 'learning') {
      const limits = this.options.limits;
      const maxBytes = incoming.header.scope === 'drafts' ? limits?.draftBytes : limits?.recordingBytes;
      if (!maxBytes || !positive(maxBytes)) throw new CacheError('QUOTA_EXCEEDED');
      if (incoming.header.scope === 'drafts') this.checkDraftSlots(samePool, incoming, limits!.draftOperations);
      if (samePool.reduce((sum, record) => sum + record.bytes, incoming.bytes) > maxBytes) throw new CacheError('QUOTA_EXCEEDED');
      return;
    }
    if (incoming.bytes > LEARNING_LIMITS.bytes || Date.now() - incoming.header.verifiedAt! >= LEARNING_LIMITS.ageMs) throw new CacheError('QUOTA_EXCEEDED');
    const active = samePool.filter(value => {
      if (!Number.isFinite(value.header.verifiedAt) || Date.now() - value.header.verifiedAt! >= LEARNING_LIMITS.ageMs) { deleteCacheRecord(tx, value.id); return false; }
      return true;
    });
    const currentClass = incoming.header.ancestry.classSessionId;
    const recent = new Map<string, number>();
    for (const value of [...active, incoming]) {
      const classroom = value.header.ancestry.classSessionId;
      if (classroom) recent.set(classroom, Math.max(recent.get(classroom) ?? 0, value.accessedAt));
    }
    const excess = [...recent].filter(([id]) => id !== currentClass).sort((a, b) => a[1] - b[1]).slice(0, Math.max(0, recent.size - LEARNING_LIMITS.classes));
    const discarded = new Set(excess.map(([id]) => id));
    const retained = active.filter(value => {
      if (value.header.ancestry.classSessionId && discarded.has(value.header.ancestry.classSessionId)) { deleteCacheRecord(tx, value.id); return false; }
      return true;
    }).sort((a, b) => a.accessedAt - b.accessedAt);
    let bytes = retained.reduce((sum, value) => sum + value.bytes, incoming.bytes);
    for (const value of retained) {
      if (bytes <= LEARNING_LIMITS.bytes) break;
      deleteCacheRecord(tx, value.id);
      bytes -= value.bytes;
    }
  }

  /** Count one resolution per live original in the same transaction as the ciphertext insert. */
  private checkDraftSlots(records: CacheMetadata[], incoming: CacheMetadata, limit: number) {
    if (!positive(limit)) throw new CacheError('QUOTA_EXCEEDED');
    const originals = new Map(records.filter(({ header }) => !header.resolutionOf && header.objectType !== 'sync_editor_recovery')
      .map(record => [record.id, record.header]));
    const originalId = ({ namespace, header }: CacheMetadata) => {
      const source = header.resolutionOf;
      if (!source) return undefined;
      const id = recordId(namespace, { scope: 'drafts', objectId: header.objectId, revision: source.revision, generation: source.generation });
      const original = originals.get(id);
      if (!original || original.operationId !== source.operationId) return undefined;
      const stored = original.ancestry;
      const current = header.ancestry;
      if (stored.semesterId === current.semesterId && stored.courseId === current.courseId && stored.classSessionId === current.classSessionId) return id;
      return undefined;
    };
    const paired = new Set(records.map(originalId).filter(id => id !== undefined));
    if (incoming.header.resolutionOf) {
      const id = originalId(incoming);
      if (!id) throw new CacheError('STALE_OPERATION');
      if (paired.has(id)) throw new CacheError('REVISION_CONFLICT');
    } else if (records.length - paired.size >= limit) throw new CacheError('QUOTA_EXCEEDED');
  }

  private async load(reference: CacheReference, classroom: string | null): Promise<{ record: CipherRecord; auth: Authorized } | null> {
    const snapshot = structuredClone(reference);
    const auth = this.authorized(snapshot.scope, classroom);
    const loadRecord = (mode: IDBTransactionMode) => cacheTransaction<CipherRecord | null>(this.databaseName, mode, (tx, done, fail) => {
      const records = tx.objectStore('records');
      const request = records.get(recordId(auth.namespace, snapshot));
      request.onsuccess = () => {
        const value = request.result as CipherRecord | undefined;
        if (!value) { done(null); return; }
        this.guard(tx, auth, value.header, () => {
          if (!this.allowsSyncRecords && this.hasSyncHeader(value.header)) { fail(new CacheError('SYNC_AUTHORITY_REQUIRED')); return; }
          if (snapshot.objectType && snapshot.objectType !== value.header.objectType) { fail(new CacheError('REVISION_CONFLICT')); return; }
          if (snapshot.contentRevisionId && snapshot.contentRevisionId !== value.header.contentRevisionId) { fail(new CacheError('REVISION_CONFLICT')); return; }
          if (snapshot.recoverySourceObjectId && snapshot.recoverySourceObjectId !== value.header.recoverySourceObjectId) { fail(new CacheError('REVISION_CONFLICT')); return; }
          if (value.header.scope === 'learning' && Date.now() - value.header.verifiedAt! >= LEARNING_LIMITS.ageMs) {
            if (mode === 'readwrite') deleteCacheRecord(tx, value.id);
            done(null); return;
          }
          if (mode === 'readwrite') { value.accessedAt = Date.now(); putCacheRecord(tx, value); }
          done(value);
        }, fail);
      };
    }, this.trackFor(auth));
    let record: CipherRecord | null;
    try { record = await loadRecord(snapshot.scope === 'learning' ? 'readwrite' : 'readonly'); }
    catch (error) {
      if (!(error instanceof CacheError) || error.code !== 'QUOTA_EXCEEDED') throw error;
      // A rolled-back LRU touch must not make retained content unreadable on a full disk.
      record = await loadRecord('readonly');
    }
    this.check(auth);
    return record ? { record, auth } : null;
  }

  private hasSyncHeader(header: CacheWrite): boolean {
    return header.scope === 'learning' && (!!header.objectType || !!header.contentRevisionId)
      || header.scope === 'drafts' && (header.objectType === 'sync_editor_recovery' || !!header.resolutionOf
        || !!header.recoveryFor || !!header.recoveryConflictId || !!header.recoverySourceObjectId);
  }

  private requireSyncAuthority(): void {
    if (!this.allowsSyncRecords) throw new CacheError('SYNC_AUTHORITY_REQUIRED');
  }

  private requireRecordAuthority(header: CacheWrite, plaintext: Uint8Array): void {
    if (!this.allowsSyncRecords && (this.hasSyncHeader(header)
      || (header.scope === 'drafts' && isLegacySyncDraft(header, plaintext)))) this.requireSyncAuthority();
  }

  async read(reference: CacheReference, classroom: string | null = null): Promise<Uint8Array<ArrayBuffer> | null> {
    const loaded = await this.load(reference, classroom);
    if (!loaded) return null;
    const { record, auth } = loaded;
    const plain = await this.decrypt(record, auth);
    try {
      this.requireRecordAuthority(record.header, plain);
      await cacheTransaction<void>(this.databaseName, 'readonly', (tx, done, fail) => this.guard(tx, auth, record.header, () => done(), fail), this.trackFor(auth));
      this.check(auth);
      return plain;
    } catch (error) { plain.fill(0); throw error; }
  }

  async listPending(scope: 'drafts' | 'recording_recovery', classroom: string | null = null): Promise<CacheWrite[]> {
    const auth = this.authorized(scope, classroom);
    const records = await cacheTransaction<CacheMetadata[]>(this.databaseName, 'readonly', (tx, done, fail) =>
      this.guardNamespace(tx, auth, () => {
        const request = tx.objectStore('metadata').index('pool').getAll([auth.namespace, scope]);
        request.onsuccess = () => done((request.result as CacheMetadata[]).filter(value => scope !== 'recording_recovery'
          || (value.header.ancestry.classSessionId === classroom && (!auth.key.epochId || value.header.keyId === auth.key.id))));
      }, fail), this.trackFor(auth));
    const result: CacheWrite[] = [];
    for (const record of records) {
      try {
        const content = await this.read(record.header, classroom);
        if (content) { content.fill(0); result.push(structuredClone(record.header)); }
      } catch (error) {
        if (!(error instanceof CacheError) || error.code !== 'SYNC_AUTHORITY_REQUIRED') throw error;
      }
    }
    this.check(auth);
    return result;
  }

  /** An ACK names the exact frozen operation and generation. Newer edits remain pending. */
  async acknowledgeDraft(reference: CacheReference, operationId: string): Promise<void> {
    if (reference.scope !== 'drafts') throw new CacheError('INVALID_INPUT');
    await this.removeAcknowledged(reference, null, header => header.operationId === operationId);
  }

  private async removeAcknowledged(reference: CacheReference, classroom: string | null, matches: (header: CacheHeader) => boolean) {
    const snapshot = structuredClone(reference);
    const auth = this.authorized(snapshot.scope, classroom);
    let expected: CipherRecord | undefined;
    if (snapshot.scope === 'drafts' && !this.allowsSyncRecords) {
      const loaded = await this.load(snapshot, classroom);
      if (!loaded) return;
      expected = loaded.record;
      const plain = await this.decrypt(expected, loaded.auth);
      try { this.requireRecordAuthority(expected.header, plain); }
      finally { plain.fill(0); }
      this.check(auth);
    }
    await cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done, fail) => {
      const records = tx.objectStore('records');
      const request = records.get(recordId(auth.namespace, snapshot));
      request.onsuccess = () => {
        const value = request.result as CipherRecord | undefined;
        if (!value) { done(); return; }
        this.guard(tx, auth, value.header, () => {
          if (!matches(value.header)) { fail(new CacheError('REVISION_CONFLICT')); return; }
          // The legacy ownership check was outside this transaction. Only remove the record it checked.
          if (expected && (canonicalize(expected.header) !== canonicalize(value.header)
            || !equalBytes(expected.nonce, value.nonce)
            || !equalBytes(new Uint8Array(expected.ciphertext), new Uint8Array(value.ciphertext)))) {
            fail(new CacheError('REVISION_CONFLICT')); return;
          }
          deleteCacheRecord(tx, value.id); done();
        }, fail);
      };
    }, this.trackFor(auth));
    this.check(auth);
  }

  async applyDeletion(notice: DeletionNotice, options: { retainDrafts?: boolean; completeFence?: boolean } = {}): Promise<void> {
    const retainDrafts = options.retainDrafts === true;
    this.enabled();
    const completeFence = options.completeFence === true;
    if (completeFence) this.requireSyncAuthority();
    const identity = this.identity;
    const { object_id: objectId, object_type: kind, deletion_id: deletionId } = notice;
    if (!identity || !objectId || !deletionId) throw new CacheError('INVALID_INPUT');
    const namespace = namespaceOf(identity);
    const scope = { deletionId, kind, objectId, retainDrafts };
    if (!this.allowsSyncRecords) {
      const ordinary = { ...scope, token: crypto.randomUUID() };
      // Notify while this adapter is live. A peer can complete the known scope even if this view closes.
      this.channel?.postMessage({ namespace, deletionIds: [deletionId], pending: false, ordinaryDecision: ordinary });
      if (!await this.queueOrdinaryDeletion(identity, ordinary)) throw new CacheError('SYNC_AUTHORITY_REQUIRED');
      return;
    }
    const applying = this.queueDeletion(namespace, scope, completeFence);
    const lockId = completeFence ? deletionId : JSON.stringify([kind, objectId]);
    if (this.rememberDeletionLocks([lockId])) this.notifyLock(identity, [lockId]);
    await applying;
    if (completeFence && this.identity === identity) this.activeServerDeletions.delete(deletionId);
  }

  private queueOrdinaryDeletion(identity: CacheIdentity, notice: OrdinaryDeletion): Promise<boolean> {
    const token = 'ordinary:' + notice.token;
    const repeated = this.deletionLocks.has(token);
    this.deletionLocks.add(token);
    const applying = this.queueDeletion(namespaceOf(identity), notice, false, notice.token);
    if (!repeated) {
      // Keep an active server detail check alive but invalidate any unfinished key release.
      if (this.keys.size || !this.activeServerDeletions.has(notice.deletionId)) this.lock();
      else for (const [slot, attempt] of this.unlockAttempts) this.unlockAttempts.set(slot, attempt + 1);
    }
    return applying;
  }

  private async queueDeletion(namespace: string, { kind, objectId, deletionId, retainDrafts }: KnownDeletion,
    completeFence: boolean, ordinaryToken?: string): Promise<boolean> {
    let allowed = true;
    const tombstone: Tombstone = { id: JSON.stringify([namespace, kind, objectId]), namespace, kind, objectId, retainDrafts };
    const applying = this.barrier = this.barrier.then(() => cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done) => {
      const states = tx.objectStore('namespaces');
      const loadState = states.get(namespace);
      const applyTombstone = (state: NamespaceState | undefined, pending: string[]) => {
        const tombstones = tx.objectStore('tombstones');
        const prior = tombstones.get(tombstone.id);
        prior.onsuccess = () => {
          const previous = prior.result as Tombstone | undefined;
          const retainAllowed = retainDrafts && (!previous || previous.retainDrafts === true);
          const deletionIds = new Set(previous?.deletionIds);
          const changed = !previous || previous.retainDrafts !== retainAllowed || (completeFence && !deletionIds.has(deletionId));
          if (completeFence) deletionIds.add(deletionId);
          if (changed || (completeFence && pending.includes(deletionId))) states.put({ ...state, id: namespace,
            generation: (state?.generation ?? 0) + (changed ? 1 : 0),
            pendingDeletionIds: completeFence ? pending.filter(id => id !== deletionId) : pending });
          if (changed) {
            tombstones.put({ ...tombstone, retainDrafts: retainAllowed, deletionIds: [...deletionIds] });
            const request = tx.objectStore('metadata').index('namespace').getAll(namespace);
            request.onsuccess = () => {
              for (const record of request.result as CacheMetadata[]) {
                if (this.matchesDeletion(record.header, tombstone) && !(retainAllowed && record.header.scope === 'drafts')) deleteCacheRecord(tx, record.id);
              }
            };
          }
          done();
        };
      };
      loadState.onsuccess = () => {
        const state = loadState.result as NamespaceState | undefined;
        const pending = state?.pendingDeletionIds ?? [];
        if (!ordinaryToken) { applyTombstone(state, pending); return; }
        const id = JSON.stringify([namespace, 'ordinary-deletion-decision', ordinaryToken]);
        const binding = JSON.stringify([kind, objectId, deletionId, retainDrafts]);
        const request = states.get(id);
        request.onsuccess = () => {
          const decision = request.result as OrdinaryDeletionDecision | undefined;
          if (decision !== undefined) {
            allowed = object(decision) && decision.binding === binding && decision.allowed === true;
            done();
            return;
          }
          // Every viewer reuses this decision, even if the server fence has since completed.
          allowed = !pending.includes(deletionId);
          states.put({ id, binding, allowed } satisfies OrdinaryDeletionDecision);
          if (allowed) applyTombstone(state, pending);
          else done();
        };
      };
    }));
    await applying;
    return allowed;
  }

  /** Complete server metadata can invalidate replaceable learning copies before key release. */
  async reconcileLearning(projections: components['schemas']['BootstrapProjection'][], options: { preserveKeys?: boolean } = {}): Promise<void> {
    this.enabled();
    const identity = this.identity;
    if (!identity) throw new CacheError('LOCKED');
    const namespace = namespaceOf(identity);
    const available = new Map(projections.map(value => [value.object_id, structuredClone(value)]));
    if (!options.preserveKeys) this.lock();
    this.barrier = this.barrier.then(() => cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done) => {
      const request = tx.objectStore('metadata').index('pool').getAll([namespace, 'learning']);
      request.onsuccess = () => {
        for (const record of request.result as CacheMetadata[]) {
          const projection = available.get(record.header.objectId);
          const ancestry = record.header.ancestry;
          // Source fragments, media and unrecognized cache identifiers require fresh authorized hydration.
          const current = projection && projection.object_type === record.header.objectType && projection.revision === record.header.revision
            && (projection.object_type !== 'review_document' || typeof record.header.contentRevisionId === 'string')
            && (!ancestry.semesterId || available.get(ancestry.semesterId)?.object_type === 'semester')
            && (!ancestry.courseId || available.get(ancestry.courseId)?.object_type === 'course')
            && (!ancestry.classSessionId || available.get(ancestry.classSessionId)?.object_type === 'class_session');
          if (!current) deleteCacheRecord(tx, record.id);
        }
        done();
      };
    }));
    return this.barrier;
  }

  /** Routing metadata only. Revoked unique drafts remain encrypted and can be reported as restricted. */
  /** Metadata of the learning records this identity holds (no plaintext), so their grants can be checked again online. */
  async learningHeaders(): Promise<CacheWrite[]> {
    const auth = this.authorized('learning', null);
    const headers = await cacheTransaction<CacheWrite[]>(this.databaseName, 'readonly', (tx, done, fail) =>
      this.guardNamespace(tx, auth, () => {
        const request = tx.objectStore('metadata').index('pool').getAll([auth.namespace, 'learning']);
        request.onsuccess = () => done((request.result as CacheMetadata[]).map(value => structuredClone(value.header)));
      }, fail), this.trackFor(auth));
    this.check(auth);
    return headers;
  }

  async pendingDraftReferences(): Promise<CacheWrite[]> {
    const auth = this.authorized('drafts', null);
    const references = await cacheTransaction<CacheWrite[]>(this.databaseName, 'readonly', (tx, done, fail) =>
      this.guardNamespace(tx, auth, () => {
        const request = tx.objectStore('metadata').index('pool').getAll([auth.namespace, 'drafts']);
        request.onsuccess = () => done((request.result as CacheMetadata[]).map(value => structuredClone(value.header)));
      }, fail), this.trackFor(auth));
    this.check(auth);
    return references;
  }

  /** Explicit confirmed clearing affects only the bound account/device, retaining its invalidation barrier. */
  async purge(): Promise<void> {
    const identity = this.identity;
    this.enabled();
    if (!identity) throw new CacheError('LOCKED');
    const namespace = namespaceOf(identity);
    await this.invalidate();
    await cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done) => {
      const states = tx.objectStore('namespaces');
      const state = states.get(namespace);
      state.onsuccess = () => states.put({ ...(state.result as NamespaceState | undefined), id: namespace,
        generation: (state.result as NamespaceState | undefined)?.generation ?? 0,
        recoveryGeneration: ((state.result as NamespaceState | undefined)?.recoveryGeneration ?? 0) + 1 });
      const heads = states.openCursor();
      heads.onsuccess = () => {
        const cursor = heads.result;
        if (!cursor) return;
        if (String(cursor.primaryKey).startsWith(`${namespace}:recovery:`)) cursor.delete();
        cursor.continue();
      };
      const records = tx.objectStore('metadata').index('namespace').openKeyCursor(namespace);
      records.onsuccess = () => {
        const cursor = records.result;
        if (!cursor) return;
        deleteCacheRecord(tx, cursor.primaryKey);
        cursor.continue();
      };
      const nonces = tx.objectStore('nonces').openCursor();
      nonces.onsuccess = () => {
        const cursor = nonces.result;
        if (!cursor) return;
        if (cursor.value.namespace === namespace) cursor.delete();
        cursor.continue();
      };
      done();
    });
  }

  async migrate(reference: CacheReference, classroom: string | null = null): Promise<void> {
    const loaded = await this.load(reference, classroom);
    if (!loaded || loaded.record.header.schema === 2) return;
    const { record, auth } = loaded;
    const plain = await this.decrypt(record, auth);
    let replacement: CipherRecord;
    try {
      this.requireRecordAuthority(record.header, plain);
      replacement = await this.encrypt({ ...record.header, schema: 2 }, plain, auth);
    }
    finally { plain.fill(0); }
    await cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done, fail) => {
      this.guard(tx, auth, record.header, legacy => {
        const store = tx.objectStore('records');
        const request = store.get(record.id);
        request.onsuccess = () => {
          const current = request.result as CipherRecord | undefined;
          if (!current || !equalBytes(new Uint8Array(current.ciphertext), new Uint8Array(record.ciphertext))) { fail(new CacheError('REVISION_CONFLICT')); return; }
          tx.objectStore('nonces').add({ id: `${replacement.header.keyId}:${Array.from(replacement.nonce).join('.')}`, namespace: auth.namespace });
          putCacheRecord(tx, replacement, legacy); done();
        };
      }, fail);
    }, this.trackFor(auth));
    this.check(auth);
  }

  private writeAuthorization(classroom: string, epoch: string, fence: number) {
    const auth = this.authorized('recording_recovery', classroom, this.keys.has(writerSlot(classroom)));
    // Unbound, non-production adapters keep the pre-INT-7b API. An epoch grant can never fall back to that path.
    if (auth.key.epochId && (auth.key.epochId !== epoch || !auth.key.writer?.fence || auth.key.writer.fence !== fence)) {
      throw new CacheError('LOCKED');
    }
    return auth;
  }

  private sealRecording(auth: Authorized, ancestry: CacheAncestry, objectId: string, revision: number, generation: number, payload: Uint8Array) {
    const header: CacheHeader = { scope: 'recording_recovery', objectId, revision, generation, ancestry,
      ownerId: auth.identity.ownerId, deviceId: auth.identity.deviceId, keyId: auth.key.id, keyVersion: auth.key.version, schema: 2 };
    this.validate(header);
    return this.encrypt(header, payload, auth);
  }

  private async writeSealed(auth: Authorized, chunk: CipherRecord | undefined, state: CipherRecord | undefined) {
    await cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done, fail) => {
      this.guard(tx, auth, (chunk ?? state!).header, () => {
        commitRecording(tx, this.options.limits?.recordingBytes, chunk, state, done, fail);
      }, fail);
    }, this.trackFor(auth));
    this.check(auth);
  }

  putRecording(descriptor: AudioDescriptor, bytes: Uint8Array, ancestry: CacheAncestry, fenceToken: number): Promise<void> {
    return this.writeRecording(descriptor, bytes, ancestry, fenceToken);
  }

  putRecordingWithState(descriptor: AudioDescriptor, bytes: Uint8Array, ancestry: CacheAncestry, fenceToken: number,
    state: Uint8Array, generation: number): Promise<void> {
    return this.writeRecording(descriptor, bytes, ancestry, fenceToken, { state: new Uint8Array(state), generation });
  }

  private async writeRecording(descriptor: AudioDescriptor, bytes: Uint8Array, ancestry: CacheAncestry, fenceToken: number,
    cursor?: { state: Uint8Array; generation: number }): Promise<void> {
    const snapshot = structuredClone(descriptor);
    const parents = structuredClone(ancestry);
    const pcm = new Uint8Array(bytes);
    let payload: Uint8Array<ArrayBuffer> | undefined;
    try {
      const { class_session_id: classroom, capture_epoch_id: epoch } = snapshot;
      if (parents.classSessionId !== classroom || (cursor && !cursor.state.length)) throw new CacheError('INVALID_INPUT');
      const auth = this.writeAuthorization(classroom, epoch, fenceToken);
      if (cursor && !auth.key.writer) throw new CacheError('LOCKED');
      payload = await packRecording(snapshot, pcm, fenceToken);
      this.check(auth);
      const objectId = recordingId(snapshot);
      if (!auth.key.writer) {
        await this.put({ scope: 'recording_recovery', objectId, revision: 1, generation: 1, ancestry: parents }, payload);
        return;
      }
      const chunk = await this.sealRecording(auth, parents, objectId, 1, 1, payload);
      const state = cursor && await this.sealRecording(auth, parents, stateId(classroom, epoch), fenceToken, cursor.generation, cursor.state);
      await this.writeSealed(auth, chunk, state);
      auth.key.writer.chunks.set(objectId, { descriptor: canonicalize(snapshot)!, nonce: chunk.nonce });
    } finally { pcm.fill(0); payload?.fill(0); cursor?.state.fill(0); }
  }

  async readRecording(descriptor: AudioDescriptor): Promise<Uint8Array<ArrayBuffer> | null> {
    const snapshot = structuredClone(descriptor);
    const bytes = await this.read({ scope: 'recording_recovery', objectId: recordingId(snapshot), revision: 1, generation: 1 }, snapshot.class_session_id);
    if (!bytes) return null;
    try { return unpackRecording(snapshot, bytes); }
    finally { bytes.fill(0); }
  }

  async acknowledgeRecording(receipt: AudioReceipt): Promise<void> {
    const snapshot = structuredClone(receipt);
    if (snapshot.state !== 'durable' || typeof snapshot.durable_at !== 'string' || !Number.isFinite(Date.parse(snapshot.durable_at))
      || typeof snapshot.id !== 'string' || !snapshot.id || typeof snapshot.receipt_id !== 'string' || !snapshot.receipt_id
      || !snapshot.descriptor) throw new CacheError('INVALID_INPUT');
    const descriptor = snapshot.descriptor;
    const objectId = recordingId(descriptor);
    const { class_session_id: classroom, capture_epoch_id: epoch, seq } = descriptor;
    const reference = { scope: 'recording_recovery' as const, objectId, revision: 1, generation: 1 };
    const live = this.keys.get(writerSlot(classroom))?.writer?.chunks.get(objectId);
    const auth = this.authorized('recording_recovery', classroom, !!live);
    if (!auth.key.epochId) {
      const bytes = await this.readRecording(descriptor);
      if (!bytes) return;
      bytes.fill(0);
      return this.removeAcknowledged(reference, classroom, header => header.scope === 'recording_recovery'
        && header.objectId === objectId && header.ancestry.classSessionId === classroom);
    }
    if (auth.key.epochId !== epoch) throw new CacheError('KEY_REQUIRED');
    let expected: Uint8Array;
    if (live) {
      if (canonicalize(descriptor) !== live.descriptor) throw new CacheError('REVISION_CONFLICT');
      expected = live.nonce;
    } else {
      // A refreshed page has no live writer. Authenticate the descriptor under the read grant before cleanup.
      const loaded = await this.load(reference, classroom);
      if (!loaded) return;
      const bytes = await this.decrypt(loaded.record, auth);
      try { unpackRecording(descriptor, bytes).fill(0); }
      finally { bytes.fill(0); }
      expected = loaded.record.nonce;
    }
    const id = recordId(auth.namespace, reference);
    await cacheTransaction<void>(this.databaseName, 'readwrite', (tx, done, fail) => {
      const get = tx.objectStore('records').get(id);
      get.onsuccess = () => {
        const row = get.result as CipherRecord | undefined;
        if (!row) { done(); return; }
        if (row.id !== id || row.header.keyId !== auth.key.id || row.header.objectId !== objectId || !equalBytes(row.nonce, expected)) {
          fail(new CacheError('REVISION_CONFLICT')); return;
        }
        this.guard(tx, auth, row.header, () => {
          epochRows(tx, auth.identity.ownerId, auth.namespace, auth.key.id, classroom, epoch, (chunks, states) => {
            if (chunks.get(seq) !== id) { fail(new CacheError('CORRUPT_RECORD')); return; }
            deleteCacheRecord(tx, id);
            if (chunks.size === 1) for (const state of states) deleteCacheRecord(tx, state);
            done();
          }, fail);
        }, fail);
      };
    }, this.trackFor(auth));
    this.check(auth);
    auth.key.writer?.chunks.delete(objectId);
  }

  async saveCaptureState(classSessionId: string, epochId: string, state: Uint8Array, ancestry: CacheAncestry, fenceToken: number, generation: number): Promise<void> {
    if (classSessionId !== ancestry.classSessionId || !epochId) throw new CacheError('INVALID_INPUT');
    const auth = this.writeAuthorization(classSessionId, epochId, fenceToken);
    if (auth.key.writer) {
      const sealed = await this.sealRecording(auth, structuredClone(ancestry), stateId(classSessionId, epochId), fenceToken, generation, state);
      return this.writeSealed(auth, undefined, sealed);
    }
    await this.store({ scope: 'recording_recovery', objectId: stateId(classSessionId, epochId),
      revision: fenceToken, generation, ancestry }, state, true);
  }

  async listRecordingSeqs(classSessionId: string, epochId: string): Promise<number[]> {
    const auth = this.authorized('recording_recovery', classSessionId);
    if (auth.key.epochId !== epochId) throw new CacheError('KEY_REQUIRED');
    const result = await cacheTransaction<number[]>(this.databaseName, 'readonly', (tx, done, fail) => {
      this.guardNamespace(tx, auth, () => {
        epochRows(tx, auth.identity.ownerId, auth.namespace, auth.key.id, classSessionId, epochId,
          chunks => done([...chunks.keys()].sort((a, b) => a - b)), fail);
      }, fail);
    }, this.trackFor(auth));
    this.check(auth);
    return result;
  }

  async readCaptureState(classSessionId: string, epochId: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const objectId = stateId(classSessionId, epochId);
    const auth = this.authorized('recording_recovery', classSessionId);
    if (auth.key.epochId && auth.key.epochId !== epochId) throw new CacheError('KEY_REQUIRED');
    const current = await cacheTransaction<CacheMetadata | null>(this.databaseName, 'readonly', (tx, done) => {
      const prefix = [auth.namespace, 'recording_recovery', objectId];
      const range = IDBKeyRange.bound([...prefix, 0, 0], [...prefix, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]);
      const request = tx.objectStore('metadata').index('objectVersion').openCursor(range, 'prev');
      request.onsuccess = () => done((request.result?.value as CacheMetadata | undefined) ?? null);
    }, this.trackFor(auth));
    this.check(auth);
    return current ? this.read(current.header, classSessionId) : null;
  }
}
