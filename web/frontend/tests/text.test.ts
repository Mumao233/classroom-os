// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import TextApp from '../src/text/App';

const at = '2026-12-13T03:00:00Z';
const row = () => ({ id: crypto.randomUUID(), revision: 1, created_at: at, updated_at: at });
const anonymous = () => Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
const button = (name: string) => screen.getByRole('button', { name });
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(button(name));

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('BroadcastChannel', undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function server(options: { signed?: boolean; admin?: boolean; pending?: boolean; lose?: boolean; truncated?: boolean; conflict?: boolean; throttle?: boolean } = {}) {
  const user = { ...row(), email: 'reader@example.test', nickname: '', school: '', major: '', role: options.admin ? 'admin' : 'student',
    status: 'active', mfa_enabled: !!options.admin };
  const session = { user, session_id: crypto.randomUUID(), device_id: crypto.randomUUID(), csrf_token: 's'.repeat(43) };
  const challenge = crypto.randomUUID();
  const semester = { ...row(), name: '春季', archived: false };
  const course = { ...row(), name: '统计学', semester_id: semester.id, archived: false };
  const lesson = { ...row(), title: '第 1 讲', course_id: course.id, deleted_at: null };
  const content = { ...row(), kind: 'personal', body_markdown: '草稿', personal_note: '备注', document_id: crypto.randomUUID() };
  const note = { ...row(), id: content.document_id, kind: 'note', title: '课前复习', class_session_id: lesson.id,
    latest_personal_revision_id: content.id };
  const writes: { path: string; key: string | null; payload: Record<string, unknown> }[] = [];
  const reads: string[] = [];
  const unexpected: string[] = [];
  const state = { signed: options.signed ?? true, pending: options.pending ?? false, fail: !!options.lose || !!options.truncated, created: false,
    throttle: !!options.throttle };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.href);
    const path = url.pathname.slice('/api/web/v1'.length);
    const headers = new Headers(init?.headers);
    const write = init?.method === 'POST';
    const payload = write ? JSON.parse(String(init?.body)) : undefined;
    if (init?.cache !== 'no-store' || init?.redirect !== 'error' || init?.credentials !== 'same-origin') unexpected.push('transport');
    if (write) {
      const key = headers.get('Idempotency-Key');
      if (!key || !headers.get('X-CSRF-Token')) unexpected.push('write headers');
      writes.push({ path, key, payload });
    }
    if (path === '/auth/session') return state.signed
      ? Response.json(session, { headers: { 'X-Password-Change-Required': state.pending ? '1' : '0' } }) : anonymous();
    if (path === '/auth/csrf') return Response.json({ csrf_token: 'c'.repeat(43) });
    if (path === '/auth/login' && options.admin) return Response.json({ state: 'mfa_required', challenge_id: challenge,
      receiver_challenge: 'b'.repeat(43), user: null, device_id: null, csrf_token: null });
    if (path === '/auth/login' || path === '/auth/login/mfa') {
      state.signed = true;
      return Response.json({ state: 'authenticated', user, device_id: session.device_id, csrf_token: session.csrf_token, challenge_id: null });
    }
    if (path === '/auth/reauth') return Response.json({ reauth_token: 'r'.repeat(43) });
    if (path === '/auth/password/change' || path === '/auth/logout') {
      if (path === '/auth/password/change' && headers.get('X-Reauth-Token') !== 'r'.repeat(43)) unexpected.push('missing proof');
      state.signed = false;
      state.pending = false;
      return Response.json({});
    }
    if (!state.signed) return anonymous();
    if (state.pending || headers.get('X-CSRF-Token') !== session.csrf_token) unexpected.push('invalid account scope');
    if (!write) {
      reads.push(path);
      if (path === '/review-documents/' + note.id) {
        if (state.throttle) {
          state.throttle = false;
          return Response.json({ error: { code: 'RATE_LIMITED' } }, { status: 429 });
        }
        return Response.json(note);
      }
      if (path === '/review-revisions/' + content.id) return Response.json(content);
      const pages = { '/semesters': [semester], '/courses': [course], '/class-sessions': [lesson],
        '/review-documents': (options.lose || options.truncated || options.throttle) && !state.created ? [] : [note] };
      if (path in pages) return Response.json({ items: pages[path as keyof typeof pages], next_cursor: null });
    }
    if (path === '/review-documents' && write) {
      note.title = payload.title;
      content.body_markdown = payload.body_markdown;
      state.created = true;
      if (state.fail) {
        state.fail = false;
        if (options.truncated) return new Response('{"id":', { status: 201 });
        throw new Error('lost receipt');
      }
      return Response.json(note, { status: 201 });
    }
    if (path === '/review-documents/' + note.id + '/personal-revisions' && write) {
      if (options.conflict) return Response.json({ error: { code: 'REVISION_CONFLICT' } }, { status: 409 });
      content.id = crypto.randomUUID();
      content.body_markdown = payload.body_markdown;
      note.revision++;
      note.latest_personal_revision_id = content.id;
      return Response.json(content, { status: 201 });
    }
    unexpected.push(path);
    return Response.json({}, { status: 405 });
  });
  return { user, session, writes, reads, unexpected, content, state };
}

it('requires a fresh TOTP proof and a password change before the first catalog read', async () => {
  const api = server({ signed: false, pending: true, admin: true });
  render(createElement(TextApp));
  await screen.findByLabelText('邮箱');
  expect(document.body.textContent).not.toMatch(/注册|录音|转写|恢复码/);
  fill('邮箱', api.user.email);
  fill('密码', 'test-only');
  click('登录');
  await screen.findByLabelText('验证器验证码');
  fill('验证器验证码', '123456');
  click('验证');
  await screen.findByLabelText('当前密码');
  expect(api.reads).toEqual([]);
  fill('当前密码', 'test-only');
  fill('新密码', 'a-long-test-only-password');
  fill('确认新密码', 'a-long-test-only-password');
  fill('验证器验证码', '654321');
  click('确认修改');
  await screen.findByText('密码已修改，请使用新密码重新登录。');
  expect(api.writes.map(item => item.path)).toEqual(['/auth/login', '/auth/login/mfa', '/auth/reauth', '/auth/password/change']);
  expect(api.writes[2].payload).toMatchObject({ mfa_code: '654321', operation: { purpose: 'changePassword',
    target: { kind: 'account', id: api.user.id }, candidate_parameters: { idempotency_key: api.writes[3].key } } });
  expect(api.reads).toEqual([]);
  expect(api.unexpected).toEqual([]);
});

it.each([{ lose: true }, { truncated: true }, { throttle: true }])('keeps the exact key and draft until a create has been verified %j', async options => {
  const api = server(options);
  render(createElement(TextApp));
  await screen.findByLabelText('笔记标题');
  fill('笔记标题', '新笔记');
  fill('笔记正文', '第一稿');
  click('保存笔记');
  await screen.findByText('核对原提交');
  expect(screen.queryByText('已保存')).toBeNull();
  expect(api.writes).toHaveLength(1);
  click('核对原提交');
  await screen.findByText('已保存');
  expect(api.writes[0]).toEqual(api.writes[1]);
  const first = api.content.id;
  fill('笔记正文', '第二稿');
  click('保存笔记');
  await screen.findByText('已保存');
  expect(api.writes[2].payload).toMatchObject({ body_markdown: '第二稿', personal_note: '备注', base_revision: 1, base_content_revision_id: first });
  expect(api.writes[2].key).not.toBe(api.writes[1].key);
  expect(api.reads).toContain('/review-revisions/' + api.content.id);
  click('退出登录');
  await screen.findByLabelText('邮箱');
  expect(screen.queryByLabelText('笔记正文')).toBeNull();
  expect(api.unexpected).toEqual([]);
});

it('retains conflicting text and never retries a stale personal revision automatically', async () => {
  const api = server({ conflict: true });
  render(createElement(TextApp));
  await screen.findByDisplayValue('草稿');
  fill('笔记正文', '另一版');
  click('保存笔记');
  await screen.findByText('另存为副本');
  expect(screen.getByDisplayValue('另一版')).toBeDefined();
  expect(screen.queryByText('已保存')).toBeNull();
  expect(api.writes).toHaveLength(1);
  click('另存为副本');
  await screen.findByText('已保存');
  expect(api.writes[1].path).toBe('/review-documents');
  expect(api.writes[1].payload).toMatchObject({ title: '课前复习（副本）', body_markdown: '另一版' });
  expect(api.unexpected).toEqual([]);
});

it('closes the workspace when another tab changes the session', async () => {
  const api = server();
  render(createElement(TextApp));
  await screen.findByDisplayValue('草稿');
  api.session.session_id = crypto.randomUUID();
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(screen.queryByLabelText('笔记正文')).toBeNull());
  expect(screen.getByText('重新打开')).toBeDefined();
  expect(api.writes).toEqual([]);
});
