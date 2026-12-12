import { CaptureError, manifestSha256, matchesReceipt, sha256 } from './ports';
import type { Ancestry, CaptureSchemas, CaptureTransport, Lease, PendingChunk, Receipt, RecordingCachePort, RecordingLease, RecordingReader } from './ports';
import { readCheckpoint, verifiedPcm } from './checkpoint';

type EncryptedStorage = { reader: RecordingReader; writer?: RecordingLease; acknowledged?: (receipt: Receipt) => void };

export interface CaptureState {
  version: 1;
  lease: Lease;
  generation: number;
  phase: 'ready' | 'recording' | 'paused' | 'stopped' | 'recovery';
  nextSeq: number;
  nextSample: number;
  pending: PendingChunk[];
  cleanup: Receipt[];
  unresolvedCommands: NonNullable<CaptureState['command']>[];
  command?: { action: 'renew' | 'pause' | 'resume' | 'stop'; key: string; body: CaptureSchemas['CaptureCommand'] | CaptureSchemas['CaptureStop'] };
}

/** One serialized writer. Restoring state never starts a microphone or renews a lease. */
export class CaptureRuntime {
  private state: CaptureState | null = null;
  private tail = Promise.resolve();
  private uploads = Promise.resolve();
  private recoveryToken: string | undefined;
  private queuedBytes = 0;
  private readonly ancestry: Ancestry;
  // Short live upload queue. Old ciphertext is never decrypted with the write-only key.
  private live = new Map<number, { bytes: Uint8Array<ArrayBuffer>; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly transport: CaptureTransport, private readonly cache: RecordingCachePort | EncryptedStorage,
    ancestry: Ancestry, private readonly maxPendingBytes: number) {
    if (!Number.isSafeInteger(maxPendingBytes) || maxPendingBytes < 32000) throw new CaptureError('INVALID_CAPACITY');
    this.ancestry = structuredClone(ancestry);
  }

  snapshot(): CaptureState | null { return this.state ? structuredClone(this.state) : null; }
  pendingCount(): number { return this.state?.pending.length ?? 0; }

  private forget(seq: number) {
    const item = this.live.get(seq);
    if (item) { clearTimeout(item.timer); item.bytes.fill(0); this.live.delete(seq); }
  }

  clearLiveAudio(): void { for (const seq of this.live.keys()) this.forget(seq); }

  /** The session has joined the automatic sender and input flush. The other reader already committed the IDB change. */
  reconcileRecording(receipt: Receipt | null): void {
    const state = this.current();
    if (!('reader' in this.cache) || !['paused', 'stopped'].includes(state.phase)) throw new CaptureError('BUSY');
    if (receipt) {
      const chunk = state.pending.find(item => item.descriptor.seq === receipt.descriptor.seq);
      if (!chunk || !matchesReceipt(chunk.descriptor, receipt)) throw new CaptureError('INVALID_DURABLE_ACK');
      this.forget(chunk.descriptor.seq);
      this.state = { ...state, pending: state.pending.filter(item => item !== chunk) };
    } else {
      this.clearLiveAudio();
      this.state = { ...state, pending: [] };
    }
    this.recoveryToken = undefined;
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.tail.then(action);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private current(): CaptureState {
    if (!this.state) throw new CaptureError('CAPTURE_NOT_PREPARED');
    return this.state;
  }

  private async persist(state: CaptureState): Promise<void> {
    const next = { ...state, generation: state.generation + 1 };
    // Only append can publish an encrypted checkpoint. Recovery, pause and ACK need no write key.
    if (!('reader' in this.cache)) await this.cache.saveCaptureState(next.lease.class_session_id, next.lease.capture_epoch_id,
      new TextEncoder().encode(JSON.stringify(next)), this.ancestry, next.lease.fence_token, next.generation);
    this.state = next;
  }

  /** Call after explicit acquisition and the PR-05a recording-key unlock. A cache write proves readiness. */
  prepare(lease: Lease): Promise<void> {
    const ownedLease = structuredClone(lease);
    return this.serial(async () => {
      if (this.state?.pending.length) throw new CaptureError('RECOVERY_REQUIRED');
      if (ownedLease.class_session_id !== this.ancestry.classSessionId) throw new CaptureError('SCOPE_MISMATCH');
      await this.persist({ version: 1, lease: ownedLease, generation: 0, phase: 'ready', nextSeq: 0, nextSample: 0,
        pending: [], cleanup: [], unresolvedCommands: [] });
    });
  }

  restore(classroom: string, epoch: string): Promise<boolean> {
    return this.serial(async () => {
      if (this.state) throw new CaptureError('CAPTURE_ALREADY_PREPARED');
      if ('reader' in this.cache) {
        if (classroom !== this.ancestry.classSessionId) throw new CaptureError('SCOPE_MISMATCH');
        this.state = await readCheckpoint(this.cache.reader, classroom, epoch);
        this.recoveryToken = undefined;
        return true;
      }
      const bytes = await this.cache.readCaptureState(classroom, epoch);
      if (!bytes) return false;
      let state: CaptureState;
      try { state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as CaptureState; }
      catch { throw new CaptureError('INVALID_CAPTURE_STATE'); }
      if (!state || typeof state !== 'object') throw new CaptureError('INVALID_CAPTURE_STATE');
      if (state.unresolvedCommands === undefined) state.unresolvedCommands = [];
      if (!Array.isArray(state.unresolvedCommands)) throw new CaptureError('INVALID_CAPTURE_STATE');
      if (state.version !== 1 || state.lease?.class_session_id !== classroom || state.lease.capture_epoch_id !== epoch
        || classroom !== this.ancestry.classSessionId || !Number.isSafeInteger(state.generation) || state.generation < 1
        || !Number.isSafeInteger(state.nextSeq) || state.nextSeq < 0 || !Number.isSafeInteger(state.nextSample) || state.nextSample < 0
        || !Array.isArray(state.cleanup) || !Array.isArray(state.pending) || state.pending.some(chunk => chunk.descriptor.class_session_id !== classroom
          || chunk.descriptor.capture_epoch_id !== epoch || chunk.descriptor.seq >= state.nextSeq
          || chunk.descriptor.end_sample > state.nextSample || !Number.isSafeInteger(chunk.descriptor.byte_length)
          || chunk.descriptor.byte_length < 2 || chunk.descriptor.byte_length > 32000)) throw new CaptureError('INVALID_CAPTURE_STATE');
      this.state = { ...state, phase: 'recovery' };
      this.recoveryToken = undefined;
      return true;
    });
  }

  start(): Promise<void> {
    return this.serial(async () => {
      const state = this.current();
      if (state.phase !== 'ready' || Date.parse(state.lease.expires_at) <= Date.now()) throw new CaptureError('LEASE_REQUIRED');
      await this.persist({ ...state, phase: 'recording' });
    });
  }

  /** Worklet adapter supplies at most one second of mono 16 kHz PCM16, including the final short tail. */
  append(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (this.queuedBytes + bytes.length > this.maxPendingBytes) return Promise.reject(new CaptureError('CAPACITY_EXCEEDED'));
    const copy = bytes.slice();
    this.queuedBytes += copy.length;
    return this.serial(async () => {
      const state = this.current();
      if (state.phase !== 'recording') throw new CaptureError('CAPTURE_NOT_RECORDING');
      if (!copy.length || copy.length > 32000 || copy.length % 2) throw new CaptureError('INVALID_PCM');
      if (state.pending.reduce((sum, item) => sum + item.descriptor.byte_length, 0) + copy.length > this.maxPendingBytes)
        throw new CaptureError('CAPACITY_EXCEEDED');
      const descriptor = { class_session_id: state.lease.class_session_id, capture_epoch_id: state.lease.capture_epoch_id,
        seq: state.nextSeq, start_sample: state.nextSample, end_sample: state.nextSample + copy.length / 2,
        byte_length: copy.length, sha256: await sha256(copy), encoding: 'pcm_s16le' as const, sample_rate: 16000 as const, channels: 1 as const };
      const chunk = { descriptor, chunkId: crypto.randomUUID(), prepareKey: crypto.randomUUID(), putKey: crypto.randomUUID() };
      const progress = { ...state, nextSeq: state.nextSeq + 1, nextSample: descriptor.end_sample, pending: [...state.pending, chunk] };
      if ('reader' in this.cache) {
        const { writer } = this.cache;
        if (!writer?.recordingWritable(descriptor.class_session_id, descriptor.capture_epoch_id)) throw new CaptureError('LEASE_REQUIRED');
        const next = { ...progress, generation: state.generation + 1 };
        const encoded = new TextEncoder().encode(JSON.stringify(next));
        try { await writer.putRecordingWithState(descriptor, copy, this.ancestry, state.lease.fence_token, encoded, next.generation); }
        finally { encoded.fill(0); }
        this.state = next;
        if (writer.recordingWritable(descriptor.class_session_id, descriptor.capture_epoch_id)) {
          // Retain at most one network timeout of new PCM, independently of the 30-minute read grant.
          this.forget(descriptor.seq - 15);
          this.live.set(descriptor.seq, { bytes: copy, timer: setTimeout(() => this.forget(descriptor.seq), 15_000) });
        }
        return;
      }
      // A crash between these writes leaves an explicit missing-local-chunk recovery record.
      await this.persist(progress);
      await this.cache.putRecording(descriptor, copy, this.ancestry, state.lease.fence_token);
    }).finally(() => { this.queuedBytes -= copy.length; });
  }

  /** At most `limit` chunks per call. One upload runs at a time, and recording goes on while the network is slow. */
  uploadPending(limit = Infinity, beforeSend?: () => void): Promise<void> {
    const result = this.uploads.then(async () => {
      const batch = await this.serial(async () => {
        await this.cleanup();
        const { pending, lease } = this.current();
        const writer = 'reader' in this.cache ? this.cache.writer : undefined;
        // Retry staged predecessors in order while readable. Only a locked backlog may yield to live input.
        if (limit === 1 && this.live.size && writer && !writer.recordingReadable(lease.class_session_id, lease.capture_epoch_id)) {
          const fresh = pending.find(item => this.live.has(item.descriptor.seq));
          if (fresh) return [fresh];
        }
        return pending.slice(0, limit);
      });
      for (const chunk of batch) {
        const { bytes, lease, token } = await this.serial(async () => {
          const state = this.current();
          if (['recovery', 'stopped'].includes(state.phase) && !this.recoveryToken) throw new CaptureError('RECOVERY_AUTHORIZATION_REQUIRED');
          const reader = 'reader' in this.cache ? this.cache.reader : this.cache;
          const writer = 'reader' in this.cache ? this.cache.writer : undefined;
          const d = chunk.descriptor;
          if (writer && !writer.recordingUploadAllowed(d)) this.forget(d.seq);
          const live = this.live.get(d.seq)?.bytes.slice();
          if (!live && writer && !writer.recordingReadable(d.class_session_id, d.capture_epoch_id)) throw new CaptureError('RECORDING_LOCKED');
          const bytes = await verifiedPcm(live ?? await reader.readRecording(d), d);
          if (live && !writer?.recordingUploadAllowed(d)) { bytes.fill(0); this.forget(d.seq); throw new CaptureError('RECORDING_LOCKED'); }
          return { bytes, lease: state.lease, token: this.recoveryToken };
        });
        let receipt: Receipt;
        try {
          beforeSend?.(); // A read window or upload grant can end during IndexedDB or Web Crypto work.
          receipt = await this.transport.upload(chunk, bytes, lease, token);
        }
        finally { if ('reader' in this.cache) bytes.fill(0); }
        if (!matchesReceipt(chunk.descriptor, receipt)) throw new CaptureError('INVALID_DURABLE_ACK');
        await this.serial(async () => {
          if ('reader' in this.cache) {
            this.forget(chunk.descriptor.seq);
            // The atomic ACK removes just this ciphertext (plus the checkpoint on the very last ACK).
            // If interrupted, replay from the same checkpoint, keys and descriptor.
            await this.cache.reader.acknowledgeRecording(receipt);
            this.state = { ...this.current(), pending: this.current().pending.filter(item => item.descriptor.seq !== chunk.descriptor.seq) };
            this.cache.acknowledged?.(receipt);
            return;
          }
          // First persist the authoritative receipt progress, then let the cache remove confirmed bytes.
          await this.persist({ ...this.current(), pending: this.current().pending.filter(item => item.descriptor.seq !== chunk.descriptor.seq),
            cleanup: [...this.current().cleanup, receipt] });
          await this.cleanup();
        });
      }
    });
    this.uploads = result.then(() => undefined, () => undefined);
    return result;
  }

  private async cleanup(): Promise<void> {
    if ('reader' in this.cache) return;
    for (const receipt of [...this.current().cleanup]) {
      await this.cache.acknowledgeRecording(receipt);
      await this.persist({ ...this.current(), cleanup: this.current().cleanup.filter(item => item.receipt_id !== receipt.receipt_id) });
    }
  }

  private async intent(action: 'renew' | 'pause' | 'resume' | 'stop', body: CaptureSchemas['CaptureCommand'] | CaptureSchemas['CaptureStop']) {
    const state = this.current();
    if (state.command) {
      if (state.command.action === action) return state.command;
      if (!['pause', 'stop'].includes(action)) throw new CaptureError('COMMAND_RESULT_UNKNOWN');
      // Safety actions may supersede an uncertain renew, while retaining its exact key and body for reconciliation.
      await this.persist({ ...state, unresolvedCommands: [...state.unresolvedCommands, state.command], command: undefined });
    }
    const command = { action, key: crypto.randomUUID(), body };
    await this.persist({ ...this.current(), command });
    return command;
  }

  private async halt(phase: 'paused' | 'stopped'): Promise<void> {
    this.state = { ...this.current(), phase };
    await this.persist(this.state);
  }

  /** Stop recording locally only; the caller sends the server command itself (features/classroom.ts). */
  suspend(phase: 'paused' | 'stopped'): Promise<void> {
    return this.serial(async () => { if (this.current().phase !== 'stopped') await this.halt(phase); });
  }

  private commandBody(): CaptureSchemas['CaptureCommand'] {
    const state = this.current();
    return { capture_epoch_id: state.lease.capture_epoch_id, fence_token: state.lease.fence_token,
      last_local_seq: Math.max(0, state.nextSeq - 1), last_sample: state.nextSample, client_monotonic_ms: Math.floor(performance.now()) };
  }

  renew(): Promise<void> {
    return this.serial(async () => {
      const state = this.current();
      if (!['ready', 'recording', 'paused'].includes(state.phase)) throw new CaptureError('LEASE_REQUIRED');
      const intent = await this.intent('renew', this.commandBody());
      const lease = await this.transport.command(state.lease.class_session_id, 'renew', intent.body, intent.key);
      await this.persist({ ...this.current(), lease, command: undefined });
    });
  }

  /** Caller flushes/stops its worklet first, awaiting append promises before pause or stop. */
  pause(): Promise<void> {
    return this.serial(async () => {
      const state = this.current();
      if (!['recording', 'paused'].includes(state.phase)) throw new CaptureError('CAPTURE_NOT_RECORDING');
      await this.halt('paused');
      const intent = await this.intent('pause', this.commandBody());
      // Local input is paused even while offline. Pending chunks keep the server epoch live until they drain.
      await this.persist({ ...this.current(), phase: 'paused' });
      if (this.current().pending.length) return;
      const lease = await this.transport.command(state.lease.class_session_id, 'pause', intent.body, intent.key);
      await this.persist({ ...this.current(), lease, phase: 'paused', command: undefined });
    });
  }

  resume(): Promise<Lease> {
    return this.serial(async () => {
      const state = this.current();
      if (state.phase !== 'paused' || state.pending.length) throw new CaptureError('RECOVERY_REQUIRED');
      if (state.command?.action === 'pause') {
        await this.transport.command(state.lease.class_session_id, 'pause', state.command.body, state.command.key);
        await this.persist({ ...this.current(), command: undefined });
      }
      const intent = await this.intent('resume', this.commandBody());
      const lease = await this.transport.command(state.lease.class_session_id, 'resume', intent.body, intent.key);
      await this.persist({ ...this.current(), phase: 'stopped', command: undefined });
      this.state = null;
      // New epoch needs an explicit recording-key unlock and prepare/start sequence.
      return lease;
    });
  }

  private async manifestHash(): Promise<string> {
    const state = this.current();
    return manifestSha256(state.lease.capture_epoch_id, Math.max(0, state.nextSeq - 1), state.nextSample);
  }

  stop(): Promise<CaptureSchemas['AudioManifest']> {
    return this.serial(async () => {
      const state = this.current();
      await this.halt('stopped');
      // A queued local pause with pending bytes has never reached the server and can be superseded by stop.
      if (state.command?.action === 'pause' && state.pending.length) await this.persist({ ...this.current(), command: undefined });
      const intent = await this.intent('stop', { ...this.commandBody(), manifest_sha256: await this.manifestHash(), known_gaps: [] });
      await this.persist({ ...this.current(), phase: 'stopped' });
      const manifest = await this.transport.stop(state.lease.class_session_id, intent.body as CaptureSchemas['CaptureStop'], intent.key);
      await this.persist({ ...this.current(), phase: 'stopped', command: undefined });
      return manifest;
    });
  }

  /** Each authorization for the same frozen range may issue a fresh short-lived token. */
  authorizeRecovery(key: string = crypto.randomUUID()): Promise<string> {
    return this.serial(async () => {
      const state = this.current();
      if (!['recovery', 'stopped'].includes(state.phase) || state.nextSample === 0) throw new CaptureError('RECOVERY_NOT_REQUIRED');
      if (state.command?.action === 'stop') {
        try {
          await this.transport.stop(state.lease.class_session_id, state.command.body as CaptureSchemas['CaptureStop'], state.command.key);
          await this.persist({ ...this.current(), command: undefined });
        } catch (error) {
          if (!(error instanceof CaptureError) || error.code !== 'STALE_FENCE') throw error;
          // Lease expiry/takeover definitively forbids a new live stop. The same frozen local range can seek recovery.
          await this.persist({ ...this.current(), unresolvedCommands: [...this.current().unresolvedCommands, state.command], command: undefined });
        }
      }
      const grant = await this.transport.recover(state.lease.class_session_id, { capture_epoch_id: state.lease.capture_epoch_id,
        known_last_seq: state.nextSeq - 1, known_last_sample: state.nextSample,
        manifest_sha256: await this.manifestHash(), confirm_retired_epoch: true }, key);
      if (grant.asr_authorized !== false || grant.manifest?.capture_epoch_id !== state.lease.capture_epoch_id
        || !grant.recovery_upload_token || ('reader' in this.cache && (!grant.manifest.sealed
        || grant.manifest.class_session_id !== state.lease.class_session_id || grant.manifest.expected_last_seq !== state.nextSeq - 1)))
        throw new CaptureError('INVALID_RECOVERY_GRANT');
      this.recoveryToken = grant.recovery_upload_token;
      return grant.expires_at;
    });
  }
}
