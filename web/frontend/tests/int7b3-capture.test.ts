import { afterEach, describe, expect, it, vi } from 'vitest';
import { CaptureClient } from '../src/capture/client';
import { CaptureError, manifestSha256, type AuthorizeRecording, type CaptureTransport, type Lease, type PendingChunk, type Receipt, type RecordingLease } from '../src/capture/ports';
import { exportRecording, uploadRecording } from '../src/capture/recovery';
import { CaptureRuntime } from '../src/capture/runtime';
import { createCaptureSession, type CaptureSource } from '../src/capture/session';

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  vi.useRealTimers();
});
const room = crypto.randomUUID();
const pcm = (value = 1) => new Uint8Array(32000).fill(value);
function lease(fence = 1): Lease {
  return { id: crypto.randomUUID(), class_session_id: room, capture_epoch_id: crypto.randomUUID(), fence_token: fence,
    expires_at: new Date(Date.now() + 30_000).toISOString(), renew_after_seconds: 15,
    timeline_offset_ms: 0, sample_rate: 16000, channel_count: 1, encoding: 'pcm_s16le' };
}
function durable({ descriptor }: PendingChunk): Receipt {
  return { descriptor, id: crypto.randomUUID(), state: 'durable', durable_at: new Date().toISOString(),
    asr_submission: 'not_submitted', receipt_id: crypto.randomUUID() };
}
function remote() {
  const upload = vi.fn<CaptureTransport['upload']>(async chunk => durable(chunk));
  const recover = vi.fn<CaptureTransport['recover']>(async (classroom, body) => ({
    asr_authorized: false, recovery_upload_token: 'single-epoch-recovery', expires_at: new Date(Date.now() + 60000).toISOString(),
    manifest: { class_session_id: classroom, capture_epoch_id: body.capture_epoch_id, sealed: true,
      expected_last_seq: body.known_last_seq, durable_ranges: [], missing_ranges: [], unknown_provider_ranges: [], audio_expires_at: null },
  }));
  const transport: CaptureTransport = { upload, recover, acquire: vi.fn(), command: vi.fn(), stop: vi.fn() };
  return { transport, upload, recover };
}

/** Simulates only the capture port. Cache tests cover the actual cipher, clocks and IDB transaction. */
function store() {
  const chunks = new Map<number, Uint8Array<ArrayBuffer>>();
  const state = { writable: false, readable: true, quota: false, checkpoint: null as Uint8Array<ArrayBuffer> | null };
  const cache: RecordingLease = {
    reportDrained: vi.fn(), close: vi.fn(),
    renewRecordingLease: vi.fn(() => { state.writable = true; }),
    endRecordingLease: vi.fn(() => { state.writable = false; }),
    recordingWritable: () => state.writable,
    recordingReadable: () => state.readable,
    recordingUploadAllowed: descriptor => chunks.has(descriptor.seq),
    putRecordingWithState: vi.fn<RecordingLease['putRecordingWithState']>(async (descriptor, bytes, _parents, _fence, checkpoint) => {
      if (state.quota) throw new CaptureError('QUOTA_EXCEEDED');
      chunks.set(descriptor.seq, new Uint8Array(bytes));
      state.checkpoint = new Uint8Array(checkpoint);
    }),
    readCaptureState: async () => state.checkpoint?.slice() ?? null,
    listRecordingSeqs: async () => [...chunks.keys()],
    readRecording: vi.fn<RecordingLease['readRecording']>(async descriptor => {
      if (!state.readable) throw new CaptureError('LOCKED');
      return chunks.get(descriptor.seq)?.slice() ?? null;
    }),
    acknowledgeRecording: vi.fn<RecordingLease['acknowledgeRecording']>(async receipt => {
      chunks.delete(receipt.descriptor.seq);
      if (!chunks.size) state.checkpoint = null;
    }),
  };
  return { cache, chunks, state };
}
async function recorder() {
  const { cache, chunks, state } = store();
  const server = remote();
  const held = lease();
  cache.renewRecordingLease(held);
  const runtime = new CaptureRuntime(server.transport, { reader: cache, writer: cache },
    { classSessionId: room, courseId: crypto.randomUUID(), semesterId: crypto.randomUUID() }, 1_000_000_000);
  cleanup.push(() => runtime.clearLiveAudio());
  await runtime.prepare(held);
  await runtime.start();
  return { ...server, runtime, cache, state, chunks, epoch: held.capture_epoch_id };
}
function input(recording: AuthorizeRecording, stepMs = 60000) {
  const server = remote();
  const audio = { append: (async () => undefined) as Parameters<CaptureSource>[0], opened: 0, closed: 0, draining: Promise.resolve(),
    tail: null as Uint8Array<ArrayBuffer> | null };
  const transcription = { create: vi.fn(), read: vi.fn() };
  const session = createCaptureSession({ transport: server.transport, transcription,
    openSource: async append => {
      audio.opened++; audio.append = append;
      return { failed: () => false, stop: async () => { audio.closed++; await audio.draining; if (audio.tail) await append(audio.tail); } };
    }, recording, stepMs, now: Date.now });
  cleanup.push(session.close);
  return { audio, session, transcription, ...server };
}

describe('INT-7b-3 live recording', () => {
  it('uses memory without local consent and never asks for a recording key', async () => {
    const { cache } = store();
    const authorize = vi.fn(async () => cache);
    const { audio, session } = input(authorize);
    expect(session.start(room, lease(), 'asr')).toBe(true);
    await session.settled(0);
    await audio.append(pcm());
    expect(session.snapshot()?.localRecording).toBe('memory');
    expect(session.memoryPendingChunks()).toBe(1);
    expect(authorize).not.toHaveBeenCalled();
    expect(cache.putRecordingWithState).not.toHaveBeenCalled();
  });

  it('stops waiting for an unlock on account change and ignores a late answer', async () => {
    const { cache } = store();
    let accept!: (cache: RecordingLease) => void;
    const answer = new Promise<RecordingLease>(resolve => { accept = resolve; });
    const authorize = vi.fn<AuthorizeRecording>(async () => answer);
    const { audio, session } = input(authorize);
    session.start(room, lease(), 'asr', true);
    expect(session.snapshot()?.localRecording).toBe('authorizing');
    session.close();
    expect(authorize.mock.calls[0]![1].aborted).toBe(true);
    accept(cache);
    await answer;
    expect(audio.opened).toBe(0);
    expect(cache.renewRecordingLease).not.toHaveBeenCalled();
  });

  it('ends the first write authorization and requires an independent decision after pause', async () => {
    const { cache } = store();
    const authorize = vi.fn<AuthorizeRecording>().mockResolvedValueOnce(cache).mockResolvedValueOnce(null);
    const { session, audio } = input(authorize);
    const first = lease(), second = lease(2);
    session.start(room, first, 'asr', true);
    await session.settled(0);
    await audio.append(pcm());
    expect(session.memoryPendingChunks()).toBe(0);
    expect(session.pause()).toBe(true);
    await session.settled(0);
    expect(cache.endRecordingLease).toHaveBeenCalledWith(room, first.capture_epoch_id);
    expect(session.resume(first)).toBe(false);
    expect(session.resume(second)).toBe(true);
    await session.settled(0);
    await audio.append(pcm());
    expect(authorize.mock.calls.map(([held]) => held.capture_epoch_id)).toEqual([first.capture_epoch_id, second.capture_epoch_id]);
    expect(session.memoryPendingChunks()).toBe(1);
    expect(session.pendingChunks()).toBe(2);
    expect(cache.putRecordingWithState).toHaveBeenCalledTimes(1);
  });

  it('keeps older ciphertext and its exact range on quota failure and stops new input', async () => {
    const { cache, state, chunks } = store();
    const { session, audio, upload } = input(async () => cache, 5);
    upload.mockRejectedValue(new CaptureError('RESULT_UNKNOWN'));
    session.start(room, lease(), 'asr', true);
    await session.settled(0);
    await audio.append(pcm());
    const checkpoint = state.checkpoint;
    state.quota = true;
    await audio.append(pcm(2));
    await session.settled(0);
    expect(audio.closed).toBe(1);
    expect(session.snapshot()).toMatchObject({ localRecording: 'quota', capture: 'failed', lastSample: 16000 });
    expect(state.writable).toBe(false);
    expect(state.checkpoint).toBe(checkpoint);
    expect([...chunks.keys()]).toEqual([0]);
  });

  it('closes on a failed append while renewal hangs, even when worklet close drains that very append', async () => {
    vi.useFakeTimers();
    const { cache, state } = store();
    const { session, audio, transport } = input(async () => cache, 15_000);
    const held = lease();
    let release!: (lease: Lease) => void;
    transport.command = vi.fn(() => new Promise<Lease>(resolve => { release = resolve; }));
    session.start(room, held, 'asr', true);
    await session.settled(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(transport.command).toHaveBeenCalledTimes(1);
    state.quota = true;
    audio.draining = audio.append(pcm());
    await audio.draining;
    await session.settled(0);
    expect(audio.closed).toBe(1);
    expect(state.writable).toBe(false);
    release(held);
    await vi.advanceTimersByTimeAsync(1);
    expect(cache.renewRecordingLease).toHaveBeenCalledTimes(1);
    expect(session.snapshot()).toMatchObject({ localRecording: 'quota', capture: 'failed', lastSample: 0 });
  });

  it('retries the same staged predecessor before newer live audio while ciphertext remains readable', async () => {
    vi.useFakeTimers();
    const r = await recorder();
    await r.runtime.append(pcm());
    r.upload.mockRejectedValueOnce(new CaptureError('RESULT_UNKNOWN'));
    await expect(r.runtime.uploadPending(1)).rejects.toThrow('RESULT_UNKNOWN');
    await vi.advanceTimersByTimeAsync(16_000);
    await r.runtime.append(pcm(2));
    await r.runtime.uploadPending(1);
    expect(r.upload.mock.calls[1]![0]).toEqual(r.upload.mock.calls[0]![0]);
    expect(r.cache.readRecording).toHaveBeenCalledWith(r.upload.mock.calls[0]![0].descriptor);
    expect([...r.chunks.keys()]).toEqual([1]);
    await r.runtime.uploadPending(1);
    expect(r.upload.mock.calls.map(([chunk]) => chunk.descriptor.seq)).toEqual([0, 0, 1]);
    expect(r.state.checkpoint).toBeNull();
  });

  it('uploads live audio after the read deadline without re-reading a locked backlog', async () => {
    vi.useFakeTimers();
    const r = await recorder();
    await r.runtime.append(pcm());
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    r.state.readable = false;
    await r.runtime.append(pcm(2));
    await r.runtime.uploadPending(1);
    expect(r.upload.mock.calls[0]![0].descriptor.seq).toBe(1);
    await expect(r.runtime.uploadPending(1)).rejects.toThrow('RECORDING_LOCKED');
    expect(r.cache.readRecording).not.toHaveBeenCalled();
    expect([...r.chunks.keys()]).toEqual([0]);
    expect(r.state.checkpoint).not.toBeNull();
    r.state.readable = true;
    await expect(uploadRecording(r.transport, r.cache, room, r.epoch)).resolves.toBe(1);
    expect(r.recover.mock.calls[0]![1]).toMatchObject({ known_last_seq: 1, known_last_sample: 32000 });
    expect(r.state.checkpoint).toBeNull();
  });
});

describe('INT-7b-3 same-page recovery', () => {
  it('updates each committed ACK in the locked original queue, including a partial failure, without starting ASR', async () => {
    vi.useFakeTimers();
    const { cache, state } = store();
    const { session, audio, upload, transcription } = input(async () => cache);
    const held = lease(), epoch = held.capture_epoch_id;
    session.start(room, held, 'asr', true);
    await session.settled(0);
    await expect(session.takeRecording(room, epoch)).rejects.toThrow('BUSY');
    await audio.append(pcm());
    await audio.append(pcm(2));
    session.stop();
    await session.settled(0);
    state.readable = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.pendingChunks()).toBe(2);
    expect(upload).not.toHaveBeenCalled();
    const queue = (await session.takeRecording(room, epoch))!;
    await expect(session.takeRecording(room, epoch)).rejects.toThrow('BUSY');
    expect(await session.takeRecording(room, crypto.randomUUID())).toBeUndefined();
    state.readable = true;
    const server = remote();
    server.upload.mockImplementationOnce(async chunk => durable(chunk)).mockRejectedValueOnce(new CaptureError('RESULT_UNKNOWN'));
    await expect(uploadRecording(server.transport, cache, room, epoch, undefined, queue.acknowledged)).rejects.toThrow('RESULT_UNKNOWN');
    expect(session.durableSeqs(epoch)).toEqual([0]);
    expect(session.pendingChunks(room)).toBe(1);
    expect(session.snapshot()?.upload).toBe('uploading');
    const receipt = durable(server.upload.mock.calls[1]![0]);
    expect(() => queue.acknowledged({ ...receipt, descriptor: { ...receipt.descriptor, sha256: '0'.repeat(64) } })).toThrow('INVALID_DURABLE_ACK');
    queue.release();
    expect(() => queue.discarded()).toThrow('STALE_ACCOUNT');
    await vi.advanceTimersByTimeAsync(60_000);
    const next = (await session.takeRecording(room, epoch))!;
    await expect(uploadRecording(server.transport, cache, room, epoch, undefined, next.acknowledged)).resolves.toBe(1);
    next.release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.durableSeqs(epoch)).toEqual([0, 1]);
    expect(session.pendingChunks(room)).toBe(0);
    expect(session.snapshot()?.upload).toBe('durable');
    expect(session.recoveredChunks(room)).toBe(0);
    expect(transcription.create).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(cache.reportDrained).not.toHaveBeenCalled();
  });

  it('waits out a pending automatic send before discard and never sends, transcribes or claims the discarded chunk', async () => {
    vi.useFakeTimers();
    const { cache, chunks } = store();
    const { session, audio, upload, transcription } = input(async () => cache, 50);
    const held = lease(), epoch = held.capture_epoch_id;
    let started!: () => void, finish!: () => void;
    const sent = new Promise<void>(resolve => { started = resolve; });
    const response = new Promise<void>(resolve => { finish = resolve; });
    upload.mockImplementationOnce(async chunk => { started(); await response; return durable(chunk); });
    session.start(room, held, 'asr', true);
    await session.settled(0);
    await audio.append(pcm());
    await audio.append(pcm(2));
    session.stop();
    await session.settled(0);
    await vi.advanceTimersByTimeAsync(50);
    await sent;
    let acquired = false;
    const taking = session.takeRecording(room, epoch).then(queue => { acquired = true; return queue!; });
    await vi.advanceTimersByTimeAsync(100);
    expect(acquired).toBe(false);
    finish();
    const queue = await taking;
    expect([...chunks.keys()]).toEqual([1]);
    await vi.advanceTimersByTimeAsync(100);
    expect(upload).toHaveBeenCalledTimes(1);
    chunks.clear(); // The explicit removal transaction has committed.
    queue.discarded();
    queue.release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(cache.close).toHaveBeenCalled();
    expect(session.pendingChunks()).toBe(0);
    expect(session.durableSeqs(epoch)).toEqual([0]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(cache.reportDrained).not.toHaveBeenCalled();
    expect(transcription.create).not.toHaveBeenCalled();
  });

  it('reports automatic drain once only after the source has delivered its last partial second and the ACK commits', async () => {
    vi.useFakeTimers();
    const { cache, state } = store();
    const { session, audio } = input(async () => cache, 50);
    session.start(room, lease(), 'asr', true);
    await session.settled(0);
    await audio.append(pcm());
    await vi.waitFor(() => expect(session.pendingChunks()).toBe(0));
    expect(cache.reportDrained).not.toHaveBeenCalled();
    let finish!: () => void;
    audio.draining = new Promise<void>(resolve => { finish = resolve; });
    audio.tail = new Uint8Array(514);
    session.stop();
    await vi.advanceTimersByTimeAsync(150);
    expect(cache.reportDrained).not.toHaveBeenCalled();
    finish();
    await session.settled(0);
    expect(state.writable).toBe(false);
    expect(session.pendingChunks()).toBe(1);
    expect(cache.reportDrained).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(cache.reportDrained).toHaveBeenCalledTimes(1));
    expect(session.pendingChunks()).toBe(0);
    expect(state.checkpoint).toBeNull();
    session.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(cache.reportDrained).toHaveBeenCalledTimes(1);
  });

  it('reports automatic retired-epoch recovery without starting a transcription', async () => {
    vi.useFakeTimers();
    const { cache } = store();
    const { session, audio, upload, transcription } = input(async () => cache, 50);
    upload.mockRejectedValueOnce(new CaptureError('STALE_FENCE'));
    session.start(room, lease(), 'asr', true);
    await session.settled(0);
    await audio.append(pcm());
    session.stop();
    await session.settled(0);
    await vi.waitFor(() => expect(cache.reportDrained).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1000);
    expect(upload.mock.calls.map(call => call[3])).toEqual([undefined, 'single-epoch-recovery']);
    expect(session.recoveredChunks(room)).toBe(1);
    expect(transcription.create).not.toHaveBeenCalled();
    expect(session.pendingChunks()).toBe(0);
  });
});

describe('INT-7b-3 explicit recovery', () => {
  it('renews before short grants expire despite device clock skew, preserving both the scope and all keys', async () => {
    vi.useFakeTimers();
    const r = await recorder();
    for (let seq = 0; seq < 5; seq++) await r.runtime.append(pcm(seq));
    const pending = r.runtime.snapshot()!.pending;
    const offset = 3 * 60 * 60_000;
    const issue = r.recover.getMockImplementation()!;
    let grants = 0;
    r.recover.mockImplementation(async (...args) => ({ ...await issue(...args),
      recovery_upload_token: `short-${++grants}`, expires_at: new Date(Date.now() + offset + 30_000).toISOString() }));
    r.upload.mockImplementation(async chunk => {
      vi.advanceTimersByTime(11_000);
      return durable(chunk);
    });
    await expect(uploadRecording(r.transport, r.cache, room, r.epoch, () => offset)).resolves.toBe(5);
    expect(r.recover.mock.calls).toHaveLength(3);
    for (const call of r.recover.mock.calls) expect(call).toEqual(r.recover.mock.calls[0]);
    expect(r.upload.mock.calls.map(call => call[0])).toEqual(pending);
    expect(r.upload.mock.calls.map(call => call[3])).toEqual(['short-1', 'short-1', 'short-2', 'short-2', 'short-3']);
    expect(r.state.checkpoint).toBeNull();
  });

  it.each(['refused', 'expired', 'locked'] as const)('stops a %s recovery without replaying or removing unconfirmed chunks', async reason => {
    vi.useFakeTimers();
    const r = await recorder();
    await r.runtime.append(pcm());
    await r.runtime.append(pcm(2));
    r.recover.mockImplementationOnce(r.recover.getMockImplementation()!).mockRejectedValueOnce(new CaptureError('FORBIDDEN'));
    r.upload.mockImplementation(async chunk => {
      vi.advanceTimersByTime(reason === 'expired' ? 60_000 : 52_000);
      if (reason === 'locked') r.state.readable = false;
      return durable(chunk);
    });
    const expected = { refused: 'FORBIDDEN', expired: 'RECOVERY_AUTHORIZATION_EXPIRED', locked: 'RECORDING_LOCKED' };
    await expect(uploadRecording(r.transport, r.cache, room, r.epoch)).rejects.toThrow(expected[reason]);
    expect(r.recover).toHaveBeenCalledTimes(reason === 'refused' ? 2 : 1);
    expect(r.upload).toHaveBeenCalledTimes(1);
    expect([...r.chunks.keys()]).toEqual([1]);
    expect(r.state.checkpoint).not.toBeNull();
  });

  it('checks the deadline again after a slow local read before sending plaintext', async () => {
    vi.useFakeTimers();
    const r = await recorder();
    await r.runtime.append(pcm());
    vi.mocked(r.cache.readRecording).mockImplementationOnce(async () => {
      vi.advanceTimersByTime(60_000);
      return pcm();
    });
    await expect(uploadRecording(r.transport, r.cache, room, r.epoch)).rejects.toThrow('RECOVERY_AUTHORIZATION_EXPIRED');
    expect(r.recover).toHaveBeenCalledTimes(1);
    expect(r.upload).not.toHaveBeenCalled();
    expect([...r.chunks.keys()]).toEqual([0]);
  });

  it('requires a retired epoch, preserves retry keys and ignores an incorrect ACK after reload', async () => {
    const r = await recorder();
    await r.runtime.append(pcm());
    await r.runtime.append(new Uint8Array(514));
    const retry = r.runtime.snapshot()!.pending[1]!;
    r.runtime.clearLiveAudio();
    const recover = () => uploadRecording(r.transport, r.cache, room, r.epoch);
    r.recover.mockRejectedValueOnce(new CaptureError('LEASE_CONFLICT'));
    await expect(recover()).rejects.toThrow('LEASE_CONFLICT');
    expect(r.upload).not.toHaveBeenCalled();
    r.upload.mockImplementationOnce(async chunk => durable(chunk)).mockRejectedValueOnce(new CaptureError('RESULT_UNKNOWN'));
    await expect(recover()).rejects.toThrow('RESULT_UNKNOWN');
    expect([...r.chunks.keys()]).toEqual([1]);
    r.upload.mockResolvedValueOnce({ ...durable(retry), descriptor: { ...retry.descriptor, sha256: 'a'.repeat(64) } });
    await expect(recover()).rejects.toThrow('INVALID_DURABLE_ACK');
    expect([...r.chunks.keys()]).toEqual([1]);
    await expect(recover()).resolves.toBe(1);
    expect(r.upload.mock.calls.slice(1).map(([chunk]) => chunk)).toEqual([retry, retry, retry]);
    expect(r.upload.mock.calls.every(call => call[3] === 'single-epoch-recovery')).toBe(true);
    expect(r.recover.mock.calls.at(-1)![1]).toEqual({ capture_epoch_id: r.epoch, known_last_seq: 1,
      known_last_sample: 16257, confirm_retired_epoch: true, manifest_sha256: await manifestSha256(r.epoch, 1, 16257) });
    expect(r.state.checkpoint).toBeNull();
    expect(r.transport.acquire).not.toHaveBeenCalled();
    expect(r.transport.command).not.toHaveBeenCalled();
  });

  it('exports verified local PCM in sequence order without deleting, and rejects a wrong scope or corrupt bytes', async () => {
    const r = await recorder();
    await r.runtime.append(pcm(3));
    await r.runtime.append(new Uint8Array([4, 5]));
    const wav = await exportRecording(r.cache, room, r.epoch);
    const bytes = new Uint8Array(await wav.arrayBuffer());
    expect(wav.type).toBe('audio/wav');
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF');
    expect(new DataView(bytes.buffer).getUint32(40, true)).toBe(32002);
    expect([bytes[44], bytes.at(-2), bytes.at(-1)]).toEqual([3, 4, 5]);
    await expect(exportRecording(r.cache, room, crypto.randomUUID())).rejects.toThrow('INVALID_CAPTURE_STATE');
    r.chunks.get(1)![0] = 7;
    await expect(exportRecording(r.cache, room, r.epoch)).rejects.toThrow('LOCAL_CHUNK_CORRUPT');
    expect(r.cache.acknowledgeRecording).not.toHaveBeenCalled();
  });

  it('accepts a matching durable retry response without resending already committed audio', async () => {
    const r = await recorder();
    await r.runtime.append(pcm());
    const chunk = r.runtime.snapshot()!.pending[0]!;
    const receipt = durable(chunk);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(receipt));
    const client = new CaptureClient({ csrf: 'synthetic' }, fetcher, false);
    await expect(client.upload(chunk, pcm(), r.runtime.snapshot()!.lease, 'grant')).resolves.toEqual(receipt);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ method: 'POST', headers: { 'X-Recovery-Upload-Token': 'grant' } });
  });
});
