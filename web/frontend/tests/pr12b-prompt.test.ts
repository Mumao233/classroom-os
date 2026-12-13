// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMicrophoneAuthorization, MicrophoneAuthorization } from '../src/app/MicrophoneAuthorization';
import type { InputScope } from '../src/capture/session';
import type { BoundCapture } from '../src/features/classroom';

// The UI may only forward a click to the injected callback. No device adapter runs here.
vi.mock('../src/capture/microphone-source', () => { throw new Error('Device adapter loaded by prompt'); });
afterEach(cleanup);

type Host = Parameters<typeof createMicrophoneAuthorization>[0];
function setup() {
  const target = { classId: 'room', captureEpochId: 'first', fenceToken: 7 };
  const origin = { session_id: 'original', device_id: 'device', user: { id: 'owner' } } as Host['session'];
  let current: Host['session'] | null = origin;
  const listeners = new Set<(next: Host['session'] | null) => void>();
  const auth = (session: Host['session'] | null) => {
    current = session;
    listeners.forEach(listener => listener(current));
  };
  const binding = { ...target, active: true } as BoundCapture;
  const purpose = { ...target, title: '合成课堂', acceptedVersion: 'v1',
    microphone: { version: 'v1', text: '合成用途说明。\n第二行。' } };
  let epoch = new AbortController();
  const stopLocal = vi.fn(() => { binding.active = false; epoch.abort(); });
  const capture = { bound: () => binding, stopLocal };
  const stop = vi.fn(() => stopLocal());
  const host: Host = {
    client: {
      holds: expected => expected === current,
      subscribeSession(listener) { listeners.add(listener); listener(current); return () => { listeners.delete(listener); }; },
    },
    session: origin,
    capture: () => capture,
    purpose: () => purpose,
    stop,
  };
  const controller = createMicrophoneAuthorization(host);
  const ui = render(createElement(MicrophoneAuthorization, { controller }));
  function ask() {
    const scope: InputScope = { ...target, signal: epoch.signal, canOpen: () => true };
    const allow = vi.fn<(event: Event) => void>(), decline = vi.fn();
    let dismiss!: () => void;
    act(() => { dismiss = controller.prompt(scope, allow, decline); });
    return { scope, allow, decline, dismiss, view: controller.snapshot() };
  }
  const next = () => {
    epoch = new AbortController();
    target.captureEpochId = 'second';
    target.fenceToken++;
    Object.assign(binding, target, { active: true });
    Object.assign(purpose, target);
    return ask();
  };
  return { ui, controller, auth, origin, target, binding, purpose, stopLocal, stop, ask, next, listeners,
    abort: () => epoch.abort() };
}

const allowButton = () => screen.getByRole('button', { name: '允许本次使用麦克风' });
const cancelButton = () => screen.getByRole('button', { name: '取消并停止采集' });

describe('PR-12b per-epoch permission prompt', () => {
  it('displays the accepted plain text and forwards just the original click during dispatch', () => {
    const f = setup();
    const req = f.ask();
    const dialog = screen.getByRole('dialog', { name: '本次麦克风授权' });
    expect(dialog.textContent).toContain(f.purpose.title);
    expect(dialog.textContent).toContain(f.purpose.microphone.text);
    expect(req.allow).not.toHaveBeenCalled();
    const click = new MouseEvent('click', { bubbles: true });
    let dispatched = false;
    req.allow.mockImplementation(event => { dispatched = event === click && event.currentTarget !== null; });
    fireEvent(allowButton(), click);
    expect(dispatched).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('等待浏览器授权');
    expect(allowButton().hasAttribute('disabled')).toBe(true);
    fireEvent.click(allowButton());
    req.view!.allow(click);
    expect(req.allow).toHaveBeenCalledOnce();
    act(req.dismiss);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(f.stopLocal).not.toHaveBeenCalled();
    expect(req.decline).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'close', 'escape', 'waiting'])('stops exactly the pending input on %s', mode => {
    const f = setup();
    const req = f.ask();
    if (mode === 'waiting') fireEvent.click(allowButton());
    if (mode === 'escape') fireEvent.keyDown(document, { key: 'Escape' });
    else if (mode === 'close') fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    else fireEvent.click(cancelButton());
    expect(req.scope.signal.aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    req.view!.cancel();
    req.view!.allow(new Event('click'));
    expect(f.stop).toHaveBeenCalledWith(f.target);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.stopLocal).toHaveBeenCalledOnce();
    expect(req.allow).toHaveBeenCalledTimes(mode === 'waiting' ? 1 : 0);
    expect(req.decline).toHaveBeenCalledOnce();
  });

  it('closes the local source even if server confirmation is deferred', () => {
    const f = setup();
    f.stop.mockImplementation(() => undefined);
    const req = f.ask();
    fireEvent.click(allowButton());
    fireEvent.click(cancelButton());
    expect(req.scope.signal.aborted).toBe(true);
    expect(f.stopLocal).toHaveBeenCalledOnce();
  });

  it.each(['account', 'logout', 'unmount'])('drops an in-flight browser request on %s without a server command', mode => {
    const f = setup();
    const req = f.ask();
    fireEvent.click(allowButton());
    if (mode === 'unmount') f.ui.unmount();
    else act(() => f.auth(mode === 'account' ? { ...f.origin, session_id: 'new' } : null));
    expect(req.scope.signal.aborted).toBe(true);
    expect(f.controller.snapshot()).toBeNull();
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.stopLocal).toHaveBeenCalledOnce();
    req.dismiss();
    expect(f.ask().decline).toHaveBeenCalledOnce();
    if (mode === 'unmount') expect(f.listeners.size).toBe(0);
  });

  it.each(['class', 'epoch', 'fence', 'revoked', 'lost', 'withdrawn'])('rejects late actions after a changed binding (%s)', kind => {
    const f = setup();
    const req = f.ask();
    if (kind === 'class') f.binding.classId = 'other';
    if (kind === 'epoch') f.binding.captureEpochId = 'other';
    if (kind === 'fence') f.binding.fenceToken++;
    if (kind === 'revoked') f.binding.classroomRevoked = true;
    if (kind === 'lost') f.binding.leaseLost = true;
    if (kind === 'withdrawn') f.binding.consentWithdrawn = true;
    fireEvent.click(allowButton());
    req.view!.cancel();
    expect(req.allow).not.toHaveBeenCalled();
    expect(req.decline).toHaveBeenCalledOnce();
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.stopLocal).not.toHaveBeenCalled();
  });

  it('rechecks the accepted text, lease and version at display and at click time', () => {
    const f = setup();
    f.purpose.microphone.version = 'v2';
    expect(f.ask().decline).toHaveBeenCalledOnce();
    f.purpose.microphone.version = 'v1';
    f.purpose.fenceToken++;
    expect(f.ask().decline).toHaveBeenCalledOnce();
    f.purpose.fenceToken--;
    const req = f.ask();
    f.purpose.microphone.text = '合成文本已变化';
    fireEvent.click(allowButton());
    expect(req.allow).not.toHaveBeenCalled();
    expect(req.decline).toHaveBeenCalledOnce();
    expect(req.scope.signal.aborted).toBe(true);
  });

  it('requires a fresh prompt on resume and ignores an earlier abort, click, cancel and disposer', () => {
    const f = setup();
    const first = f.ask();
    expect(f.ask().decline).toHaveBeenCalledOnce();
    act(f.abort);
    expect(f.controller.snapshot()).toBeNull();
    const second = f.next();
    first.view!.allow(new Event('click'));
    first.view!.cancel();
    first.dismiss();
    expect(f.controller.snapshot()).toBe(second.view);
    expect(second.scope.signal.aborted).toBe(false);
    expect(first.allow).not.toHaveBeenCalled();
    expect(f.stopLocal).not.toHaveBeenCalled();
    fireEvent.click(allowButton());
    expect(second.allow).toHaveBeenCalledOnce();
    act(second.dismiss);
    expect(f.ask().decline).toHaveBeenCalledOnce();
  });
});
