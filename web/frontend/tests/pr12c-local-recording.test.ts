// @vitest-environment jsdom
import { Blob as TestBlob } from 'node:buffer';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';
import { LocalRecordingHost, LocalRecordingPanel, createLocalRecordingRoom } from '../src/capture/LocalRecordingPanel';
import { createMicrophoneSource } from '../src/capture/microphone-source';
import type { CloudStart } from '../src/capture/alpha-stream';
import type { CaptureSource, InputScope } from '../src/capture/session';

// Device permission and PCM conversion have their own PR-12b adapter tests.
// No browser device or transport is used by this suite.
vi.mock('../src/capture/microphone-source', () => ({ createMicrophoneSource: vi.fn() }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

type Host = Parameters<typeof LocalRecordingHost>[0];
function setup() {
  const room = createLocalRecordingRoom(createViewerClassroomShell('device'));
  const origin = { session_id: 'one', device_id: 'device', user: { id: 'owner' } } as Host['session'];
  let current: Host['session'] | null = origin;
  const listeners = new Set<(session: Host['session'] | null) => void>();
  const client: Host['client'] = {
    holds: expected => current?.session_id === expected.session_id && current.user.id === expected.user.id,
    subscribeSession(listener) { listeners.add(listener); listener(current); return () => { listeners.delete(listener); }; },
  };
  const blobs: Blob[] = [];
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) { blobs.push(blob); return 'blob:local-' + blobs.length; }
    static revokeObjectURL = revoke;
  });
  vi.stubGlobal('Blob', TestBlob);
  vi.stubGlobal('fetch', vi.fn());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const inputs: { append: Parameters<CaptureSource>[0]; scope: InputScope }[] = [];
  const allowed = vi.fn();
  const stop = vi.fn();
  const readLevel = vi.fn(() => .45);
  let beforeOpen: Promise<void> | undefined;
  vi.mocked(createMicrophoneSource).mockImplementation(prompt => async (append, scope) => {
    inputs.push({ append, scope });
    expect(scope.canOpen()).toBe(true);
    prompt(scope, allowed, () => {});
    await beforeOpen;
    return { readLevel, failed: () => false, async stop() { stop(); await append(new Uint8Array([3, 4])); } };
  });
  const page = (classId: string, disabled = false) => createElement(MemoryRouter, { initialEntries: ['/classrooms/a/live'] },
    createElement(LocalRecordingHost, { room, client, session: { ...origin },
      children: createElement(LocalRecordingPanel, { classId, disabled, title: '合成课堂' }) }));
  return { room, inputs, stop, blobs, revoke, page, allowed, readLevel, setPending(p: Promise<void>) { beforeOpen = p; },
    changeAccount() { current = null; listeners.forEach(listener => listener(null)); } };
}

const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};
const allow = () => click('允许本次使用麦克风');

function backgroundFixture(preference: () => string | null = () => '1') {
  const f = setup();
  const recorder = f.room.localRecorder;
  const detach = recorder.attach(() => true, preference);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const batch = { finals: [], partial: '' };
  const api = {
    open: vi.fn(async () => 'stream'), abort: vi.fn(async () => {}), frame: vi.fn(async () => batch),
    finish: vi.fn(async () => batch), status: vi.fn(), ask: vi.fn(), configure: vi.fn(),
  };
  const cloud: CloudStart = { api, backgroundConfirmed: true, offer: { classId: 'a', confirmed: true,
    config: { configured: true, model: 'synthetic', revision: 1, host: 'asr.example.org', api_url: null } } };
  return { ...f, recorder, api, cloud, detach, visibility,
    hide() { visibility.mockReturnValue('hidden'); recorder.hidden(); },
    append() { return f.inputs[0].append(new Uint8Array(32000).fill(7)); } };
}

describe('PR-12c per-recording background consent', () => {
  it('requires a visible start and cannot upgrade a foreground-only recording through settings', async () => {
    const f = backgroundFixture();
    try {
      f.hide();
      await f.recorder.start('a', new Event('click'), f.cloud, true);
      expect(f.inputs).toHaveLength(0);
      f.visibility.mockReturnValue('visible');
      await f.recorder.start('a', new Event('click'), f.cloud);
      f.recorder.setBackgroundAllowed(true);
      expect(f.recorder.snapshot()).toMatchObject({ background: false, cloudBackground: false });
      f.hide();
      expect(f.inputs[0].scope.signal.aborted).toBe(true);
      expect(f.api.open).not.toHaveBeenCalled();
    } finally { f.detach(); }
  });

  it('discards a permission grant that spans a hide, even if visible again', async () => {
    const f = backgroundFixture();
    try {
      let release!: () => void;
      f.setPending(new Promise(resolve => { release = resolve; }));
      const starting = f.recorder.start('a', new Event('click'), f.cloud, true);
      f.hide();
      f.visibility.mockReturnValue('visible');
      release();
      await starting;
      expect(f.inputs[0].scope.signal.aborted).toBe(true);
      expect(f.recorder.snapshot()).toMatchObject({ phase: 'idle', bytes: 0 });
      expect(f.api.open).not.toHaveBeenCalled();
    } finally { f.detach(); }
  });

  it.each(['before audio', 'pending open', 'local only'] as const)('never starts or restores cloud work after hiding at %s', async mode => {
    const f = backgroundFixture();
    try {
      let release: (() => void) | undefined;
      if (mode === 'pending open') f.api.open.mockImplementationOnce(() =>
        new Promise<string>(resolve => { release = () => resolve('stream'); }));
      if (mode === 'local only') delete f.cloud.backgroundConfirmed;
      await f.recorder.start('a', new Event('click'), f.cloud, true);
      f.cloud.backgroundConfirmed = true;
      if (mode !== 'before audio') await f.append();
      f.hide();
      release?.();
      await f.append();
      f.visibility.mockReturnValue('visible');
      await f.append();
      expect(f.recorder.snapshot()).toMatchObject({ phase: 'recording', background: true,
        cloud: 'interrupted', cloudBackground: false, bytes: mode === 'before audio' ? 64000 : 96000 });
      expect(f.api.open).toHaveBeenCalledTimes(mode === 'before audio' ? 0 : 1);
      expect(f.api.frame).toHaveBeenCalledTimes(mode === 'local only' ? 1 : 0);
      expect(f.api.abort).toHaveBeenCalledTimes(mode === 'before audio' ? 0 : 1);
    } finally { f.detach(); }
  });

  it('keeps only a confirmed live stream in the background and revokes it immediately', async () => {
    const f = backgroundFixture();
    try {
      await f.recorder.start('a', new Event('click'), f.cloud, true);
      f.cloud.offer.config.model = 'changed';
      await f.append();
      expect(f.api.open).toHaveBeenCalledWith(expect.objectContaining({ config: expect.objectContaining({ model: 'synthetic' }) }), expect.anything());
      f.hide();
      await f.append();
      expect(f.recorder.snapshot()).toMatchObject({ phase: 'recording', bytes: 64000, cloud: 'streaming',
        background: true, cloudBackground: true });
      expect(f.api.frame).toHaveBeenCalledTimes(2);
      f.recorder.setBackgroundAllowed(false);
      expect(f.inputs[0].scope.signal.aborted).toBe(true);
      f.visibility.mockReturnValue('visible');
      f.recorder.setBackgroundAllowed(true);
      expect(f.api.abort).toHaveBeenCalledOnce();
      expect(f.api.open).toHaveBeenCalledOnce();
      expect(f.api.frame).toHaveBeenCalledTimes(2);
      expect(f.inputs).toHaveLength(1);
    } finally { f.detach(); }
  });

  it.each([null, 'new-revision'])('checks a hidden recording against the latest grant before accepting PCM (%s)', async next => {
    let grant: string | null = 'original';
    const f = backgroundFixture(() => grant);
    try {
      await f.recorder.start('a', new Event('click'), f.cloud, true);
      await f.append();
      f.hide();
      grant = next; // no storage event yet
      await f.append();
      expect(f.inputs[0].scope.signal.aborted).toBe(true);
      expect(f.api.frame).toHaveBeenCalledOnce();
      expect(f.api.abort).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(f.recorder.snapshot()).toMatchObject({
        phase: 'paused', bytes: 32000, background: false, cloudBackground: false, cloud: 'interrupted',
      }));
    } finally { f.detach(); }
  });

  it.each([false, true])('rechecks the hidden sender before draining queued frames, paused=%s', async paused => {
    let grant = 'original';
    const f = backgroundFixture(() => grant);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    f.api.frame.mockImplementationOnce(async () => {
      await hold;
      return { partial: '', finals: ['late'] };
    });
    try {
      await f.recorder.start('a', new Event('click'), f.cloud, true);
      await f.append();
      await f.append();
      expect(f.api.frame).toHaveBeenCalledOnce();
      f.hide();
      if (paused) await f.recorder.finish(false);
      grant = 'new-revision';
      release();
      await vi.waitFor(() => expect(f.recorder.snapshot()).toMatchObject({ phase: 'paused', cloud: 'interrupted', captions: [] }));
      expect(f.api.frame).toHaveBeenCalledOnce();
      expect(f.api.abort).toHaveBeenCalledOnce();
      expect(f.api.finish).not.toHaveBeenCalled();
    } finally { release(); f.detach(); }
  });

  it('drops delayed audio after sleep even if the watchdog has not run yet', async () => {
    const f = backgroundFixture();
    try {
      await f.recorder.start('a', new Event('click'), f.cloud, true);
      await f.append();
      f.hide();
      const wall = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000);
      const delayed = new Uint8Array(32000).fill(9);
      await f.inputs[0].append(delayed);
      wall.mockRestore();
      expect(delayed.every(byte => !byte)).toBe(true);
      await vi.waitFor(() => expect(f.recorder.snapshot()).toMatchObject({
        phase: 'paused', bytes: 32000, message: expect.stringContaining('缺口'), cloud: 'interrupted',
      }));
      expect(f.api.frame).toHaveBeenCalledOnce();
      expect(f.api.abort).toHaveBeenCalledOnce();
    } finally { f.detach(); }
  });
});

describe('PR-12c signed-in local recording', () => {
  it('animates levels without changing the WAV, exit fingerprint or recorder subscribers and stops on pause and revoke', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let next = 0;
    vi.stubGlobal('requestAnimationFrame', (tick: FrameRequestCallback) => { frames.set(++next, tick); return next; });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const advance = (ms: number) => {
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach(tick => tick(ms));
    };
    const f = setup();
    const ui = render(f.page('a'));
    await click('开始录音');
    await allow();
    const recorder = f.room.localRecorder;
    const before = recorder.exit();
    const notify = vi.fn();
    const unsubscribe = recorder.subscribe(notify);
    const bars = screen.getByTestId('live-waveform').querySelectorAll('i');
    expect(bars.length).toBe(24);
    const seen = new Set<string>();
    for (let t = 16; t < 180; t += 16) {
      advance(t);
      seen.add(bars[23].style.transform);
    }
    expect(seen.size).toBeGreaterThan(4);
    expect(bars[23].style.height).toBe('');
    f.readLevel.mockReturnValue(0);
    for (let t = 192; t < 1500; t += 16) advance(t);
    expect(new Set(Array.from(bars, bar => bar.style.transform)).size).toBe(1);
    expect(recorder.snapshot().bytes).toBe(0);
    expect(recorder.exit()).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    unsubscribe();
    await act(async () => { document.documentElement.dataset.effects = 'reduced'; });
    expect(frames.size).toBe(0);
    await act(async () => { delete document.documentElement.dataset.effects; });
    expect(frames.size).toBe(1);
    await click('暂停');
    expect(frames.size).toBe(0);
    expect(screen.queryByTestId('live-waveform')).toBeNull();
    await click('继续录音');
    await allow();
    expect(frames.size).toBe(1);
    act(() => f.changeAccount());
    expect(frames.size).toBe(0);
    expect(recorder.readLevel()).toBe(0);
    ui.unmount();
  });

  it('respects reduced motion without polling or touching capture', async () => {
    const request = vi.fn();
    vi.stubGlobal('requestAnimationFrame', request);
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
    const f = setup();
    render(f.page('a'));
    await click('开始录音');
    await allow();
    expect(f.readLevel).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(f.inputs).toHaveLength(1);
    await click('停止录音');
    expect(f.blobs).toHaveLength(1);
  });

  it('requires a fresh click on each start, drains the tail, downloads PCM and never treats downloading as saving', async () => {
    const f = setup();
    const ui = render(f.page('a'));
    await click('开始录音');
    expect(screen.getByRole('dialog').textContent).toContain('合成课堂');
    expect(f.inputs).toHaveLength(0);
    await click('取消');
    expect(f.inputs).toHaveLength(0);
    await click('开始录音');
    await allow();
    expect(f.allowed).toHaveBeenCalledOnce();
    expect(f.room.exitAudio()).toMatchObject({ active: true, unsafe: true });
    expect(f.room.capture.bound()).toBeNull();
    const bytes = new Uint8Array([1, 2]);
    await act(async () => f.inputs[0].append(bytes));
    expect([...bytes]).toEqual([0, 0]);
    ui.rerender(f.page('a'));
    expect(f.inputs[0].scope.signal.aborted).toBe(false);
    await click('暂停');
    expect(f.room.exitAudio()).toMatchObject({ active: false, pending: 1, unsafe: true });
    expect(screen.getByRole('link', { name: '下载 WAV' }).getAttribute('href')).toBe('blob:local-1');
    expect(screen.getByLabelText('回放本机录音')).toBeTruthy();
    await click('继续录音');
    expect(f.inputs).toHaveLength(1);
    await allow();
    expect(f.inputs).toHaveLength(2);
    expect(f.revoke).toHaveBeenCalledWith('blob:local-1');
    expect(f.inputs[1].scope.captureEpochId).not.toEqual(f.inputs[0].scope.captureEpochId);
    await click('停止录音');
    const wave = await f.blobs[1].arrayBuffer();
    expect(new TextDecoder().decode(wave.slice(0, 4))).toBe('RIFF');
    expect(new DataView(wave).getUint32(24, true)).toBe(16000);
    expect(new DataView(wave).getUint32(40, true)).toBe(6);
    expect([...new Uint8Array(wave.slice(44))]).toEqual([1, 2, 3, 4, 3, 4]);
    expect(f.room.unsafeToLeave()).toBe(true);
    await click('清除暂存');
    await click('保留录音');
    expect(f.room.unsafeToLeave()).toBe(true);
    await click('清除暂存');
    await click('确认清除');
    expect(f.room.unsafeToLeave()).toBe(false);
    expect(f.revoke).toHaveBeenCalledWith('blob:local-2');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops on leaving the classroom, isolates the clip, and erases it on account loss', async () => {
    const f = setup();
    const ui = render(f.page('a'));
    await click('开始录音');
    await allow();
    await act(async () => { ui.rerender(f.page('b')); });
    expect(f.inputs[0].scope.signal.aborted).toBe(true);
    expect(screen.queryByRole('link', { name: '下载 WAV' })).toBeNull();
    ui.rerender(f.page('a'));
    expect(screen.getByRole('link', { name: '下载 WAV' })).toBeTruthy();
    act(() => f.changeAccount());
    expect(f.revoke).toHaveBeenCalledWith('blob:local-1');
    expect(f.room.unsafeToLeave()).toBe(false);
    expect(screen.queryByRole('link', { name: '下载 WAV' })).toBeNull();
    await click('开始录音');
    await allow();
    expect(f.inputs).toHaveLength(1);
  });

  it('discards late grants and stale frames after a page is hidden for navigation', async () => {
    const f = setup();
    let release!: () => void;
    f.setPending(new Promise(resolve => { release = resolve; }));
    render(f.page('a'));
    await click('开始录音');
    await allow();
    expect(f.room.exitAudio().active).toBe(true);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(f.inputs[0].scope.signal.aborted).toBe(true);
    await act(async () => { release(); });
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.room.localRecorder.snapshot().bytes).toBe(0);
    expect(f.blobs).toHaveLength(0);
    expect(f.room.unsafeToLeave()).toBe(false);
  });

  it('keeps completed audio on an interrupted track but wipes it immediately on revocation', async () => {
    const f = setup();
    render(f.page('a'));
    await click('开始录音');
    await allow();
    await act(async () => { f.inputs[0].scope.interrupted?.('track'); });
    expect(f.room.localRecorder.snapshot()).toMatchObject({ phase: 'paused', bytes: 2 });
    act(() => f.room.revoke('a'));
    expect(f.revoke).toHaveBeenCalledOnce();
    expect(f.room.localRecorder.snapshot().bytes).toBe(0);
    expect(f.room.hasPendingAudio()).toBe(false);
  });

  it('limits fragmentation even if every appended packet is tiny', async () => {
    const f = setup();
    const recorder = f.room.localRecorder;
    const detach = recorder.attach(() => true);
    try {
      await recorder.start('a', new Event('click'));
      for (let i = 0; i < 8193; i++) await f.inputs[0].append(new Uint8Array(2));
      expect(recorder.snapshot()).toMatchObject({ phase: 'stopped', bytes: 8192 * 2 });
      expect(f.inputs[0].scope.signal.aborted).toBe(true);
      expect(f.stop).toHaveBeenCalledOnce();
    } finally { detach(); }
  });
});
