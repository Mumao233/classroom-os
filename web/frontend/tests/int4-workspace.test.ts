// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AuthWorkbench from '../src/app/AuthWorkbench';
import Workspace, { type WorkspaceHost } from '../src/app/Workspace';
import { createConnectivity } from '../src/app/connectivity';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';

const at = '2026-12-02T00:00:00Z';
const account = (letter: string, role: 'student' | 'admin' = 'student') => {
  const user = { id: crypto.randomUUID(), revision: 1, created_at: at, updated_at: at, email: `${letter}@example.test`, nickname: `合成用户${letter}`, school: '', major: '', role, status: 'active', mfa_enabled: role === 'admin' };
  return { user, session_id: crypto.randomUUID(), device_id: crypto.randomUUID(), csrf_token: letter.repeat(43) };
};
type Session = ReturnType<typeof account>;
/** What a tab of this browser tells the others about its own session. */
const active = (session: Session) => ({ session: session.session_id, user: session.user.id, ended: false });
const ended = (session: Session) => ({ ...active(session), ended: true });
const empty = { items: [], next_cursor: null };
const unauthenticated = () => Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });

/** One synthetic server: the cookie names `current`; every request is recorded with its CSRF header. */
function server(initial: Session | null) {
  const state = { current: initial, calls: [] as { method: string; path: string; csrf: string | null }[], down: false, overrides: {} as Record<string, () => Response | Promise<Response>> };
  const semester = crypto.randomUUID();
  const course = (session: Session) => ({ id: session.user.id, revision: 1, created_at: at, updated_at: at, semester_id: semester, name: `课程-${session.user.nickname}`, english_name: '', language: 'zh', teacher: '', room: '', color_token: 'blue', icon_token: 'book', archived: false, deleted_at: null });
  const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://classroom.test');
    const path = url.pathname.replace('/api/web/v1', '');
    const method = init?.method ?? 'GET';
    if (state.down) throw new TypeError('Failed to fetch');
    state.calls.push({ method, path, csrf: new Headers(init?.headers).get('X-CSRF-Token') });
    const override = state.overrides[`${method} ${path}`];
    if (override) return override();
    if (path === '/auth/csrf') return Response.json({ csrf_token: 'z'.repeat(43), expires_at: at });
    const session = state.current;
    if (!session) return unauthenticated();
    if (path === '/auth/session') return Response.json(session);
    if (path === '/me') return Response.json(session.user);
    if (path === '/courses') return Response.json({ items: [course(session)], next_cursor: null });
    if (path === '/semesters') return Response.json({ items: [{ id: semester, revision: 1, created_at: at, updated_at: at, name: '合成学期', academic_year: null, starts_on: null, ends_on: null, archived: false }], next_cursor: null });
    if (path === '/me/quota' || path === '/quota') return Response.json({ buckets: [], platform_billing_state: 'normal', asr_enabled: true, ai_enabled: true });
    if (path === '/me/preferences' || path === '/preferences') return Response.json({ revision: 1, reading_font_px: 17, explanation_language: 'auto', automatic_explanation: false });
    if (path === '/meta') return Response.json({});
    return Response.json(empty);
  });
  vi.stubGlobal('fetch', transport);
  return state;
}
const open = (path = '/') => {
  history.replaceState(null, '', path);
  return render(createElement(AuthWorkbench, { workspace: (host: WorkspaceHost) => createElement(Workspace, host) }));
};
const nav = () => screen.findByRole('link', { name: '账号与安全' });

beforeEach(() => {
  vi.stubGlobal('indexedDB', { databases: async () => [] });
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  vi.stubGlobal('BroadcastChannel', undefined);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); history.replaceState(null, '', '/'); });

describe('INT-4 production workspace', () => {
  it('opens the application for a signed-in account, without preview wording', async () => {
    server(account('a'));
    open();
    await nav();
    await waitFor(() => expect(location.pathname).toBe('/dashboard'));
    expect(document.body.textContent).not.toMatch(/开发预览|合成数据|模拟|Mock/);
    expect(screen.queryByRole('link', { name: '运营' })).toBeNull();
  });

  it('offers the operations entry to an administrator only', async () => {
    server(account('m', 'admin'));
    open();
    await nav();
    expect(screen.getAllByRole('link', { name: '运营' }).length).toBeGreaterThan(0);
  });

  it('keeps the security page as a route and clears a typed password on leaving it', async () => {
    const one = account('a');
    server(one);
    open();
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: one.user.nickname });
    fireEvent.change(screen.getByLabelText('当前密码', { exact: true }), { target: { value: 'synthetic-password' } });
    fireEvent.click(screen.getByTestId('brand'));
    await waitFor(() => expect(location.pathname).toBe('/dashboard'));
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: one.user.nickname });
    expect((screen.getByLabelText('当前密码', { exact: true }) as HTMLInputElement).value).toBe('');
  });

  it('returns to sign-in when the server ends the session, with nothing private left', async () => {
    const one = account('a');
    const state = server(one);
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    state.current = null;
    fireEvent.click(screen.getByRole('link', { name: '通知' }));
    await screen.findByRole('heading', { name: '登录课间' });
    expect(document.body.textContent).toContain('会话已结束');
    expect(document.body.textContent).not.toContain(`课程-${one.user.nickname}`);
  });

  it('shows the new account, not the old one, after another tab signs in to it', async () => {
    const one = account('a'), two = account('b');
    const state = server(one);
    const listeners: ((event: { data: unknown }) => void)[] = [];
    vi.stubGlobal('BroadcastChannel', class { set onmessage(value: (event: { data: unknown }) => void) { listeners.push(value); } postMessage() { /* the other tab */ } close() { /* closed */ } });
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    state.current = two;
    await act(async () => { listeners.at(-1)!({ data: active(two) }); });
    await waitFor(() => expect(location.pathname).toBe('/dashboard'));
    expect(document.body.textContent).not.toContain(one.user.nickname);
    fireEvent.click(screen.getAllByRole('link', { name: '课程' })[0]!);
    await screen.findAllByText(`课程-${two.user.nickname}`);
    expect(document.body.textContent).not.toContain(one.user.nickname);
  });

  it('checks the session after a refused write instead of keeping a mismatched account', async () => {
    const one = account('a'), two = account('b');
    const state = server(one);
    open('/settings/profile');
    const field = await screen.findByLabelText('昵称');
    state.current = two;
    state.overrides['PATCH /me/profile'] = () => Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 });
    state.overrides['PATCH /me'] = state.overrides['PATCH /me/profile'];
    fireEvent.change(field, { target: { value: '新昵称' } });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(location.pathname).toBe('/dashboard'));
    const write = state.calls.filter(call => call.method === 'PATCH');
    expect(write).toHaveLength(1);
    expect(write[0]!.csrf).toBe(one.csrf_token);
    expect(document.body.textContent).not.toContain(one.user.nickname);
  });

  it('keeps the navigation when one page cannot render an answer', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const state = server(account('a'));
    const id = crypto.randomUUID();
    state.overrides[`GET /class-sessions/${id}`] = () => Response.json({ id, title: 1 });
    open(`/classrooms/${id}/live`);
    await screen.findByRole('heading', { name: '这个页面暂时无法显示' });
    fireEvent.click(await nav());
    await screen.findByRole('button', { name: '退出当前会话' });
    errors.mockRestore();
  });

  it('never requests a lease from the preparation page while capture is unavailable', async () => {
    const one = account('a');
    const state = server(one);
    const id = crypto.randomUUID();
    const flows = { capture: 'idle', upload: 'pending', asr: 'idle', ai: 'idle', sync: 'synced' };
    state.overrides[`GET /class-sessions/${id}`] = () => Response.json({ id, revision: 1, created_at: at, updated_at: at, course_id: crypto.randomUUID(), title: '合成课堂', language: 'zh', started_at: null, capture_ended_at: null, audio_expires_at: null, adopted_transcript_version_id: null, flows, effective_capture_ms: 0, known_gap_count: 0, unknown_gap_count: 0, deleted_at: null });
    open(`/classrooms/${id}/live`);
    await screen.findByText(/还不能在网页中采集录音/);
    fireEvent.click(screen.getByRole('checkbox'));
    const start = screen.getByRole('button', { name: '开始采集' });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(start);
    expect(state.calls.filter(call => call.method !== 'GET' && call.path !== '/ws-tickets')).toEqual([]);
    expect(createViewerClassroomShell(one.device_id).capture.start(id, {} as never, { microphone: '', recovery: '', asr: '' })).toBe(false);
  });
});

/** Other tabs of the same browser: what this one tells them, and a way to speak to it. */
function tabs() {
  const told: unknown[] = [], listeners: ((event: { data: unknown }) => void)[] = [];
  vi.stubGlobal('BroadcastChannel', class { set onmessage(value: (event: { data: unknown }) => void) { listeners.push(value); } postMessage(value: unknown) { told.push(value); } close() { /* closed */ } });
  return { told, say: (data: unknown) => act(async () => { listeners.at(-1)!({ data }); }) };
}
const proof = () => Response.json({ reauth_token: 'p'.repeat(43), expires_at: at });
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } });

const challenge = () => Response.json({ state: 'mfa_required', challenge_id: crypto.randomUUID(),
  user: null, device_id: null, csrf_token: null, receiver_challenge: 'v'.repeat(43) });
const authenticated = (current: Session) => Response.json({ state: 'authenticated', challenge_id: null,
  user: current.user, device_id: current.device_id, csrf_token: current.csrf_token });

async function ownerLogin(state: ReturnType<typeof server>, one: Session, expected: string, wrongDevice = false) {
  const next = { ...one, device_id: crypto.randomUUID(), session_id: crypto.randomUUID(), csrf_token: 'f'.repeat(43) };
  state.overrides['POST /auth/login'] = challenge;
  state.overrides['POST /auth/login/mfa'] = () => {
    state.current = wrongDevice ? { ...next, device_id: crypto.randomUUID() } : next;
    return authenticated(next);
  };
  // The heading can appear before the preceding command has finished clearing
  // the old form. Only enter credentials once its submit control is ready.
  const logins = () => state.calls.filter(c => c.method === 'POST' && c.path === '/auth/login').length;
  const before = logins();
  const submit = await screen.findByRole('button', { name: '继续', exact: true });
  type('邮箱', one.user.email); type('密码', 'synthetic-password');
  expect((screen.getByLabelText('密码', { exact: true }) as HTMLInputElement).value.length).toBe('synthetic-password'.length);
  await act(async () => { fireEvent.click(submit); });
  expect(logins()).toBe(before + 1);
  await screen.findByRole('heading', { name: '验证登录' });
  expect(document.body.textContent).not.toContain(expected);
  expect(screen.getByRole('heading', { name: '恢复码已暂时隐藏' })).toBeDefined();
  const verify = await screen.findByRole('button', { name: '验证', exact: true });
  type('验证器验证码', '234567');
  await act(async () => { fireEvent.click(verify); });
  await screen.findByRole('heading', { name: one.user.nickname });
  expect(logins()).toBe(before + 1);
  if (!wrongDevice) await screen.findByText(expected);
  else {
    expect(document.body.textContent).not.toContain(expected);
    expect(screen.queryByRole('button', { name: '核对后显示' })).toBeNull();
  }
  return next;
}

describe('INT-4 end and change of a session', () => {
  it('closes the event stream before logout and ignores late socket opens', async () => {
    const state = server(account('a'));
    const close = vi.fn(), send = vi.fn();
    const sockets: EventTarget[] = [];
    vi.stubGlobal('WebSocket', class extends EventTarget {
      constructor() { super(); sockets.push(this); }
      close = close;
      send = send;
    });
    state.overrides['POST /ws-tickets'] = () => Response.json({
      ticket: 't', path: '/api/web/v1/ws/events', expires_at: at, subprotocol: 'classroom.v1',
    }, { status: 201 });
    let closedAtRequest = false;
    state.overrides['POST /auth/logout'] = () => {
      closedAtRequest = close.mock.calls.length === 1;
      sockets[0]!.dispatchEvent(new Event('open'));
      state.current = null;
      return Response.json({});
    };
    open('/account/security');
    await waitFor(() => expect(sockets).toHaveLength(1));
    fireEvent.click(await screen.findByRole('button', { name: '退出当前会话' }));
    await screen.findByRole('heading', { name: '登录课间' });
    expect(closedAtRequest).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(state.calls.filter(call => call.path === '/ws-tickets')).toHaveLength(1);
  });

  it.each(['with broadcast', 'without broadcast'])('K5: a delayed anonymous 401 %s never proves ownership', async setup => {
    const one = account('s'), other = account('b'), state = server(one);
    const value = 'k'.repeat(43);
    if (setup === 'with broadcast') tabs();
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/enroll'] = () => Response.json({ enrollment_id: crypto.randomUUID(), expires_at: at, otpauth_uri: 'otpauth://totp/synthetic' });
    state.overrides['POST /auth/mfa/confirm'] = () => {
      state.current = null; one.user.mfa_enabled = true;
      return Response.json({ codes: [value], shown_once: true });
    };
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '启用验证器' }));
    await screen.findByText('otpauth://totp/synthetic');
    type('当前密码', 'synthetic-password'); type('新验证器验证码', '123456');
    fireEvent.click(screen.getByRole('button', { name: '确认新验证器' }));
    await screen.findByRole('heading', { name: '登录课间' });
    expect(document.body.textContent).not.toContain(value);
    let release: ((response: Response) => void) | undefined;
    state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { release = resolve; });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(release).toBeDefined());
    const stale = unauthenticated();
    // No message was sent. The owner of the browser cookie has already changed.
    state.current = other;
    await act(async () => { release!(stale); });
    expect(document.body.textContent).not.toContain(value);
    expect(screen.queryByRole('button', { name: '核对后显示' })).toBeNull();
    delete state.overrides['GET /auth/session'];
    // A fresh read of a signed-in owner still cannot authorize display on this page.
    state.current = { ...one, session_id: crypto.randomUUID() };
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(document.body.textContent).not.toContain(value);
    state.current = null;
    await ownerLogin(state, one, value, true);
    // The cookie is for this user on a different device. The hidden reminder must
    // not trap the user outside the workspace or bypass the exit provider.
    expect((await screen.findAllByRole('link', { name: '课程' })).length).toBeGreaterThan(0);
    expect(screen.queryByText(value)).toBeNull();
    state.overrides['POST /auth/logout'] = () => { state.current = null; return Response.json({}); };
    fireEvent.click(screen.getByRole('button', { name: '退出当前会话' }));
    await screen.findByRole('heading', { name: '登录课间' });
    await ownerLogin(state, one, value);
    expect(state.calls.filter(c => c.path === '/auth/mfa/confirm')).toHaveLength(1);
    expect(state.calls.some(c => c.path === '/auth/mfa/recovery-codes')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '我已妥善保存' }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(document.body.textContent).not.toContain(value);
  });


  it('never shows recovery codes to another account, also when they arrive after it signed in', async () => {
    const one = account('m', 'admin'), two = account('b');
    const state = server(one), other = tabs();
    const codes = ['k'.repeat(43), 'n'.repeat(43)];
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/recovery-codes'] = () => Response.json({ codes, shown_once: true });
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '生成或轮换恢复码' }));
    await screen.findByText(codes[0]!);
    state.current = two;
    await other.say(active(two));
    await nav();
    expect(document.body.textContent).not.toContain(codes[0]);
    expect(document.body.textContent).not.toContain(one.user.nickname);

    // The same with the answer still on its way when the other account takes over.
    const three = account('n', 'admin');
    state.current = three;
    await other.say(active(three));
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: three.user.nickname });
    let answer!: (response: Response) => void;
    state.overrides['POST /auth/mfa/recovery-codes'] = () => new Promise<Response>(resolve => { answer = resolve; });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '生成或轮换恢复码' }));
    await waitFor(() => expect(state.calls.at(-1)!.path).toBe('/auth/mfa/recovery-codes'));
    state.current = two;
    await other.say(active(two));
    await act(async () => { answer(Response.json({ codes, shown_once: true })); });
    await nav();
    expect(document.body.textContent).not.toContain(codes[0]);
  });

  it('tells the other tabs when its session ends', async () => {
    const one = account('a');
    const state = server(one), other = tabs();
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    expect(other.told).toEqual([active(one)]);
    state.overrides['POST /auth/logout'] = () => { state.current = null; return new Response('{}', { status: 200 }); };
    fireEvent.click(screen.getByRole('button', { name: '退出当前会话' }));
    await screen.findByRole('heading', { name: '登录课间' });
    // Announced when the signed-in effect is cleaned up, which may run just after the sign-in form is drawn.
    await waitFor(() => expect(other.told).toEqual([active(one), ended(one)]));
  });

  it('does not adopt a session another tab reported ended while this tab was signing out', async () => {
    const one = account('a'), two = account('b');
    const state = server(one), other = tabs();
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    let answer: ((response: Response) => void) | undefined;
    state.overrides['POST /auth/logout'] = () => {
      // Another tab signed in account b; this tab's next session read is held.
      state.current = two;
      state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { answer = resolve; });
      return new Response('{}', { status: 200 });
    };
    fireEvent.click(screen.getByRole('button', { name: '退出当前会话' }));
    await waitFor(() => expect(answer).toBeDefined());
    // b signs out and says so before the held read answers with b.
    state.current = null; delete state.overrides['GET /auth/session'];
    await other.say(ended(two));
    answer!(Response.json(two));
    await screen.findByRole('heading', { name: '登录课间' });
    expect(screen.queryByRole('heading', { name: two.user.nickname })).toBeNull();
    // Never announced as in use again after its end was reported.
    expect(other.told).not.toContainEqual(active(two));
  });

  it('does not adopt the account a pending read reports when another tab signed in a third one meanwhile', async () => {
    const one = account('a'), two = account('b'), three = account('c');
    const state = server(one), other = tabs();
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    let answer: ((response: Response) => void) | undefined;
    state.overrides['POST /auth/logout'] = () => {
      // Another tab signed in account b; this tab's next session read is held.
      state.current = two;
      state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { answer = resolve; });
      return new Response('{}', { status: 200 });
    };
    fireEvent.click(screen.getByRole('button', { name: '退出当前会话' }));
    await waitFor(() => expect(answer).toBeDefined());
    // Before the held read answers with b, a tab signs in c (the browser now sends c's cookie) and says so.
    state.current = three; delete state.overrides['GET /auth/session'];
    await other.say(active(three));
    answer!(Response.json(two));
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: three.user.nickname });
    expect(screen.queryByRole('heading', { name: two.user.nickname })).toBeNull();
    expect(other.told).not.toContainEqual(active(two));
  });

  it('leaves the private page at once when the server ended the session, even if nothing else answers', async () => {
    const one = account('a');
    const state = server(one), other = tabs();
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    state.current = null;
    state.overrides['GET /auth/csrf'] = () => Promise.reject(new TypeError('Failed to fetch'));
    await other.say(ended(one));
    await screen.findByRole('heading', { name: '服务暂不可用' });
    expect(document.body.textContent).not.toContain(`课程-${one.user.nickname}`);
  });

  it('hides the account at once when another tab changed it, also while the server cannot confirm that', async () => {
    const one = account('a'), two = account('b');
    const state = server(one), other = tabs();
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    let answer!: (response: Response) => void;
    state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { answer = resolve; });
    await other.say(active(two));
    await screen.findByRole('heading', { name: '正在核对当前账号' });
    expect(document.body.textContent).not.toContain(one.user.nickname);
    state.overrides['GET /auth/session'] = () => Promise.reject(new TypeError('Failed to fetch'));
    await act(async () => { answer(Response.json({ error: { code: 'STORAGE_UNAVAILABLE' } }, { status: 503 })); });
    const again = await screen.findByRole('button', { name: '重新核对' });
    expect(document.body.textContent).not.toContain(one.user.nickname);
    delete state.overrides['GET /auth/session'];
    state.current = two;
    fireEvent.click(again);
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: two.user.nickname });
  });

  it('is not disturbed by what other tabs say about sessions that are not its own', async () => {
    const one = account('a');
    const state = server(one), other = tabs();
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    const asked = () => state.calls.filter(call => call.path === '/auth/session').length;
    const before = asked();
    await other.say(ended(account('o')));
    await other.say(active(one));
    expect(asked()).toBe(before);
    expect(screen.getAllByText(`课程-${one.user.nickname}`).length).toBeGreaterThan(0);
  });

  it('keeps the codes of a confirmed authenticator for their own account, whatever ends the session meanwhile', async () => {
    const one = account('m', 'admin'), two = account('b');
    const state = server(one), other = tabs();
    const codes = ['k'.repeat(43), 'n'.repeat(43)];
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/enroll'] = () => Response.json({ enrollment_id: crypto.randomUUID(), expires_at: at, otpauth_uri: 'otpauth://totp/synthetic' });
    let answer!: (response: Response) => void;
    state.overrides['POST /auth/mfa/confirm'] = () => new Promise<Response>(resolve => { answer = resolve; });
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '更换验证器' }));
    await screen.findByText('otpauth://totp/synthetic');
    type('当前密码', 'synthetic-password');
    type('新验证器验证码', '123456');
    fireEvent.click(screen.getByRole('button', { name: '确认新验证器' }));
    await waitFor(() => expect(state.calls.at(-1)!.path).toBe('/auth/mfa/confirm'));
    // The server already ended the session, and another tab noticed before the codes were read here.
    state.current = null;
    await other.say(ended(one));
    expect(document.body.textContent).not.toContain(one.user.nickname);
    await act(async () => { answer(Response.json({ codes, shown_once: true })); });
    await screen.findByRole('heading', { name: '登录课间' });
    expect(document.body.textContent).not.toContain(codes[0]);
    // A sign-in elsewhere does not authorize display on this page.
    await other.say(active({ ...one, session_id: crypto.randomUUID() }));
    expect(await screen.findByRole('heading', { name: '恢复码已暂时隐藏' })).toBeDefined();
    expect(document.body.textContent).not.toContain(codes[0]);
    await ownerLogin(state, one, codes[0]!);
    state.current = two;
    await other.say(active(two));
    await waitFor(() => expect(document.body.textContent).not.toContain(codes[0]));
  });

  it('keeps the application and its unsent drafts behind new recovery codes', async () => {
    const one = account('m', 'admin');
    const state = server(one);
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/recovery-codes'] = () => Response.json({ codes: ['k'.repeat(43)], shown_once: true });
    const Application = ({ security }: { security: ReactNode }) => createElement('div', null, createElement('input', { 'aria-label': '草稿' }), security);
    history.replaceState(null, '', '/account/security');
    render(createElement(AuthWorkbench, { workspace: (host: WorkspaceHost) => createElement(Application, host) }));
    await screen.findByRole('heading', { name: one.user.nickname });
    type('草稿', '还没有发送的问题');
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '生成或轮换恢复码' }));
    await screen.findByText('k'.repeat(43));
    expect(screen.queryByRole('button', { name: '退出当前会话' })).toBeNull();
    expect(screen.getAllByRole('heading', { name: one.user.nickname })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '我已妥善保存' }));
    expect((await screen.findByLabelText('草稿') as HTMLInputElement).value).toBe('还没有发送的问题');
  });

  it.each(['pending','shown'])('K5: pagehide clears %s recovery codes across back navigation', async phase => {
    const one = account('m', 'admin'), state = server(one), value = 'x'.repeat(43);
    let deliver: (response: Response) => void;
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/recovery-codes'] = () => new Promise<Response>(resolve => { deliver = resolve; });
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    expect(screen.getByText(/未收到或丢失恢复码/)).toBeDefined();
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '生成或轮换恢复码' }));
    await waitFor(() => expect(deliver).toBeDefined());
    const answer = () => act(async () => { deliver(Response.json({ codes: [value], shown_once: true })); });
    if (phase === 'shown') { await answer(); await screen.findByText(value); }
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(document.body.textContent).not.toContain(value);
    if (phase === 'pending') await answer();
    await act(async () => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); window.dispatchEvent(new Event('focus')); });
    await screen.findByRole('button', { name: '退出当前会话' });
    expect(document.body.textContent).not.toContain(value);
    expect(screen.queryByRole('heading', { name: '恢复码已暂时隐藏' })).toBeNull();
  });

  it.each(['核对后显示','清除本页暂存并返回'])('K5: %s never exposes a workspace after a silent account change', async action => {
    const one = account('m', 'admin'), two = account('b'), state = server(one), value = 'x'.repeat(43);
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/recovery-codes'] = () => Response.json({ codes: [value], shown_once: true });
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '生成或轮换恢复码' }));
    await screen.findByText(value);
    await act(async () => { window.dispatchEvent(new Event('blur')); });
    state.current = two;
    let answer!: (response: Response) => void;
    let probe = action === '核对后显示';
    state.overrides['GET /auth/session'] = () => {
      if (probe) { probe = false; return Response.json(two); }
      return new Promise<Response>(resolve => { answer = resolve; });
    };
    fireEvent.click(screen.getByRole('button', { name: action }));
    await screen.findByRole('heading', { name: '正在核对当前账号' });
    expect(screen.queryByRole('heading', { name: one.user.nickname })).toBeNull();
    expect(screen.queryByRole('link', { name: '个人设置' })).toBeNull();
    expect(document.body.textContent).not.toContain(value);
    await waitFor(() => expect(answer).toBeDefined());
    delete state.overrides['GET /auth/session'];
    await act(async () => { answer(Response.json(two)); });
    await waitFor(() => expect(location.pathname).toBe('/dashboard'));
    expect(document.body.textContent).not.toContain(one.user.nickname);
    expect(document.body.textContent).not.toContain(value);
  });

  it('leaves the account when a request outside the cache learns that the session is over', async () => {
    const one = account('a');
    const state = server(one);
    open('/classrooms');
    const title = await screen.findByLabelText('课堂标题');
    fireEvent.change(title, { target: { value: '合成课堂' } });
    state.current = null;
    fireEvent.submit(title.closest('form')!);
    await screen.findByRole('heading', { name: '登录课间' });
    expect(document.body.textContent).toContain('会话已结束');
    expect(document.body.textContent).not.toContain(`课程-${one.user.nickname}`);
  });

  it('asks again after a return that came too soon after the last question', async () => {
    const one = account('a');
    const state = server(one);
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    const asked = () => state.calls.filter(call => call.path === '/auth/session').length;
    const before = asked();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    window.dispatchEvent(new Event('focus'));
    expect(asked()).toBe(before);
    state.current = null;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    vi.useRealTimers();
    await screen.findByRole('heading', { name: '登录课间' });
  });

  it('keeps working after the server refused a request that would have ended the session', async () => {
    const one = account('a');
    const state = server(one);
    state.overrides['POST /auth/reauth'] = () => Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
    state.overrides['GET /auth/csrf'] = () => Response.json({ csrf_token: one.csrf_token, expires_at: at });
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    type('当前密码', 'wrong-password');
    type('新密码', 'synthetic-new-password');
    fireEvent.click(screen.getByRole('button', { name: '更改密码' }));
    await screen.findByText(/凭据无效或已过期/);
    expect(state.calls.some(call => call.path === '/auth/password/change')).toBe(false);
    fireEvent.click(screen.getAllByRole('link', { name: '课程' })[0]!);
    await screen.findAllByText(`课程-${one.user.nickname}`);
  });

  it.each([
    ['/verify-email', '/auth/verify-email', '验证邮箱'],
    ['/confirm-email', '/auth/email/confirm', '确认新邮箱'],
    ['/reset-password', '/auth/password/reset', '重置密码'],
  ])('K4: discards a superseded account read after %s without replaying the mail action', async (route, path, title) => {
    const old = account('a'), fresh = account('b');
    const state = server(null), other = tabs();
    let release: ((response: Response) => void) | undefined;
    state.overrides['POST ' + path] = () => {
      state.current = old;
      state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { release = resolve; });
      return Response.json({ accepted: true });
    };
    open(route + '#token=' + 't'.repeat(43));
    await screen.findByRole('heading', { name: title });
    if (route === '/reset-password') type('新密码', 'synthetic-new-password');
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(release).toBeDefined());
    state.current = fresh; delete state.overrides['GET /auth/session'];
    await other.say(active(fresh));
    await act(async () => { release!(Response.json(old)); });
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: fresh.user.nickname });
    expect(other.told).toContainEqual(active(fresh));
    expect(other.told).not.toContainEqual(active(old));
    expect(state.calls.filter(c => c.path === path && c.method === 'POST')).toHaveLength(1);
    expect(location.hash).toBe('');
  });

  it('K4: does not mount a signed-out account when the mail action session read arrives late', async () => {
    const old = account('a'), state = server(null), other = tabs();
    let release: ((response: Response) => void) | undefined;
    state.overrides['POST /auth/verify-email'] = () => {
      state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { release = resolve; });
      return Response.json({ accepted: true });
    };
    open('/verify-email#token=' + 't'.repeat(43));
    await screen.findByRole('heading', { name: '验证邮箱' });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await waitFor(() => expect(release).toBeDefined());
    delete state.overrides['GET /auth/session'];
    await other.say(ended(old));
    await act(async () => { release!(Response.json(old)); });
    const submit = await screen.findByRole('button', { name: '继续' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(screen.getByRole('heading', { name: '登录课间' })).toBeDefined();
    expect(other.told).not.toContainEqual(active(old));
    expect(state.calls.filter(c => c.path === '/auth/verify-email')).toHaveLength(1);
  });

  it('K4: offers reconnect after three disputed reads, without consuming the link again', async () => {
    const old = account('a'), fresh = account('b'), state = server(null), other = tabs();
    const answers: ((response: Response) => void)[] = [];
    state.overrides['POST /auth/verify-email'] = () => {
      state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { answers.push(resolve); });
      return Response.json({ accepted: true });
    };
    open('/verify-email#token=' + 't'.repeat(43));
    await screen.findByRole('heading', { name: '验证邮箱' });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    for (let i = 0; i < 3; i++) {
      await waitFor(() => expect(answers).toHaveLength(i + 1));
      await other.say(active(fresh));
      await act(async () => { answers[i]!(Response.json(old)); });
    }
    const reconnect = await screen.findByRole('button', { name: '重新连接' });
    expect(answers).toHaveLength(3);
    expect(other.told).not.toContainEqual(active(old));
    delete state.overrides['GET /auth/session']; state.current = fresh;
    fireEvent.click(reconnect);
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: fresh.user.nickname });
    expect(state.calls.filter(c => c.path === '/auth/verify-email')).toHaveLength(1);
  });

  it('opens the application, not a used email link, after signing in', async () => {
    const one = account('a');
    const state = server(null);
    state.overrides['POST /auth/verify-email'] = () => Response.json({ accepted: true });
    state.overrides['POST /auth/login'] = () => { state.current = one; return Response.json({ state: 'authenticated', challenge_id: null, user: one.user, device_id: one.device_id, csrf_token: one.csrf_token }); };
    open(`/verify-email#token=${'t'.repeat(43)}`);
    await screen.findByRole('heading', { name: '验证邮箱' });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await screen.findByRole('heading', { name: '登录课间' });
    type('邮箱', one.user.email);
    type('密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await nav();
    await waitFor(() => expect(location.pathname).toBe('/dashboard'));
  });

  it('reads a failed page again once the service is back', async () => {
    const one = account('a');
    const state = server(one);
    open('/settings/profile');
    await screen.findByLabelText('昵称');
    state.down = true;
    fireEvent.click(screen.getAllByRole('link', { name: '课程' })[0]!);
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    state.down = false;
    await waitFor(() => expect(screen.getAllByText(`课程-${one.user.nickname}`).length).toBeGreaterThan(0), { timeout: 8000 });
  }, 12_000);

  it('works without browser storage, and the account page leads to the settings', async () => {
    const one = account('a');
    server(one);
    const refuse = () => { throw new DOMException('refused', 'SecurityError'); };
    vi.stubGlobal('localStorage', { getItem: refuse, setItem: refuse, removeItem: refuse, clear: () => undefined });
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    fireEvent.click(screen.getByRole('link', { name: '个人设置' }));
    await screen.findByLabelText('昵称');
  });

  it('shows the account as it is now after a confirmation of the same session', async () => {
    const one = account('a');
    const state = server(one), other = tabs();
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    state.current = { ...one, user: { ...one.user, revision: 2, nickname: '合成新昵称' } };
    await other.say(ended(one));
    await screen.findByRole('heading', { name: '合成新昵称' });
  });

  it('INT fix: hides the old workspace as soon as a check finds another account, while a newer check is still out', async () => {
    const one = account('a'), two = account('b');
    const state = server(one);
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    const answers: ((response: Response) => void)[] = [];
    state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { answers.push(resolve); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); window.dispatchEvent(new Event('focus')); });
    expect(answers).toHaveLength(1);
    // A second return while the first question is out asks again; only the newer answer may be adopted.
    await act(async () => { window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(5000); });
    vi.useRealTimers();
    expect(answers).toHaveLength(1);
    state.current = two;
    await act(async () => { answers[0]!(Response.json(two)); });
    await screen.findByRole('heading', { name: '正在核对当前账号' });
    expect(document.body.textContent).not.toContain(one.user.nickname);
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => { answers[1]!(Response.json(two)); });
    await waitFor(() => expect(location.pathname).toBe('/dashboard'));
    expect(document.body.textContent).not.toContain(one.user.nickname);
  });

  it('INT fix: an older check of the codes never shows them while a newer one is still out', async () => {
    const one = account('m', 'admin');
    const state = server(one), other = tabs();
    const codes = ['k'.repeat(43), 'n'.repeat(43)];
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/enroll'] = () => Response.json({ enrollment_id: crypto.randomUUID(), expires_at: at, otpauth_uri: 'otpauth://totp/synthetic' });
    state.overrides['POST /auth/mfa/confirm'] = () => { state.current = null; return Response.json({ codes, shown_once: true }); };
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '更换验证器' }));
    await screen.findByText('otpauth://totp/synthetic');
    type('当前密码', 'synthetic-password');
    type('新验证器验证码', '123456');
    fireEvent.click(screen.getByRole('button', { name: '确认新验证器' }));
    await screen.findByRole('heading', { name: '登录课间' });
    expect(document.body.textContent).not.toContain(codes[0]);
    const signed = await ownerLogin(state, one, codes[0]!);
    expect(other.told.length).toBeGreaterThan(0);
    const answers: ((response: Response) => void)[] = [];
    state.overrides['GET /auth/session'] = () => new Promise<Response>(resolve => { answers.push(resolve); });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await screen.findByRole('heading', { name: '恢复码已暂时隐藏' });
    fireEvent.click(screen.getByRole('button', { name: '核对后显示' }));
    await waitFor(() => expect(answers).toHaveLength(2));
    // The first answer may predate a sign-in that the second one will report: it shows nothing.
    await act(async () => { answers[0]!(Response.json(signed)); });
    expect(document.body.textContent).not.toContain(codes[0]);
    await act(async () => { answers[1]!(unauthenticated()); });
    expect(document.body.textContent).not.toContain(codes[0]);
    delete state.overrides['GET /auth/session'];
    fireEvent.click(screen.getByRole('button', { name: '核对后显示' }));
    await screen.findByText(codes[0]!);
  });

  it('INT fix: asks the queued check even when the earlier one fails', async () => {
    const one = account('a'), two = account('b');
    const state = server(one);
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    const answers: { resolve: (response: Response) => void; reject: (error: Error) => void }[] = [];
    state.overrides['GET /auth/session'] = () => new Promise<Response>((resolve, reject) => { answers.push({ resolve, reject }); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); window.dispatchEvent(new Event('focus')); });
    await act(async () => { window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(5000); });
    vi.useRealTimers();
    expect(answers).toHaveLength(1);
    state.current = two;
    await act(async () => { answers[0]!.reject(new TypeError('Failed to fetch')); });
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => { answers[1]!.resolve(Response.json(two)); });
    await waitFor(() => expect(location.pathname).toBe('/dashboard'));
    expect(document.body.textContent).not.toContain(one.user.nickname);
  });

  it('INT fix: an unreadable session answer keeps the recovery codes hidden, not lost', async () => {
    const one = account('m', 'admin');
    const state = server(one); tabs();
    const codes = ['k'.repeat(43), 'n'.repeat(43)];
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/enroll'] = () => Response.json({ enrollment_id: crypto.randomUUID(), expires_at: at, otpauth_uri: 'otpauth://totp/synthetic' });
    state.overrides['POST /auth/mfa/confirm'] = () => { state.current = null; return Response.json({ codes, shown_once: true }); };
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '更换验证器' }));
    await screen.findByText('otpauth://totp/synthetic');
    type('当前密码', 'synthetic-password');
    type('新验证器验证码', '123456');
    fireEvent.click(screen.getByRole('button', { name: '确认新验证器' }));
    await screen.findByRole('heading', { name: '登录课间' });
    await ownerLogin(state, one, codes[0]!);
    // An answer that names an account but is not a complete session proves nothing.
    state.overrides['GET /auth/session'] = () => Response.json({ user: { id: 'unknown' } });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await screen.findByRole('heading', { name: '恢复码已暂时隐藏' });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(document.body.textContent).not.toContain(codes[0]);
    state.overrides['GET /auth/session'] = unauthenticated;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '核对后显示' })); });
    expect(document.body.textContent).not.toContain(codes[0]);
    delete state.overrides['GET /auth/session'];
    fireEvent.click(screen.getByRole('button', { name: '核对后显示' }));
    await screen.findByText(codes[0]!);
    await act(async () => { window.dispatchEvent(new Event('blur')); });
    fireEvent.click(await screen.findByRole('button', { name: '清除本页暂存并返回' }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await screen.findByRole('button', { name: '退出当前会话' });
    expect(document.body.textContent).not.toContain(codes[0]);
  });

  it('INT fix: codes answered after another account signed in are never shown to it', async () => {
    const one = account('m', 'admin'), two = account('q');
    const state = server(one); tabs();
    const codes = ['k'.repeat(43), 'n'.repeat(43)];
    let answer!: (response: Response) => void;
    state.overrides['POST /auth/reauth'] = proof;
    state.overrides['POST /auth/mfa/enroll'] = () => Response.json({ enrollment_id: crypto.randomUUID(), expires_at: at, otpauth_uri: 'otpauth://totp/synthetic' });
    state.overrides['POST /auth/mfa/confirm'] = () => new Promise<Response>(resolve => { answer = resolve; });
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '更换验证器' }));
    await screen.findByText('otpauth://totp/synthetic');
    type('当前密码', 'synthetic-password');
    type('新验证器验证码', '123456');
    fireEvent.click(screen.getByRole('button', { name: '确认新验证器' }));
    await waitFor(() => expect(state.calls.at(-1)!.path).toBe('/auth/mfa/confirm'));
    // Another tab signs in another account; no announcement reaches this one.
    state.current = two;
    const sent = state.calls.length;
    await act(async () => { answer(Response.json({ codes, shown_once: true })); });
    await waitFor(() => expect(state.calls.slice(sent).some(call => call.path === '/auth/session' && call.method === 'GET')).toBe(true));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(document.body.textContent).not.toContain(codes[0]);
    expect(screen.queryByRole('heading', { name: '恢复码已暂时隐藏' })).toBeNull();
  });

  it('INT fix: a sign-out answered after another account took over leaves that account signed in', async () => {
    const one = account('a'), two = account('b');
    const state = server(one), other = tabs();
    open('/settings/profile');
    await screen.findByLabelText('昵称');
    let answer!: (response: Response) => void;
    state.overrides['POST /auth/logout'] = () => new Promise<Response>(resolve => { answer = resolve; });
    fireEvent.click(await nav());
    fireEvent.click(await screen.findByRole('button', { name: '退出当前会话' }));
    await waitFor(() => expect(state.calls.at(-1)!.path).toBe('/auth/logout'));
    state.current = two;
    await other.say(active(two));
    await act(async () => { answer(new Response('{}', { status: 200 })); });
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: two.user.nickname });
    // Its writes still carry the new account's CSRF token.
    state.overrides['PATCH /me/profile'] = () => Response.json(two.user);
    state.overrides['PATCH /me'] = state.overrides['PATCH /me/profile'];
    history.pushState(null, '', '/settings/profile'); window.dispatchEvent(new PopStateEvent('popstate'));
    const field = await screen.findByLabelText('昵称');
    fireEvent.change(field, { target: { value: '新昵称' } });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(state.calls.some(call => call.method === 'PATCH')).toBe(true));
    expect(state.calls.filter(call => call.method === 'PATCH').map(call => call.csrf)).toEqual([two.csrf_token]);
  });
});

describe('INT-4 connectivity', () => {
  it('goes offline on a transport failure and back on any answer', async () => {
    vi.useFakeTimers();
    let down = false;
    const send = vi.fn(async () => { if (down) throw new TypeError('Failed to fetch'); return new Response(null, { status: 503 }); });
    const port = createConnectivity({ fetch: send as typeof fetch, probeMs: 1000 });
    const seen: boolean[] = [];
    const stop = port.subscribe(() => seen.push(port.online()));
    await port.transport('/x');
    expect(port.online()).toBe(true);
    down = true;
    await expect(port.transport('/x')).rejects.toThrow();
    expect(port.online()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(port.online()).toBe(false);
    down = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen).toEqual([false, true]);
    const calls = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(send.mock.calls.length).toBe(calls);
    stop();
  });

  it('ignores a cancelled request and stops probing without listeners', async () => {
    vi.useFakeTimers();
    const send = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const port = createConnectivity({ fetch: send as unknown as typeof fetch, probeMs: 1000 });
    const stop = port.subscribe(() => undefined);
    const controller = new AbortController();
    controller.abort();
    await expect(port.transport('/x', { signal: controller.signal })).rejects.toThrow();
    expect(port.online()).toBe(true);
    await expect(port.transport('/x')).rejects.toThrow();
    stop();
    const calls = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(send.mock.calls.length).toBe(calls);
  });
});
