// @vitest-environment jsdom
import { createElement } from 'react';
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
    await act(async () => { listeners.at(-1)!({ data: two.session_id }); });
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

describe('INT-4 end and change of a session', () => {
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
    await other.say(two.session_id);
    await nav();
    expect(document.body.textContent).not.toContain(codes[0]);
    expect(document.body.textContent).not.toContain(one.user.nickname);

    // The same with the answer still on its way when the other account takes over.
    const three = account('n', 'admin');
    state.current = three;
    await other.say(three.session_id);
    fireEvent.click(await nav());
    await screen.findByRole('heading', { name: three.user.nickname });
    let answer!: (response: Response) => void;
    state.overrides['POST /auth/mfa/recovery-codes'] = () => new Promise<Response>(resolve => { answer = resolve; });
    type('当前密码', 'synthetic-password');
    fireEvent.click(screen.getByRole('button', { name: '生成或轮换恢复码' }));
    await waitFor(() => expect(state.calls.at(-1)!.path).toBe('/auth/mfa/recovery-codes'));
    state.current = two;
    await other.say(two.session_id);
    await act(async () => { answer(Response.json({ codes, shown_once: true })); });
    await nav();
    expect(document.body.textContent).not.toContain(codes[0]);
  });

  it('tells the other tabs when its session ends', async () => {
    const one = account('a');
    const state = server(one), other = tabs();
    open('/account/security');
    await screen.findByRole('heading', { name: one.user.nickname });
    expect(other.told).toEqual([one.session_id]);
    state.overrides['POST /auth/logout'] = () => { state.current = null; return new Response('{}', { status: 200 }); };
    fireEvent.click(screen.getByRole('button', { name: '退出当前会话' }));
    await screen.findByRole('heading', { name: '登录课间' });
    expect(other.told).toEqual([one.session_id, null]);
  });

  it('leaves the private page at once when the server ended the session, even if nothing else answers', async () => {
    const one = account('a');
    const state = server(one), other = tabs();
    open('/courses');
    await screen.findAllByText(`课程-${one.user.nickname}`);
    state.current = null;
    state.overrides['GET /auth/csrf'] = () => Promise.reject(new TypeError('Failed to fetch'));
    await other.say(null);
    await screen.findByRole('heading', { name: '服务暂不可用' });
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
    await other.say(null);
    await screen.findByRole('heading', { name: '合成新昵称' });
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
