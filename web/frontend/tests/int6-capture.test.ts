import { afterEach, describe, expect, it, vi } from 'vitest';
import type { components } from '../src/generated/openapi';
import { CaptureError, manifestSha256, type CaptureTransport, type Lease, type PendingChunk } from '../src/capture/ports';
import { createCaptureSession, type CaptureSource } from '../src/capture/session';
import { createTranscription, type TranscriptionPort } from '../src/capture/transcription';

type S = components['schemas'];
const CLASS = 'c0000000-0000-4000-8000-000000000001';
const OTHER = 'c0000000-0000-4000-8000-000000000002';
const second = () => new Uint8Array(32000).fill(7);
const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error(`Timed out: ${what}`);
};

/** The capture rules of the server that this client depends on. */
function server() {
  let epochs = 0;
  const state = {
    time: 0, offline: false, revoked: false, withdrawn: false, lastMonotonic: 0, expires: Infinity, renewals: [] as S['CaptureCommand'][], recoveries: [] as S['RecoveryAuthorization'][],
    uploads: [] as { epoch: string; seq: number; token?: string }[], streams: [] as S['AsrStreamCreate'][],
    live: new Map<string, 'recording' | 'paused' | 'closed'>(), sealed: new Map<string, string>(), hang: null as Promise<void> | null,
  };
  const reach = () => { if (state.offline) throw new CaptureError('RESULT_UNKNOWN'); if (state.revoked) throw new CaptureError('NOT_FOUND'); };
  const lease = (offset = 0): Lease => {
    const id = `e0000000-0000-4000-8000-${String(++epochs).padStart(12, '0')}`;
    for (const key of state.live.keys()) state.live.set(key, 'closed');
    state.live.set(id, 'recording');
    // The server's clock is an hour ahead of this device on purpose.
    return { id: crypto.randomUUID(), class_session_id: CLASS, capture_epoch_id: id, fence_token: epochs, expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      renew_after_seconds: 15, timeline_offset_ms: offset, sample_rate: 16000, channel_count: 1, encoding: 'pcm_s16le' };
  };
  const held = new Map<string, Lease>();
  const transport: CaptureTransport = {
    acquire: async () => { throw new Error('unused'); }, stop: async () => { throw new Error('unused'); },
    async command(_classroom, action, body) {
      reach();
      expect(action).toBe('renew');
      if (state.withdrawn) throw new CaptureError('CONSENT_REQUIRED');
      if (state.live.get(body.capture_epoch_id) === 'closed' || state.time > state.expires) throw new CaptureError('STALE_FENCE');
      // The time of any later command, whatever this one is.
      if (body.client_monotonic_ms < state.lastMonotonic) throw new CaptureError('VALIDATION_FAILED');
      state.lastMonotonic = body.client_monotonic_ms;
      state.expires = state.time + 30_000;
      state.renewals.push(body);
      return held.get(body.capture_epoch_id)!;
    },
    async recover(_classroom, body) {
      reach();
      if (state.live.get(body.capture_epoch_id) !== 'closed') throw new CaptureError('LEASE_CONFLICT');
      const sealed = state.sealed.get(body.capture_epoch_id);
      if (sealed && sealed !== body.manifest_sha256) throw new CaptureError('VALIDATION_FAILED');
      state.recoveries.push(body);
      return { recovery_upload_token: 'token', expires_at: '', asr_authorized: false, manifest: { capture_epoch_id: body.capture_epoch_id } } as unknown as S['RecoveryAuthorizationResult'];
    },
    async upload(chunk: PendingChunk, _bytes, _lease, token) {
      await state.hang;
      reach();
      if (state.withdrawn) throw new CaptureError('CONSENT_REQUIRED');
      const epoch = chunk.descriptor.capture_epoch_id;
      if (state.live.get(epoch) !== 'recording' && !token) throw new CaptureError('LEASE_CONFLICT');
      state.uploads.push({ epoch, seq: chunk.descriptor.seq, token });
      return { id: `${epoch}:${chunk.descriptor.seq}`, descriptor: chunk.descriptor, state: 'durable', durable_at: '2026-12-02T00:00:00Z', receipt_id: crypto.randomUUID(), asr_submission: 'not_submitted' };
    },
  };
  const transcription: TranscriptionPort = {
    async create(_classroom, body) { reach(); state.streams.push(body); return { id: 's', state: 'succeeded', submitted_end_sample: 1e9 } as S['AsrStream']; },
    async read() { throw new Error('unused'); },
  };
  return { state, transport, transcription, grant(offset = 0) { const value = lease(offset); held.set(value.capture_epoch_id, value); return value; } };
}
function rig(pendingCommand: () => number | null = () => null) {
  const remote = server();
  const input = { deliver: (async () => undefined) as (bytes: Uint8Array<ArrayBuffer>) => Promise<void>, tail: null as Uint8Array<ArrayBuffer> | null, opened: 0, closed: 0, broken: false };
  const openSource: CaptureSource = async append => {
    input.opened++; input.broken = false;
    input.deliver = append;
    return { failed: () => input.broken, async stop() { input.closed++; if (input.tail) { await append(input.tail); input.tail = null; } } };
  };
  const gone: string[] = [];
  const session = createCaptureSession({ onGone: classId => { gone.push(classId); }, transport: remote.transport, transcription: remote.transcription, openSource, pendingCommandTime: pendingCommand, now: () => remote.state.time, stepMs: 1 });
  open.push(session);
  return { ...remote, input, session, gone };
}
const open: { close(): void }[] = [];
afterEach(() => { open.splice(0).forEach(item => item.close()); });

describe('INT-6 capture session', () => {
  it('records, confirms and renews; a pause reports the range including the last partial second', async () => {
    const r = rig();
    const lease = r.grant(5000);
    expect(r.session.start(CLASS, lease, 'asr-1')).toBe(true);
    expect(r.session.start(OTHER, lease, 'asr-1')).toBe(false);
    await until(() => r.input.opened === 1, 'input');
    await r.input.deliver(second()); await r.input.deliver(second());
    await until(() => r.session.pendingChunks(CLASS) === 0 && r.state.uploads.length === 2, 'uploads');
    expect(r.session.snapshot()).toMatchObject({ active: true, capture: 'recording', upload: 'durable', lastSeq: 1, lastSample: 32000 });
    expect(r.session.timelineOffsetMs()).toBe(5000);
    expect(r.state.renewals).toHaveLength(0);
    // Half of the lease has passed on this device, whatever the server's clock says.
    r.state.time = 15_000;
    await until(() => r.state.renewals.length === 1, 'renewal');
    r.state.time = 16_000;
    r.input.tail = new Uint8Array(1000);
    expect(r.session.pause()).toBe(true);
    await r.session.settled();
    expect(r.session.snapshot()).toMatchObject({ active: true, capture: 'paused', lastSeq: 2, lastSample: 32500 });
    expect(r.state.uploads).toHaveLength(3);
    r.state.time = 30_000;
    await until(() => r.state.renewals.length === 2, 'renewal while paused');
    expect(r.state.renewals[1]).toMatchObject({ client_monotonic_ms: 30_000, last_local_seq: 2, last_sample: 32500 });
  });

  it('a pause much longer than the lease can still be resumed', async () => {
    let command: number | null = null;
    const r = rig(() => command);
    r.state.expires = 30_000;
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    r.session.pause();
    await r.session.settled();
    // The pause states 4 s. A renewal sent before its answer arrives states no later time.
    r.state.time = 4000; command = 4000;
    r.state.time = 16_000;
    await until(() => r.state.renewals.length === 1, 'renewal beside the pause');
    expect(r.state.renewals[0]!.client_monotonic_ms).toBe(4000);
    command = null;
    for (let n = 2; n < 8; n++) { r.state.time += 16_000; await until(() => r.state.renewals.length === n, `renewal ${n}`); }
    expect(r.session.snapshot()).toMatchObject({ active: true, capture: 'paused', leaseLost: false });
    expect(r.session.resume(r.grant())).toBe(true);
  });

  it('stops for good once the server no longer accepts the consent, and starts again only under a new one', async () => {
    const r = rig();
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    await r.input.deliver(second());
    await until(() => r.state.streams.length === 1, 'transcription');
    r.state.withdrawn = true;
    await r.input.deliver(second());
    await until(() => r.session.snapshot()!.consentWithdrawn, 'withdrawn');
    await r.session.settled();
    expect(r.input.closed).toBe(1);
    expect(r.session.snapshot()).toMatchObject({ active: false, leaseLost: true, classroomRevoked: false });
    expect(r.session.pendingChunks()).toBe(0);
    // All that was confirmed is transcribed.
    expect(r.session.transcriptionBlocked(CLASS)).toBeNull();
    r.state.withdrawn = false; r.state.time = 60_000;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect([r.state.uploads.length, r.state.streams.length, r.state.renewals.length, r.state.recoveries.length]).toEqual([1, 1, 0, 0]);
    expect(r.session.start(CLASS, r.grant(), 'asr-2')).toBe(true);
    expect(r.session.snapshot()).toMatchObject({ active: true, consentWithdrawn: false });
  });

  it('confirmed audio that the withdrawn consent leaves without a transcript stays known', async () => {
    const r = rig(() => 1);
    const create = vi.spyOn(r.transcription, 'create').mockRejectedValue(new CaptureError('RESULT_UNKNOWN'));
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    await r.input.deliver(second());
    await until(() => create.mock.calls.length > 0, 'transcription asked for');
    r.state.withdrawn = true; r.state.time = 16_000;
    await until(() => r.session.snapshot()!.consentWithdrawn, 'withdrawn');
    expect(r.session.transcriptionBlocked(CLASS)).toBe('CONSENT_REQUIRED');
    r.session.retryTranscription(CLASS, 'CONSENT_REQUIRED');
    expect(r.session.transcriptionBlocked(CLASS)).toBe('CONSENT_REQUIRED');
  });

  it('INT fix: a live epoch stopped for another reason is the one offered for retry, not the abandoned one', async () => {
    const r = rig(() => 1);
    const create = vi.spyOn(r.transcription, 'create').mockRejectedValue(new CaptureError('RESULT_UNKNOWN'));
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    await r.input.deliver(second());
    await until(() => create.mock.calls.length > 0, 'transcription asked for');
    r.state.withdrawn = true; r.state.time = 16_000;
    await until(() => r.session.snapshot()!.consentWithdrawn, 'withdrawn');
    expect(r.session.transcriptionBlocked(CLASS)).toBe('CONSENT_REQUIRED');
    // Started again under a new consent; this epoch's transcription is refused for its quota.
    r.state.withdrawn = false;
    create.mockRejectedValue(new CaptureError('QUOTA_EXCEEDED'));
    const asked = create.mock.calls.length;
    expect(r.session.start(CLASS, r.grant(), 'asr-2')).toBe(true);
    await until(() => r.input.opened === 2, 'second input');
    await r.input.deliver(second());
    await until(() => r.session.transcriptionBlocked(CLASS) === 'QUOTA_EXCEEDED', 'the live reason');
    create.mockResolvedValue({ id: 's', state: 'succeeded', submitted_end_sample: 1e9 } as S['AsrStream']);
    const before = create.mock.calls.length;
    expect(before).toBeGreaterThan(asked);
    r.session.retryTranscription(CLASS, 'QUOTA_EXCEEDED');
    await until(() => create.mock.calls.length > before, 'retried');
    // The abandoned epoch's audio still explains itself once nothing live is stopped.
    await until(() => r.session.transcriptionBlocked(CLASS) === 'CONSENT_REQUIRED', 'abandoned reason again');
  });

  it('INT fix: a later epoch stopped for its quota is offered for retry before an earlier refused consent', async () => {
    const r = rig();
    const create = vi.spyOn(r.transcription, 'create').mockRejectedValue(new CaptureError('CONSENT_REQUIRED'));
    const first = r.grant();
    r.session.start(CLASS, first, 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    await r.input.deliver(second());
    await until(() => r.session.transcriptionBlocked(CLASS) === 'CONSENT_REQUIRED', 'consent refused');
    r.session.pause();
    await r.session.settled();
    r.state.live.set(first.capture_epoch_id, 'paused');
    create.mockRejectedValue(new CaptureError('QUOTA_EXCEEDED'));
    expect(r.session.resume(r.grant(1000))).toBe(true);
    await until(() => r.input.opened === 2, 'second input');
    await r.input.deliver(second());
    await until(() => r.session.transcriptionBlocked(CLASS) === 'QUOTA_EXCEEDED', 'the retryable reason');
    create.mockResolvedValue({ id: 's', state: 'succeeded', submitted_end_sample: 1e9 } as S['AsrStream']);
    const before = create.mock.calls.length;
    r.session.retryTranscription(CLASS, 'QUOTA_EXCEEDED');
    await until(() => create.mock.calls.length > before, 'retried');
  });

  it('a renewal, too, ends capture when it is the first to hear that the consent is gone', async () => {
    const r = rig(() => 1);
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    r.state.withdrawn = true; r.state.time = 16_000;
    await until(() => r.session.snapshot()!.consentWithdrawn, 'withdrawn');
    expect(r.session.snapshot()!.active).toBe(false);
  });

  it('a resumed class continues in a new epoch while the earlier one finishes by recovery', async () => {
    const r = rig();
    const first = r.grant();
    r.session.start(CLASS, first, 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    r.state.offline = true;
    await r.input.deliver(second());
    r.session.pause();
    await r.session.settled();
    expect(r.session.pendingChunks(CLASS)).toBe(1);
    r.state.live.set(first.capture_epoch_id, 'paused');
    r.state.offline = false;
    r.state.time += 10_000;
    await new Promise(resolve => setTimeout(resolve, 30));
    // The paused epoch takes neither audio nor a recovery request.
    expect(r.state.uploads).toHaveLength(0);
    const next = r.grant(1000);
    expect(r.session.resume(next)).toBe(true);
    r.state.time += 10_000;
    await until(() => r.state.uploads.some(item => item.epoch === first.capture_epoch_id && item.token === 'token'), 'recovered upload');
    expect(r.state.recoveries[0]).toMatchObject({ capture_epoch_id: first.capture_epoch_id, known_last_seq: 0, known_last_sample: 16000, manifest_sha256: await manifestSha256(first.capture_epoch_id, 0, 16000) });
    // What was uploaded by recovery is stored. Transcribing it is a decision of the user.
    const streams = () => r.state.streams.filter(item => item.capture_epoch_id === first.capture_epoch_id);
    await until(() => r.session.recoveredChunks(CLASS) === 1, 'recovered chunk');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(streams()).toEqual([]);
    expect(r.session.transcriptionWaiting(CLASS)).toBe(false);
    r.session.submitRecovered(CLASS);
    expect(r.session.recoveredChunks(CLASS)).toBe(0);
    await until(() => streams().length === 1, 'recovered audio transcribed');
    expect(streams()[0]).toMatchObject({ mode: 'catch_up', source_chunk_ids: [`${first.capture_epoch_id}:0`] });
    await until(() => r.input.opened === 2, 'second input');
    await r.input.deliver(second());
    await until(() => r.state.uploads.some(item => item.epoch === next.capture_epoch_id), 'upload in the new epoch');
    expect(r.session.snapshot()).toMatchObject({ captureEpochId: next.capture_epoch_id, lastSample: 16000, active: true });
  });

  it('keeps recording while an upload hangs or the network is gone, and never ends the lease by itself', async () => {
    const r = rig();
    let release = () => {};
    r.state.hang = new Promise(resolve => { release = resolve; });
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    for (let i = 0; i < 5; i++) await r.input.deliver(second());
    await until(() => r.session.snapshot()!.lastSample === 80_000, 'recorded behind the hanging upload');
    r.state.offline = true; r.state.hang = null; release();
    r.state.time = 120_000;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(r.session.snapshot()).toMatchObject({ active: true, leaseLost: false, upload: 'uploading' });
    r.state.offline = false; r.state.time += 10_000;
    await until(() => r.session.pendingChunks() === 0, 'drained');
    expect(r.state.uploads.map(item => item.seq)).toEqual([0, 1, 2, 3, 4]);
  });

  it('a refused renewal ends capture, unless a command of this page explains it', async () => {
    let pending: number | null = 0;
    const r = rig(() => pending);
    const lease = r.grant();
    r.session.start(CLASS, lease, 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    r.state.live.set(lease.capture_epoch_id, 'closed');
    r.state.time = 20_000;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(r.session.snapshot()!.leaseLost).toBe(false);
    pending = null;
    await until(() => r.session.snapshot()!.leaseLost, 'lease lost');
    await r.session.settled();
    expect(r.session.snapshot()).toMatchObject({ active: false, capture: 'failed', classroomRevoked: false });
    expect(r.input.closed).toBe(1);
  });

  it('a revoked class sends nothing more and its audio no longer counts as local work', async () => {
    const r = rig();
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    r.state.offline = true;
    await r.input.deliver(second());
    await until(() => r.session.pendingChunks() === 1, 'recorded');
    r.session.revoke(CLASS);
    await r.session.settled();
    r.state.offline = false; r.state.time += 60_000;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(r.state.uploads).toHaveLength(0);
    expect(r.session.pendingChunks()).toBe(0);
    expect(r.session.snapshot()).toMatchObject({ active: false, classroomRevoked: true });
  });

  it('tells the page when an upload is the first to learn that the class is gone, and shows it again if it is not', async () => {
    const r = rig();
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    r.state.revoked = true;
    await r.input.deliver(second());
    await until(() => r.gone.length > 0, 'told');
    expect(r.gone[0]).toBe(CLASS);
    expect(r.session.snapshot()).toMatchObject({ active: false, leaseLost: true, classroomRevoked: true });
    r.session.readable(OTHER);
    expect(r.session.snapshot()!.classroomRevoked).toBe(true);
    r.session.readable(CLASS);
    expect(r.session.snapshot()).toMatchObject({ active: false, leaseLost: true, classroomRevoked: false });
  });

  it('an input that fails stops recording without ending the class, and pausing allows an explicit resume', async () => {
    const r = rig();
    r.session.start(CLASS, r.grant(), 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    r.input.broken = true;
    await until(() => r.session.snapshot()!.capture === 'failed', 'failure shown');
    expect(r.session.snapshot()!.active).toBe(true);
    expect(r.session.pause()).toBe(true);
    expect(r.session.snapshot()!.capture).toBe('paused');
    expect(r.session.resume(r.grant())).toBe(true);
    await until(() => r.input.opened === 2, 'input again');
    expect(r.session.snapshot()!.capture).toBe('recording');
  });

  it('retains input loss after a completed epoch leaves the queue, until revoke or sign-out', async () => {
    const r = rig();
    const first = r.grant();
    r.session.start(CLASS, first, 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    await r.input.deliver(second());
    await until(() => r.session.snapshot()?.asr === 'succeeded', 'durable and transcribed');
    expect(r.session.durableSeqs(first.capture_epoch_id)).toEqual([0]);
    r.input.broken = true;
    await until(() => r.session.snapshot()?.capture === 'failed', 'input interrupted');
    expect(r.session.pause()).toBe(true);
    await r.session.settled();
    expect(r.session.resume(r.grant())).toBe(true);
    await until(() => r.session.durableSeqs(first.capture_epoch_id).length === 0, 'old epoch pruned');
    const expected = [{ captureEpochId: first.capture_epoch_id, reason: 'source', lastSample: 16000, gapSamples: null }];
    expect(r.session.snapshot()?.interruptions).toEqual(expected);
    r.session.snapshot()!.interruptions[0].lastSample = 0;
    expect(r.session.snapshot()?.interruptions).toEqual(expected);
    r.session.stop();
    await r.session.settled();
    r.session.start(OTHER, { ...r.grant(), class_session_id: OTHER }, 'asr-1');
    expect(r.session.snapshot()?.interruptions).toEqual([]);
    expect(r.session.interruptedEpochs(CLASS)).toBe(1);
    r.session.revoke(CLASS);
    expect(r.session.interruptedEpochs(CLASS)).toBe(0);
    await until(() => r.input.opened === 3, 'other classroom input');
    r.input.broken = true;
    await until(() => r.session.interruptedEpochs(OTHER) === 1, 'other classroom input interrupted');
    r.session.close();
    expect(r.session.interruptedEpochs(OTHER)).toBe(0);
  });

  it('audio of an earlier class keeps counting after another class starts', async () => {
    const r = rig();
    const lease = r.grant();
    r.session.start(CLASS, lease, 'asr-1');
    await until(() => r.input.opened === 1, 'input');
    r.state.offline = true;
    await r.input.deliver(second());
    r.session.stop();
    await r.session.settled();
    r.session.start(OTHER, { ...r.grant(), class_session_id: OTHER }, 'asr-1');
    expect(r.session.pendingChunks(CLASS)).toBe(1);
    expect(r.session.pendingChunks(OTHER)).toBe(0);
    expect(r.session.snapshot()!.upload).toBe('pending');
  });
});

describe('INT-6 transcription windows', () => {
  const scope = { classroom: CLASS, epoch: 'e', fence: 1, consent: 'asr-1' };
  const stream = (value: Partial<S['AsrStream']>) => ({ id: 's1', state: 'streaming', submitted_end_sample: 0, ...value }) as S['AsrStream'];
  const chunk = (n: number) => ({ id: `chunk-${n}`, startSample: n * 16000, endSample: (n + 1) * 16000 });

  it('opens one live window at a time and sends what is left in catch-up windows of at most 20 seconds', async () => {
    let time = 0;
    const replies = [stream({ id: 's1' }), stream({ id: 's2', state: 'succeeded', submitted_end_sample: 25 * 16000 }), stream({ id: 's3', state: 'succeeded', submitted_end_sample: 30 * 16000 })];
    const create = vi.fn(async () => replies.shift()!);
    const read = vi.fn(async () => stream({ state: 'succeeded', submitted_end_sample: 5 * 16000 }));
    const driver = createTranscription({ create, read }, scope, () => time);
    await driver.step(true);
    expect(create).not.toHaveBeenCalled();
    for (let n = 0; n < 30; n++) driver.durable(chunk(n));
    await driver.step(true);
    expect(create).toHaveBeenLastCalledWith(CLASS, { capture_epoch_id: 'e', fence_token: 1, consent_version: 'asr-1', source_chunk_ids: [], mode: 'live' }, expect.any(String));
    time = 5000;
    await driver.step(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(driver.waiting()).toBe(true);
    await driver.step(false);
    const sent = create.mock.calls as unknown as [string, S['AsrStreamCreate'], string][];
    expect(sent[1]![1]).toMatchObject({ mode: 'catch_up', source_chunk_ids: Array.from({ length: 20 }, (_, n) => `chunk-${n + 5}`) });
    expect(driver.done()).toBe(false);
    await driver.step(false);
    expect(sent[2]![1].source_chunk_ids).toEqual(['chunk-25', 'chunk-26', 'chunk-27', 'chunk-28', 'chunk-29']);
    expect(driver.done()).toBe(true);
    expect(driver.waiting()).toBe(false);
    expect(driver.state()).toEqual({ asr: 'succeeded', stopped: null });
  });

  it('needs the page until the server holds the last window, and no longer', async () => {
    const create = vi.fn(async (_class: string, body: S['AsrStreamCreate']) => stream({ id: body.source_chunk_ids[0], state: 'draining' }));
    const driver = createTranscription({ create, read: vi.fn(async id => stream({ id, state: 'succeeded', submitted_end_sample: 20 * 16000 })) }, scope, () => time);
    let time = 0;
    for (let n = 0; n < 25; n++) driver.durable(chunk(n));
    expect(driver.waiting()).toBe(true);
    await driver.step(false);
    // Twenty of the twenty-five seconds are in the first window.
    expect(driver.waiting()).toBe(true);
    time = 5000;
    await driver.step(false);
    await driver.step(false);
    expect(create).toHaveBeenCalledTimes(2);
    expect(driver.waiting()).toBe(false);
    expect(driver.done()).toBe(false);
  });

  it('asks for a window whose reply was lost with the same key and body', async () => {
    let time = 0;
    const create = vi.fn().mockRejectedValueOnce(new CaptureError('RESULT_UNKNOWN')).mockResolvedValueOnce(stream({ state: 'succeeded', submitted_end_sample: 16000 }));
    const driver = createTranscription({ create, read: vi.fn() }, scope, () => time);
    driver.durable(chunk(0));
    await expect(driver.step(true)).rejects.toThrow();
    await driver.step(true);
    expect(create).toHaveBeenCalledTimes(1);
    time = 3000;
    await driver.step(true);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
  });

  it('stops for a reason that asking again cannot change, and waits a minute for a service that is closed', async () => {
    const refused = createTranscription({ create: vi.fn().mockRejectedValue(new CaptureError('QUOTA_EXCEEDED')), read: vi.fn() }, scope, () => 0);
    refused.durable(chunk(0));
    await refused.step(true);
    expect(refused.state()).toEqual({ asr: 'failed', stopped: 'QUOTA_EXCEEDED' });
    let time = 0;
    const create = vi.fn().mockRejectedValue(new CaptureError('SERVICE_DISABLED'));
    const closed = createTranscription({ create, read: vi.fn() }, scope, () => time);
    closed.durable(chunk(0));
    await closed.step(true);
    expect(closed.state().stopped).toBeNull();
    time = 61_000;
    await closed.step(true);
    expect(closed.state().stopped).toBe('SERVICE_DISABLED');
  });

  it('a window with an unknown result and no submitted audio is repeated only when the user says so', async () => {
    let time = 0;
    const create = vi.fn(async () => stream({ state: 'unknown', submitted_end_sample: 0 }));
    const driver = createTranscription({ create, read: vi.fn() }, scope, () => time);
    driver.durable(chunk(0));
    for (let n = 0; n < 4; n++) { time += 5000; await driver.step(n < 2); }
    expect(create).toHaveBeenCalledTimes(1);
    expect(driver.blocked()).toBe('RESULT_UNKNOWN');
    expect([driver.waiting(), driver.done()]).toEqual([false, false]);
    driver.retry();
    expect(driver.blocked()).toBeNull();
    await driver.step(false);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('INT fix E1: approving recovered audio does not resend a window whose result is unknown', async () => {
    let time = 0;
    const create = vi.fn(async () => stream({ state: 'unknown', submitted_end_sample: 0 }));
    const driver = createTranscription({ create, read: vi.fn() }, scope, () => time);
    driver.durable(chunk(0));
    for (let n = 0; n < 4; n++) { time += 5000; await driver.step(n < 2); }
    expect(driver.blocked()).toBe('RESULT_UNKNOWN');
    driver.recovered(chunk(1));
    driver.submitRecovered();
    expect([driver.recoveredCount(), driver.blocked()]).toEqual([0, 'RESULT_UNKNOWN']);
    time += 5000;
    await driver.step(false);
    expect(create).toHaveBeenCalledTimes(1);
    // The duplicate-billing decision is still the user's, and then covers the recovered audio too.
    driver.retry();
    await driver.step(false);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('keeps audio behind a refused window known, and goes on with it when the user asks', async () => {
    let time = 0;
    const create = vi.fn().mockResolvedValueOnce(stream({ state: 'succeeded', submitted_end_sample: 16000 }))
      .mockRejectedValueOnce(new CaptureError('QUOTA_EXCEEDED')).mockResolvedValueOnce(stream({ state: 'succeeded', submitted_end_sample: 32000 }));
    const driver = createTranscription({ create, read: vi.fn() }, scope, () => time);
    driver.durable(chunk(0));
    await driver.step(false);
    expect([driver.blocked(), driver.done()]).toEqual([null, true]);
    driver.durable(chunk(1));
    await driver.step(false);
    expect([driver.blocked(), driver.waiting(), driver.done()]).toEqual(['QUOTA_EXCEEDED', false, false]);
    time = 5000;
    driver.retry();
    await driver.step(false);
    expect([driver.blocked(), driver.done()]).toEqual([null, true]);
  });

  it('stops reading a window the server no longer shows, and keeps reading through a failure that passes', async () => {
    let time = 0;
    const read = vi.fn().mockRejectedValueOnce(new CaptureError('RESULT_UNKNOWN')).mockRejectedValue(new CaptureError('NOT_FOUND'));
    const create = vi.fn(async () => stream({}));
    const driver = createTranscription({ create, read }, scope, () => time);
    driver.durable(chunk(0));
    await driver.step(true);
    time = 3000;
    await expect(driver.step(true)).rejects.toThrow();
    expect(driver.state().stopped).toBeNull();
    for (let n = 0; n < 3; n++) { time += 3000; await driver.step(true); }
    expect(read).toHaveBeenCalledTimes(2);
    expect(driver.state().stopped).toBe('NOT_FOUND');
    expect(driver.waiting()).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('never submits audio of an unknown window again and gives up after three failed ones', async () => {
    let time = 0;
    let end = 0;
    const create = vi.fn(async () => stream({ state: 'unknown', submitted_end_sample: (end += 16000) }));
    const driver = createTranscription({ create, read: vi.fn() }, scope, () => time);
    for (let n = 0; n < 5; n++) driver.durable(chunk(n));
    for (let n = 0; n < 5; n++) { time += 5000; await driver.step(false); }
    expect(create).toHaveBeenCalledTimes(3);
    expect((create.mock.calls as unknown as [string, S['AsrStreamCreate']][]).map(call => call[1].source_chunk_ids[0])).toEqual(['chunk-0', 'chunk-1', 'chunk-2']);
    expect(driver.state().stopped).toBe('PROVIDER_FAILED');
  });
});
