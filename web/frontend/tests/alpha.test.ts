// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { createElement } from 'react';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AuthWorkbench from '../src/app/AuthWorkbench';
import Workspace, { type WorkspaceHost } from '../src/app/Workspace';
import { AuthClient } from '../src/api/auth-client';
import { createApiClient } from '../src/api/client';
import { createHttpAdminReauth } from '../src/features/admin';
import { captureInput } from '../src/app/capture-source';
import { OFFLINE_ENABLED } from '../src/app/OfflinePanel';

vi.hoisted(() => {
  vi.stubEnv('MODE', 'alpha');
  vi.stubEnv('VITE_CAPTURE_SOURCE', 'synthetic');
  vi.stubEnv('VITE_OFFLINE', 'enabled');
  vi.stubEnv('VITE_ACCOUNT_DELETION', 'enabled');
});

const at = '2026-12-13T00:00:00Z';
const student = { id: crypto.randomUUID(), revision: 1, created_at: at, updated_at: at, email: 'alpha@example.test',
  nickname: '学习账号', school: '', major: '', role: 'student', status: 'active', mfa_enabled: false };
const session = { user: student, session_id: crypto.randomUUID(), device_id: crypto.randomUUID(), csrf_token: 's'.repeat(43) };
const response = (flag: string, user = student) => Response.json({ ...session, user }, { headers: { 'X-Password-Change-Required': flag } });
const empty = { items: [], next_cursor: null };
const open = () => render(createElement(AuthWorkbench, { workspace: (host: WorkspaceHost) => createElement(Workspace, host) }));

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('indexedDB', { databases: async () => [] });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  vi.stubGlobal('BroadcastChannel', undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
});
afterAll(() => { vi.unstubAllEnvs(); });

it('keeps registration, email recovery, synthetic capture and automatic device access outside invited login', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    calls.push(input);
    if (input.endsWith('/auth/csrf')) return Response.json({ csrf_token: 'a'.repeat(43) });
    return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
  });
  history.replaceState(null, '', '/reset-password#token=' + 'x'.repeat(43));
  open();
  await screen.findByRole('heading', { name: '登录课间' });
  expect(location.pathname + location.hash).toBe('/');
  expect(document.body.textContent).not.toMatch(/注册|找回密码|忘记密码|恢复码/);
  expect(captureInput).toBeNull();
  expect(OFFLINE_ENABLED).toBe(true);
  expect(calls).toEqual(['/api/web/v1/auth/session', '/api/web/v1/auth/csrf']);
});

it('fails closed without a valid password-change header or with an administrator missing MFA', async () => {
  for (const serve of [() => Response.json(session), () => response('unexpected'), () => response('0', { ...student, role: 'admin' })]) {
    const client = new AuthClient(async () => serve());
    await expect(client.bootstrap()).rejects.toMatchObject({ code: 'OUTPUT_INVALID' });
    expect(client.signedIn).toBe(false);
  }
});

it('does not query learning data or submit a mismatched password on first login', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => { calls.push(input); return response('1'); });
  open();
  await screen.findByRole('heading', { name: '首次登录，请修改密码' });
  for (const [label, value] of [['当前密码', 'old-test'], ['新密码', 'new-test'], ['确认新密码', 'different']]) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole('button', { name: '确认修改' }));
  await screen.findByText('两次输入的新密码不一致。');
  expect(screen.queryByTestId('desktop-nav')).toBeNull();
  expect(calls).toEqual(['/api/web/v1/auth/session']);
});

it('binds dashboard and account reads to this session without opening a socket or a microphone', async () => {
  const paths: string[] = [];
  const unbound: string[] = [];
  const microphone = vi.fn();
  const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: microphone } });
  try {
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const path = new URL(input, location.href).pathname.replace('/api/web/v1', '');
      paths.push(path);
      if (path === '/auth/session') return response('0');
      if (new Headers(init.headers).get('X-CSRF-Token') !== session.csrf_token || init.redirect !== 'error') unbound.push(path);
      return Response.json(path === '/me' ? student : empty);
    });
    open();
    await screen.findByTestId('desktop-nav');
    await waitFor(() => expect(paths).toContain('/review-documents'));
    expect(location.pathname).toBe('/dashboard');
    expect(screen.queryByRole('link', { name: '运营' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: '账号与安全' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看登录会话' }));
    await waitFor(() => expect(paths).toContain('/me/sessions'));
    expect(paths).not.toContain('/ws-tickets');
    expect(screen.getByText('当前浏览器不支持安全离线存储，请联网使用。')).toBeDefined();
    expect(screen.queryByRole('button', { name: '解锁草稿' })).toBeNull();
    expect(unbound).toEqual([]);
    expect(microphone).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/模拟课堂|请求更改邮箱|生成或轮换恢复码/);
  } finally {
    if (original) Object.defineProperty(navigator, 'mediaDevices', original);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});

it('limits invited account actions to eligible students and leaves admin quotas readable only', async () => {
  const me = { ...student, id: crypto.randomUUID(), email: 'operator@example.test', role: 'admin', mfa_enabled: true };
  const peer = { ...me, id: crypto.randomUUID(), email: 'peer@example.test' };
  const disabled = { ...student, id: crypto.randomUUID(), email: 'disabled@example.test', status: 'disabled' };
  const pending = { ...student, id: crypto.randomUUID(), email: 'pending@example.test', status: 'pending' };
  const members = [me, peer, student, disabled, pending];
  const writes: string[] = [];
  const buckets = [{ kind: 'summary_month_count', period_start: at, limit: 8, settled: 0, reserved: 0, submitted: 0, unknown: 0, remaining: 8 }];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const path = new URL(input, location.href).pathname.replace('/api/web/v1', '');
    if (init.method !== 'GET' && path.startsWith('/admin/')) writes.push(path);
    if (path === '/auth/session') return response('0', me);
    if (path === '/me') return Response.json(me);
    if (path === '/admin/users') return Response.json({ items: members, next_cursor: null });
    if (path.endsWith('/quota')) return Response.json({ buckets, asr_enabled: false, ai_enabled: false });
    return Response.json(empty);
  });
  history.replaceState(null, '', '/admin/users');
  open();
  await screen.findByTestId('admin-users');
  const row = (id: string) => within(screen.getByTestId('admin-user-' + id));
  for (const user of [me, peer]) {
    expect(row(user.id).queryByRole('button', { name: /停用|恢复/ })).toBeNull();
    fireEvent.click(row(user.id).getByRole('button', { name: /额度/ }));
    const bucket = await screen.findByTestId('admin-bucket-summary_month_count');
    expect(within(bucket).queryByRole('button', { name: /追加/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
  }
  expect(row(pending.id).queryByRole('button')).toBeNull();
  expect(row(disabled.id).getByRole('button', { name: '恢复' })).toBeDefined();
  expect(row(disabled.id).queryByRole('button', { name: /额度/ })).toBeNull();
  expect(row(student.id).getByRole('button', { name: '停用' })).toBeDefined();
  fireEvent.click(row(student.id).getByRole('button', { name: /额度/ }));
  await screen.findByRole('button', { name: /^追加总结/ });
  expect(writes).toEqual([]);
});

it('does not send factors for switch, invitation, self or mismatched quota proofs in alpha', async () => {
  const transport = vi.fn();
  const api = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
  const admin = crypto.randomUUID();
  const port = createHttpAdminReauth(api, () => admin);
  for (const binding of [
    { operationId: 'adminUpdateSwitches', targetId: null, body: {} },
    { operationId: 'adminCreateInvitation', targetId: student.id, body: {} },
    { operationId: 'adminReissueInvitation', targetId: student.id, body: {} },
    { operationId: 'adminRevokeInvitation', targetId: student.id, body: {} },
    { operationId: 'adminUpdateUser', targetId: admin, body: { status: 'disabled' } },
    { operationId: 'adminAdjustQuota', targetId: admin, body: { user_id: admin } },
    { operationId: 'adminAdjustQuota', targetId: student.id, body: { user_id: admin } },
  ] as const) {
    await expect(port.issue({ ...binding, idempotencyKey: crypto.randomUUID() }, 'synthetic-value', '123456'))
      .rejects.toMatchObject({ kind: 'disabled' });
  }
  expect(transport).not.toHaveBeenCalled();
});
