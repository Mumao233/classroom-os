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
