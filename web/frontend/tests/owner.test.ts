// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { createElement } from 'react';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import App from '../src/app/App';
import AuthWorkbench from '../src/app/AuthWorkbench';
import Workspace, { type WorkspaceHost } from '../src/app/Workspace';
import { captureInput } from '../src/app/capture-source';
import { OFFLINE_ENABLED } from '../src/app/OfflinePanel';

vi.hoisted(() => {
  vi.stubEnv('MODE', 'owner');
  vi.stubEnv('VITE_CAPTURE_SOURCE', 'synthetic');
  vi.stubEnv('VITE_OFFLINE', 'enabled');
  vi.stubEnv('VITE_ACCOUNT_DELETION', 'enabled');
});

const at = '2026-12-13T00:00:00Z';
const user = { id: crypto.randomUUID(), revision: 1, created_at: at, updated_at: at, email: 'owner@example.test',
  nickname: '', school: '', major: '', role: 'admin', status: 'active', mfa_enabled: true };
const session = { user, session_id: crypto.randomUUID(), device_id: crypto.randomUUID(), csrf_token: 'a'.repeat(43) };
const challenge = crypto.randomUUID();
const empty = { items: [], next_cursor: null };
const databases = vi.fn(async () => []);
const close = vi.fn();
const connected = vi.fn();

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('indexedDB', { databases });
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('WebSocket', class extends EventTarget {
    constructor(url: URL, protocol: string) { super(); connected(url.pathname, protocol); }
    close = close;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  history.replaceState(null, '', '/');
});
afterAll(() => { vi.unstubAllEnvs(); });

function serve(signedIn: boolean, overrides: Record<string, unknown> = {}) {
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const unexpected: string[] = [];
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.href);
    const path = url.pathname.replace('/api/web/v1', '');
    const method = init?.method ?? 'GET';
    if (method === 'GET') reads.push(path);
    else writes.push({ path, body: JSON.parse(String(init?.body)) });
    if (path === '/auth/session') return signedIn ? Response.json(session) : Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
    if (path === '/auth/csrf') return Response.json({ csrf_token: 'c'.repeat(43) });
    if (path === '/auth/login') return Response.json({ state: 'mfa_required', challenge_id: challenge, receiver_challenge: 'b'.repeat(43), user: null, device_id: null, csrf_token: null });
    if (path === '/auth/login/mfa') {
      signedIn = true;
      return Response.json({ state: 'authenticated', challenge_id: null, user, device_id: session.device_id, csrf_token: session.csrf_token });
    }
    if (path === '/auth/logout') { signedIn = false; return Response.json({}); }
    if (path === '/ws-tickets') return Response.json({ path: '/api/web/v1/ws/events', ticket: 'test', subprotocol: 'classroom.v1' });
    if (path === '/courses' && url.searchParams.get('archived') === 'true') return Response.json(empty);
    if (path in overrides) return Response.json(overrides[path]);
    if (path === '/me') return Response.json(user);
    if (['/courses', '/class-sessions', '/review-documents'].includes(path)) return Response.json(empty);
    unexpected.push(path);
    return Response.json({}, { status: 405 });
  });
  return { reads, writes, unexpected };
}

function open(path: string) {
  history.replaceState(null, '', path);
  render(createElement(AuthWorkbench, { workspace: (host: WorkspaceHost) => createElement(Workspace, host) }));
}

it('keeps only password, TOTP, event tickets and inventory-checked logout, even with integration flags', async () => {
  const api = serve(false);
  expect(captureInput).toBeNull();
  expect(OFFLINE_ENABLED).toBe(false);
  open('/reset-password#token=' + 'r'.repeat(43));
  await screen.findByRole('heading', { name: '登录课间' });
  expect(location.pathname + location.hash).toBe('/');
  expect(document.body.textContent).not.toMatch(/注册|重置密码|学生会话|忘记密码/);
  fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: user.email } });
  fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'test-only' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  fireEvent.change(await screen.findByLabelText('验证器验证码'), { target: { value: '123456' } });
  expect(document.body.textContent).not.toContain('恢复码');
  fireEvent.click(screen.getByRole('button', { name: '验证' }));
  await screen.findByText('还没有课程记录');
  expect(screen.getByText('仅本人预览 · 只读')).toBeDefined();
  expect(connected).toHaveBeenCalledWith('/api/web/v1/ws/events', 'classroom.v1');
  expect(screen.queryAllByRole('link')).toHaveLength(0);
  expect(screen.getAllByRole('button')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '退出当前会话' }));
  await screen.findByRole('heading', { name: '登录课间' });
  expect(databases.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(close).toHaveBeenCalled();
  expect(api.writes.map(call => call.path)).toEqual(['/auth/login', '/auth/login/mfa', '/ws-tickets', '/auth/logout']);
  expect(api.writes[1].body).toEqual({ factor_type: 'totp', challenge_id: challenge, code: '123456' });
  expect(api.writes[2].body.channel).toBe('events');
  expect(api.unexpected).toEqual([]);
});

it('does not mount operations, classroom tools or question queries for an existing record', async () => {
  const api = serve(true, {
    '/courses': { ...empty, items: [{ id: 'course', name: '金融学', class_session_count: 1 }] },
    '/class-sessions': { ...empty, items: [{ id: 'lesson', course_id: 'course', title: '现金流', deleted_at: null, created_at: at }] },
    '/review-documents': { ...empty, items: [{ id: 'note', title: '折现率', kind: 'note' }] },
  });
  open('/admin/users');
  await screen.findByText('金融学');
  expect(location.pathname).toBe('/');
  expect(screen.getByText('现金流')).toBeDefined();
  expect(screen.getByText('折现率')).toBeDefined();
  expect(document.body.textContent).not.toMatch(/运营|信任本设备|注销账户|开启录音|邀请|编辑课程/);
  expect(api.unexpected).toEqual([]);
});

it('does not query learning data before the administrator is confirmed', async () => {
  const api = serve(true, { '/me': { ...user, mfa_enabled: false } });
  open('/courses/new');
  await screen.findByRole('alert');
  expect(api.reads).toEqual(['/auth/session', '/me']);
  expect(screen.queryByText('还没有课程记录')).toBeNull();
});

it('does not mount the receiver at its direct URL', async () => {
  const api = serve(false);
  history.replaceState(null, '', '/recover-receiver');
  render(createElement(App, { mock: false }));
  await screen.findByRole('heading', { name: '登录课间' });
  expect(location.pathname).toBe('/');
  expect(api.unexpected).toEqual([]);
});
