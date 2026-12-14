// @vitest-environment jsdom
import { Blob as TestBlob } from 'node:buffer';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';
import { LocalRecordingHost, LocalRecordingPanel, createLocalRecordingRoom } from '../src/capture/LocalRecordingPanel';
import { createMicrophoneSource } from '../src/capture/microphone-source';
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
  let beforeOpen: Promise<void> | undefined;
  vi.mocked(createMicrophoneSource).mockImplementation(prompt => async (append, scope) => {
    inputs.push({ append, scope });
    expect(scope.canOpen()).toBe(true);
    prompt(scope, allowed, () => {});
    await beforeOpen;
    return { failed: () => false, async stop() { stop(); await append(new Uint8Array([3, 4])); } };
  });
  const page = (classId: string, disabled = false) => createElement(MemoryRouter, { initialEntries: ['/classrooms/a/live'] },
    createElement(LocalRecordingHost, { room, client, session: { ...origin },
      children: createElement(LocalRecordingPanel, { classId, disabled, title: '合成课堂' }) }));
  return { room, inputs, stop, blobs, revoke, page, allowed, setPending(p: Promise<void>) { beforeOpen = p; },
    changeAccount() { current = null; listeners.forEach(listener => listener(null)); } };
}

const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};
const allow = () => click('允许本次使用麦克风');

describe('PR-12c signed-in local recording', () => {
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
