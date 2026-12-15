import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CaptureTransport, Lease } from '../src/capture/ports';
import { createCaptureSession, type InputScope } from '../src/capture/session';
import type { TranscriptionPort } from '../src/capture/transcription';
import { createMicrophoneSource } from '../src/capture/microphone-source';
import { attachPcmWorklet } from '../src/capture/worklet';
import { flowItems } from '../src/domain/flows';

vi.mock('../src/capture/worklet', () => ({ attachPcmWorklet: vi.fn() }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

function fixture(allowBackground?: () => boolean) {
  const host = Object.assign(new EventTarget(), { isSecureContext: true, top: null as EventTarget | null });
  host.top = host;
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const track = Object.assign(new EventTarget(), { kind: 'audio', readyState: 'live', muted: false, enabled: true, stop: vi.fn() });
  const stream = Object.assign(new EventTarget(), { getTracks: () => [track] }) as unknown as MediaStream;
  const getUserMedia = vi.fn(async () => stream);
  const activation = { isActive: true };
  const close = vi.fn(async () => undefined);
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const analyser = { fftSize: 0, getFloatTimeDomainData: vi.fn((samples: Float32Array) => { samples.fill(.05); }) };
  class Audio extends EventTarget {
    get audioWorklet() { return {}; }
    state = 'running';
    async resume() {}
    close = close;
    createMediaStreamSource = vi.fn(() => source);
    createAnalyser = vi.fn(() => analyser);
  }
  vi.stubGlobal('window', host);
  vi.stubGlobal('document', page);
  vi.stubGlobal('navigator', { userActivation: activation, mediaDevices: { getUserMedia } });
  vi.stubGlobal('AudioContext', Audio);
  const tail = new Uint8Array([1, 2]);
  const stop = vi.fn(async () => undefined);
  vi.mocked(attachPcmWorklet).mockImplementation(async (_context, _node, append) => ({
    status: () => ({ failed: false, bufferedBytes: 0, disconnected: false }),
    async stop() { await stop(); await append(tail); },
  }));
  const epoch = new AbortController();
  const scope: InputScope = { classId: 'room', captureEpochId: 'epoch', fenceToken: 12, signal: epoch.signal, canOpen: () => true };
  const event = { isTrusted: true, type: 'click', currentTarget: {} } as Event;
  let allow!: (event: Event) => void;
  let decline!: () => void;
  const dismiss = vi.fn();
  const prompt = vi.fn((_scope: InputScope, accept: typeof allow, reject: typeof decline) => {
    allow = accept;
    decline = reject;
    return dismiss;
  });
  const open = createMicrophoneSource(prompt, allowBackground);
  const append = vi.fn<Parameters<typeof open>[0]>().mockResolvedValue(undefined);
  return { host, page, activation, track, stream, getUserMedia, close, stop, epoch, scope, event, open, prompt, dismiss, append,
    source, analyser, click: () => allow(event), decline: () => decline() };
}

function sessionFixture(f: ReturnType<typeof fixture>) {
  const session = createCaptureSession({
    openSource: f.open, transport: {} as CaptureTransport, transcription: {} as TranscriptionPort,
    stepMs: 60_000, // No renewal tick can mask a lost input notification.
  });
  const lease: Lease = { id: 'lease', class_session_id: 'room', capture_epoch_id: 'epoch', fence_token: 12,
    expires_at: new Date(Date.now() + 30_000).toISOString(), renew_after_seconds: 15, timeline_offset_ms: 0,
    sample_rate: 16000, channel_count: 1, encoding: 'pcm_s16le' };
  expect(session.start('room', lease, 'synthetic')).toBe(true);
  return { session, lease };
}

describe('PR-12b isolated microphone adapter with synthetic devices', () => {
  it.each(['verification', 'permission', 'starting'] as const)('does not show active recording during %s', capture => {
    const items = flowItems({ capture, upload: 'pending', asr: 'idle', ai: 'idle', sync: 'synced' });
    expect(items).toHaveLength(5);
    expect(items[0]).toMatchObject({ key: 'capture', tone: 'info' });
    expect(items[0].label).not.toContain('采集中');
  });

  it.each(['stop', 'resume'])('retains one unknown gap for the interrupted epoch through immediate %s', async action => {
    const f = fixture();
    const { session, lease } = sessionFixture(f);
    try {
      await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledOnce());
      expect(session.snapshot()).toMatchObject({ active: true, inputWait: 'permission', interruptions: [] });
      f.click();
      await vi.waitFor(() => expect(session.snapshot()?.inputWait).toBeNull());
      expect(session.snapshot()?.capture).toBe('recording');
      f.track.dispatchEvent(new Event('ended'));
      f.host.dispatchEvent(new Event('pagehide'));
      expect(session.snapshot()).toMatchObject({ capture: 'failed', interruptions: [
        { captureEpochId: 'epoch', reason: 'track', lastSample: null, gapSamples: null },
      ] });
      if (action === 'stop') session.stop();
      else expect(session.pause()).toBe(true);
      await session.settled(0);
      const loss = [{ captureEpochId: 'epoch', reason: 'track', lastSample: 1, gapSamples: null }];
      expect(session.snapshot()?.interruptions).toEqual(loss);
      expect(session.interruptedEpochs('room')).toBe(1);
      expect(session.interruptedEpochs('other')).toBe(0);
      expect(f.stop).toHaveBeenCalledOnce();
      if (action === 'resume') {
        expect(session.resume({ ...lease, id: 'second', capture_epoch_id: 'new', fence_token: 13 })).toBe(true);
        await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledTimes(2));
        expect(session.snapshot()).toMatchObject({ captureEpochId: 'new', inputWait: 'permission', lastSample: 0, interruptions: loss });
        session.revoke('room');
        expect(session.interruptedEpochs('room')).toBe(0);
        expect(session.snapshot()?.interruptions).toEqual([]);
      }
    } finally { session.close(); }
  });

  it('detects a failed final flush without reporting a known duration', async () => {
    const f = fixture();
    f.stop.mockRejectedValueOnce(new Error('synthetic timeout'));
    const { session } = sessionFixture(f);
    try {
      await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledOnce());
      f.click();
      await vi.waitFor(() => expect(session.snapshot()?.inputWait).toBeNull());
      session.stop();
      await session.settled(0);
      expect(session.snapshot()?.interruptions).toEqual([{ captureEpochId: 'epoch', reason: 'flush', lastSample: 0, gapSamples: null }]);
    } finally { session.close(); }
  });
  it('meters only the authorised source, clears its sample buffer and detaches on input loss', async () => {
    const f = fixture();
    const input = f.open(f.append, f.scope);
    f.click();
    const handle = await input;
    expect(f.source.connect).not.toHaveBeenCalled();
    expect(handle.readLevel?.()).toBeGreaterThan(0);
    expect(f.source.connect).toHaveBeenCalledWith(f.analyser);
    expect(f.analyser.getFloatTimeDomainData.mock.calls[0][0].every(sample => sample === 0)).toBe(true);
    f.analyser.getFloatTimeDomainData.mockImplementationOnce(data => { data.fill(0); });
    expect(handle.readLevel?.()).toBe(0);
    expect(f.source.connect).toHaveBeenCalledOnce();
    expect(f.append).not.toHaveBeenCalled();
    expect(f.getUserMedia).toHaveBeenCalledOnce();
    f.track.dispatchEvent(new Event('ended'));
    expect(f.source.disconnect).toHaveBeenCalledWith(f.analyser);
    expect(handle.readLevel?.()).toBe(0);
    expect(f.analyser.getFloatTimeDomainData).toHaveBeenCalledTimes(2);
    await handle.stop();
  });
  it('continues writing the WAV if visual metering fails', async () => {
    const f = fixture();
    const input = f.open(f.append, f.scope);
    f.click();
    const handle = await input;
    f.analyser.getFloatTimeDomainData.mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(handle.readLevel?.()).toBe(0);
    expect(handle.readLevel?.()).toBe(0);
    expect(f.analyser.getFloatTimeDomainData).toHaveBeenCalledOnce();
    expect(f.source.disconnect).toHaveBeenCalledWith(f.analyser);
    expect(handle.failed()).toBe(false);
    await handle.stop();
    expect(f.append).toHaveBeenCalledWith(new Uint8Array([1, 2]));
  });
  it('requires a fresh click per epoch, stops tracks immediately, drains just once', async () => {
    const f = fixture();
    const input = f.open(f.append, f.scope);
    expect(f.prompt).toHaveBeenCalledOnce();
    expect(f.getUserMedia).not.toHaveBeenCalled();
    f.click(); f.click();
    const source = await input;
    expect(f.getUserMedia).toHaveBeenCalledOnce();
    expect(f.getUserMedia).toHaveBeenCalledWith({ audio: { channelCount: 1 }, video: false });
    expect(f.dismiss).toHaveBeenCalledOnce();
    expect(source.failed()).toBe(false);
    f.epoch.abort();
    expect(f.track.stop).toHaveBeenCalledOnce();
    await Promise.all([source.stop(), source.stop()]);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.append).toHaveBeenCalledOnce();
    expect(f.append).toHaveBeenCalledWith(new Uint8Array([1, 2]));
  });

  it.each(['insecure', 'frame', 'hidden', 'aborted', 'stale'])('refuses %s before a prompt', async mode => {
    const f = fixture();
    if (mode === 'insecure') f.host.isSecureContext = false;
    if (mode === 'frame') f.host.top = null;
    if (mode === 'hidden') f.page.visibilityState = 'hidden';
    if (mode === 'aborted') f.epoch.abort();
    if (mode === 'stale') f.scope.canOpen = () => false;
    await expect(f.open(f.append, f.scope)).rejects.toMatchObject({ code: 'MICROPHONE_UNAVAILABLE' });
    expect(f.prompt).not.toHaveBeenCalled();
    expect(f.getUserMedia).not.toHaveBeenCalled();
  });

  it.each(['decline', 'cancel', 'activation', 'untrusted', 'stale'])('rejects %s and ignores late clicks', async mode => {
    const f = fixture();
    const input = f.open(f.append, f.scope);
    if (mode === 'decline') f.decline();
    if (mode === 'cancel') f.epoch.abort();
    if (mode === 'activation') f.activation.isActive = false;
    if (mode === 'untrusted') Object.assign(f.event, { isTrusted: false });
    if (mode === 'stale') f.scope.canOpen = () => false;
    f.click();
    await expect(input).rejects.toMatchObject({ code: 'MICROPHONE_UNAVAILABLE' });
    f.click();
    expect(f.dismiss).toHaveBeenCalledOnce();
    expect(f.getUserMedia).not.toHaveBeenCalled();
  });

  it('stops an eventual permission grant even if the session closed while the browser prompt was pending', async () => {
    const f = fixture();
    let grant!: (stream: MediaStream) => void;
    f.getUserMedia.mockImplementation(() => new Promise(resolve => { grant = resolve; }));
    const session = createCaptureSession({ openSource: f.open, transport: {} as CaptureTransport, transcription: {} as TranscriptionPort });
    const lease: Lease = { id: 'lease', class_session_id: 'room', capture_epoch_id: 'epoch', fence_token: 12,
      expires_at: new Date(Date.now() + 30_000).toISOString(), renew_after_seconds: 15, timeline_offset_ms: 0,
      sample_rate: 16000, channel_count: 1, encoding: 'pcm_s16le' };
    try {
      expect(session.start('room', lease, 'synthetic')).toBe(true);
      await vi.waitFor(() => expect(f.prompt).toHaveBeenCalledOnce());
      const [binding] = f.prompt.mock.calls[0]!;
      expect(binding).toMatchObject({ classId: 'room', captureEpochId: 'epoch', fenceToken: 12 });
      expect(binding.canOpen()).toBe(true);
      f.click();
      session.stop();
      await session.settled();
      expect(binding.signal.aborted).toBe(true);
      expect(binding.canOpen()).toBe(false);
      grant(f.stream);
      await vi.waitFor(() => expect(f.track.stop).toHaveBeenCalledOnce());
      expect(attachPcmWorklet).not.toHaveBeenCalled();
      expect(session.snapshot()).toMatchObject({ lastSample: 0, active: false, inputWait: null, interruptions: [] });
    } finally { session.close(); }
  });

  it('hides browser errors and never substitutes synthetic audio after a refusal', async () => {
    const f = fixture();
    f.getUserMedia.mockRejectedValue(new Error('private device label'));
    const input = f.open(f.append, f.scope);
    f.click();
    await expect(input).rejects.toMatchObject({ message: 'MICROPHONE_UNAVAILABLE' });
    expect(attachPcmWorklet).not.toHaveBeenCalled();
    expect(f.append).not.toHaveBeenCalled();
  });

  it.each(['mute', 'ended', 'pagehide', 'hidden', 'addtrack', 'removetrack'])('treats %s as interruption and never restarts itself', async reason => {
    const f = fixture();
    const input = f.open(f.append, f.scope);
    f.click();
    const source = await input;
    if (reason === 'hidden') { f.page.visibilityState = 'hidden'; f.page.dispatchEvent(new Event('visibilitychange')); }
    else if (reason === 'addtrack' || reason === 'removetrack') f.stream.dispatchEvent(new Event(reason));
    else (reason === 'pagehide' ? f.host : f.track).dispatchEvent(new Event(reason));
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(source.failed()).toBe(true);
    await source.stop();
    f.page.visibilityState = 'visible';
    f.page.dispatchEvent(new Event('visibilitychange'));
    expect(f.getUserMedia).toHaveBeenCalledOnce();
  });

  it('keeps only an opted-in running graph alive while hidden and still shuts down on pagehide', async () => {
    const f = fixture(() => true);
    const input = f.open(f.append, f.scope);
    f.click();
    const handle = await input;
    f.page.visibilityState = 'hidden';
    f.page.dispatchEvent(new Event('visibilitychange'));
    expect(handle.readLevel?.()).toBe(0);
    const [audio, , write] = vi.mocked(attachPcmWorklet).mock.calls[0];
    await write(new Uint8Array([5, 6]));
    expect(f.append).toHaveBeenCalledWith(new Uint8Array([5, 6]));
    expect(f.track.stop).not.toHaveBeenCalled();
    f.host.dispatchEvent(new Event('pagehide'));
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(handle.failed()).toBe(true);
    await handle.stop();
    expect(audio.close).toHaveBeenCalledOnce();
    expect(f.getUserMedia).toHaveBeenCalledOnce();
  });

  it('rejects a late permission grant when hidden even with background consent', async () => {
    const f = fixture(() => true);
    let grant!: (stream: MediaStream) => void;
    f.getUserMedia.mockImplementation(() => new Promise(resolve => { grant = resolve; }));
    const input = f.open(f.append, f.scope);
    f.click();
    f.page.visibilityState = 'hidden';
    f.page.dispatchEvent(new Event('visibilitychange'));
    await expect(input).rejects.toMatchObject({ code: 'MICROPHONE_UNAVAILABLE' });
    grant(f.stream);
    await Promise.resolve();
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(attachPcmWorklet).not.toHaveBeenCalled();
  });

  it('interrupts a suspended audio context before accepting a delayed frame, without auto-resume', async () => {
    const f = fixture(() => true);
    const interrupted = vi.fn();
    const input = f.open(f.append, { ...f.scope, interrupted });
    f.click();
    const handle = await input;
    const [audio, , write] = vi.mocked(attachPcmWorklet).mock.calls[0];
    f.page.visibilityState = 'hidden';
    Object.assign(audio, { state: 'suspended' });
    await write(new Uint8Array([5, 6]));
    expect(interrupted).toHaveBeenCalledWith('context');
    expect(f.append).not.toHaveBeenCalledWith(new Uint8Array([5, 6]));
    f.page.visibilityState = 'visible';
    f.page.dispatchEvent(new Event('visibilitychange'));
    await handle.stop();
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(f.getUserMedia).toHaveBeenCalledOnce();
  });

  it('discards a stale permission grant before starting the audio graph', async () => {
    const f = fixture();
    const input = f.open(f.append, f.scope);
    f.click();
    f.scope.canOpen = () => false;
    await expect(input).rejects.toMatchObject({ code: 'MICROPHONE_UNAVAILABLE' });
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(attachPcmWorklet).not.toHaveBeenCalled();
  });

  it('discards pre-activation bytes if authorization expires while the worklet attaches', async () => {
    const f = fixture();
    vi.mocked(attachPcmWorklet).mockImplementationOnce(async (_audio, _node, append) => {
      f.scope.canOpen = () => false;
      return {
        status: () => ({ failed: false, bufferedBytes: 0, disconnected: false }),
        async stop() { await append(new Uint8Array([1, 2])); },
      };
    });
    const input = f.open(f.append, f.scope);
    f.click();
    await expect(input).rejects.toMatchObject({ code: 'MICROPHONE_UNAVAILABLE' });
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.append).not.toHaveBeenCalled();
  });

  it('stops every track when permission returns unexpected media', async () => {
    const f = fixture();
    const other = { kind: 'video', stop: vi.fn() };
    f.getUserMedia.mockResolvedValue({ getTracks: () => [f.track, other] } as unknown as MediaStream);
    const input = f.open(f.append, f.scope);
    f.click();
    await expect(input).rejects.toMatchObject({ code: 'MICROPHONE_UNAVAILABLE' });
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(other.stop).toHaveBeenCalledOnce();
    expect(attachPcmWorklet).not.toHaveBeenCalled();
  });

  it('releases a live track if audio setup hangs after permission', async () => {
    vi.useFakeTimers();
    const f = fixture();
    vi.mocked(attachPcmWorklet).mockImplementation(() => new Promise(() => {}));
    const input = f.open(f.append, f.scope);
    const denied = expect(input).rejects.toMatchObject({ code: 'MICROPHONE_UNAVAILABLE' });
    f.click();
    await vi.advanceTimersByTimeAsync(10_001);
    await denied;
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
  });

  it('closes input and context on worklet setup failure', async () => {
    const f = fixture();
    vi.mocked(attachPcmWorklet).mockRejectedValue(new Error('synthetic setup failure'));
    const input = f.open(f.append, f.scope);
    f.click();
    await expect(input).rejects.toMatchObject({ code: 'MICROPHONE_UNAVAILABLE' });
    expect(f.track.stop).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.append).not.toHaveBeenCalled();
  });
});
