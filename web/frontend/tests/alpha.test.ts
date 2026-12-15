// @vitest-environment jsdom
import { createHash, webcrypto } from 'node:crypto';
import { createElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import AuthWorkbench from '../src/app/AuthWorkbench';
import Workspace, { type WorkspaceHost } from '../src/app/Workspace';
import { AuthClient } from '../src/api/auth-client';
import { ApiClientError, createApiClient } from '../src/api/client';
import { createHttpAdminReauth } from '../src/features/admin';
import { AppDataProvider, useQuestionLibrary, useQuestionsFor, type AppData } from '../src/features/data';
import { captureInput } from '../src/app/capture-source';
import { backgroundAllowed, useBackgroundPreference } from '../src/capture/background-preference';
import { OFFLINE_ENABLED } from '../src/app/OfflinePanel';
import { CourseList } from '../src/pages/courses/CourseList';
import { ClassroomLive } from '../src/pages/classroom/ClassroomLive';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';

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
const signupStatus = {
  enabled: true, privacy_version: 'alpha-privacy-v2', terms_version: 'alpha-terms-v1',
  cooldown_seconds: 60, expires_in: 600,
};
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

it.each([false, null])('keeps login independent of closed or unavailable public registration (%s)', async enabled => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    calls.push(input);
    if (input.endsWith('/auth/csrf')) return Response.json({ csrf_token: 'a'.repeat(43) });
    if (enabled === false && input.endsWith('/alpha-registration/status')) return Response.json({ ...signupStatus, enabled });
    return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
  });
  history.replaceState(null, '', '/reset-password#token=' + 'x'.repeat(43));
  open();
  await screen.findByRole('heading', { name: '登录课间' });
  expect(location.pathname + location.hash).toBe('/');
  await screen.findByText(enabled === false ? /暂未开放新账号注册/ : /暂时无法确认注册状态/);
  expect(screen.queryByRole('button', { name: '注册账号' })).toBeNull();
  expect((screen.getByRole('button', { name: '登录' }) as HTMLButtonElement).disabled).toBe(false);
  for (const name of ['用户协议', '隐私协议']) {
    fireEvent.click(screen.getByRole('button', { name }));
    const document = await screen.findByRole('dialog', { name });
    expect(document.textContent).toContain(name === '用户协议' ? '课堂录音与他人权益' : '你的选择与权利');
    fireEvent.click(within(document).getByRole('button', { name: '返回' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  }
  expect(document.body.textContent).not.toMatch(/邀请|找回密码|忘记密码|恢复码/);
  expect(captureInput).toBeNull();
  expect(OFFLINE_ENABLED).toBe(true);
  expect(calls).toEqual(['/api/web/v1/auth/session', '/api/web/v1/auth/csrf', '/api/web/v1/alpha-registration/status']);
});

it.each([{ terms_version: 'alpha-terms-v0' }, { privacy_version: 'alpha-privacy-v1' },
  { cooldown_seconds: 0 }, { expires_in: 600.5 }])('keeps signup closed on an incompatible status (%o)', async edit => {
  vi.stubGlobal('fetch', async (input: string) => {
    if (input.endsWith('/auth/csrf')) return Response.json({ csrf_token: 'a'.repeat(43) });
    if (input.endsWith('/alpha-registration/status')) return Response.json({ ...signupStatus, ...edit });
    return Response.json({}, { status: 401 });
  });
  open();
  await screen.findByText(/暂时无法确认注册状态/);
  expect(screen.queryByRole('button', { name: '注册账号' })).toBeNull();
  expect((screen.getByRole('button', { name: '登录' }) as HTMLButtonElement).disabled).toBe(false);
});

it('keeps the last issued code usable after refreshing at the site send limit', async () => {
  vi.stubGlobal('fetch', async (input: string) => {
    if (input.endsWith('/auth/csrf')) return Response.json({ csrf_token: 'a'.repeat(43) });
    if (input.endsWith('/alpha-registration/status')) return Response.json({ ...signupStatus, enabled: false, verify_only: true });
    return Response.json({}, { status: 401 });
  });
  open();
  fireEvent.click(await screen.findByRole('button', { name: '已有验证码' }));
  expect(screen.queryByRole('button', { name: '发送验证码' })).toBeNull();
  expect(screen.getByLabelText('邮箱验证码')).toBeTruthy();
  expect(screen.getAllByRole('checkbox')).toHaveLength(2);
});

it('sends one email code, verifies both agreements and returns to a clean login after registration', async () => {
  const writes: Array<{ path: string; body: unknown; headers: Headers }> = [];
  const csrf = 'c'.repeat(43);
  const { privacy_version, terms_version } = signupStatus;
  const email = 'signup@example.test';
  const password = 'mock-signup-873';
  let signedIn = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = url.replace('/api/web/v1', '');
    if (path === '/auth/session') return signedIn ? response('0', { ...student, email }) : Response.json({}, { status: 401 });
    if (path === '/auth/csrf') return Response.json({ csrf_token: csrf });
    if (path === '/alpha-registration/status') return Response.json(signupStatus);
    if (path === '/me') return Response.json({ ...student, email });
    if (init.method === 'POST') writes.push({ path, body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    if (path === '/alpha-registration/code') return Response.json({ accepted: true, cooldown_seconds: 35, expires_in: 125 });
    if (path === '/alpha-registration/register') return Response.json({ accepted: true });
    if (path === '/auth/login') {
      signedIn = true;
      return Response.json({ state: 'authenticated', challenge_id: null, user: { ...student, email },
        device_id: session.device_id, csrf_token: session.csrf_token });
    }
    return Response.json(empty);
  });
  open();
  fireEvent.click(await screen.findByRole('button', { name: '注册账号' }));
  expect(document.body.textContent).not.toContain('邀请码');
  const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fill('邮箱', email);
  fireEvent.click(screen.getByRole('button', { name: '发送验证码' }));
  const cooldown = await screen.findByRole('button', { name: /秒后重发/ });
  expect((cooldown as HTMLButtonElement).disabled).toBe(true);
  expect(cooldown.textContent).toMatch(/^3[45] 秒后重发/);
  expect(screen.getByRole('status').textContent).toContain('125 秒');
  fireEvent.click(cooldown);
  fill('邮箱验证码', '301728');
  fill('设置密码', password);
  fill('确认密码', password);
  const terms = screen.getByLabelText('我已阅读并同意《用户协议》') as HTMLInputElement;
  const privacy = screen.getByLabelText('我已阅读并同意《隐私协议》') as HTMLInputElement;
  expect([terms.checked, privacy.checked]).toEqual([false, false]);
  fireEvent.click(screen.getByRole('button', { name: '隐私协议' }));
  const dialog = await screen.findByRole('dialog', { name: '隐私协议' });
  expect(dialog.textContent).toContain(privacy_version);
  fireEvent.click(within(dialog).getByRole('button', { name: '返回' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect([terms.checked, privacy.checked]).toEqual([false, false]);
  expect((screen.getByLabelText('邮箱验证码') as HTMLInputElement).value).toBe('301728');
  const submit = screen.getByRole('button', { name: '完成注册' });
  fireEvent.submit(submit.closest('form')!);
  expect(writes).toHaveLength(1);
  expect(screen.getByRole('alert').textContent).toContain('请先阅读并同意');
  for (const checkbox of [terms, privacy]) {
    fireEvent.click(checkbox);
    fireEvent.submit(submit.closest('form')!);
    expect(writes).toHaveLength(1);
    fireEvent.click(checkbox);
  }
  fireEvent.click(terms);
  fireEvent.click(privacy);
  fireEvent.click(submit);
  await screen.findByText(/邮箱验证完成。新账号请用刚设置的密码登录，已有账号仍使用原密码/);
  expect(writes.map(write => write.path)).toEqual(['/alpha-registration/code', '/alpha-registration/register']);
  expect(writes[0].body).toEqual({ email });
  expect(writes[1].body).toEqual({ email, code: '301728', password, privacy_version, privacy_accepted: true,
    terms_version, terms_accepted: true });
  expect(new Set(writes.map(write => write.headers.get('Idempotency-Key'))).size).toBe(2);
  for (const { headers } of writes) {
    expect(headers.get('X-CSRF-Token')).toBe(csrf);
    expect(headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.get('Content-Type')).toBe('application/json');
  }
  expect((screen.getByLabelText('邮箱') as HTMLInputElement).value).toBe(email);
  expect((screen.getByLabelText('密码') as HTMLInputElement).value).toBe('');
  fill('密码', password);
  fireEvent.click(screen.getByRole('button', { name: '登录' }));
  await screen.findByTestId('desktop-nav');
  expect(writes[2].path).toBe('/auth/login');
});

it('drops a code on an email change and does not disclose or retry registration errors', async () => {
  let sends = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/auth/session')) return Response.json({}, { status: 401 });
    if (url.endsWith('/auth/csrf')) return Response.json({ csrf_token: 'c'.repeat(43) });
    if (url.endsWith('/alpha-registration/status')) return Response.json(signupStatus);
    sends++;
    return Response.json({ code: 'account-exists-private' }, { status: 429 });
  });
  open();
  fireEvent.click(await screen.findByRole('button', { name: '注册账号' }));
  fireEvent.change(screen.getByLabelText('邮箱验证码'), { target: { value: '334455' } });
  const consents = screen.getAllByRole('checkbox') as HTMLInputElement[];
  expect(consents).toHaveLength(2);
  consents.forEach(box => fireEvent.click(box));
  expect(consents.every(box => box.checked)).toBe(true);
  fireEvent.change(screen.getByLabelText('邮箱'), { target: { value: 'other@example.test' } });
  expect((screen.getByLabelText('邮箱验证码') as HTMLInputElement).value).toBe('');
  expect(consents.some(box => box.checked)).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '发送验证码' }));
  await screen.findByText(/操作过于频繁/);
  expect(document.body.textContent).not.toContain('account-exists-private');
  fireEvent.click(screen.getByRole('button', { name: '返回登录' }));
  fireEvent.click(await screen.findByRole('button', { name: '注册账号' }));
  expect((screen.getByRole('button', { name: /秒后重发/ }) as HTMLButtonElement).disabled).toBe(true);
  expect(sends).toBe(1);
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

it.each(['network', 'http', 'invalid_response'] as const)('keeps cached questions only through a transport outage (%s)', async kind => {
  const id = crypto.randomUUID();
  const accountKey = 'synthetic-session';
  const query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const item = { id: crypto.randomUUID(), class_session_id: id, question: '合成问题' };
  query.setQueryData(['account', accountKey, 'questions', id], { items: [item], next_cursor: null });
  const questions = vi.fn(async () => { throw new ApiClientError(kind, kind === 'http' ? 403 : undefined); });
  const app = { accountKey, api: { questions } } as unknown as AppData;
  const { result } = renderHook(() => useQuestionsFor([id, id]), {
    wrapper: ({ children }) => createElement(QueryClientProvider, { client: query },
      createElement(AppDataProvider, { value: app, children })),
  });
  await waitFor(() => expect(result.current.error).toBe(true));
  expect(questions).toHaveBeenCalledOnce();
  expect(result.current.items).toEqual(kind === 'network' ? [item] : []);
});

it('shares one question read across thirty classrooms and immediately hides removed rooms', async () => {
  const ids = Array.from({ length: 30 }, () => crypto.randomUUID());
  const items = Array.from({ length: 80 }, (_, i) => ({ id: String(i), class_session_id: ids[i % ids.length] }));
  const allQuestions = vi.fn(async () => ({ items, next_cursor: null }));
  const app = { accountKey: 'synthetic:1', api: { allQuestions } } as unknown as AppData;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const { result, rerender } = renderHook((rooms: string[]) => useQuestionLibrary(rooms), {
    initialProps: [] as string[],
    wrapper: ({ children }) => createElement(QueryClientProvider, { client },
      createElement(AppDataProvider, { value: app, children })),
  });
  expect(allQuestions).not.toHaveBeenCalled();
  rerender(ids);
  await waitFor(() => expect(result.current.items).toHaveLength(80));
  rerender(ids.slice(1));
  expect(result.current.items).toEqual(items.filter(item => item.class_session_id !== ids[0]));
  rerender([]);
  expect(result.current.items).toEqual([]);
  expect(result.current.pending).toBe(false);
  expect(allQuestions).toHaveBeenCalledOnce();
});

it('waits for a valid course search and does not navigate again for trailing whitespace', async () => {
  const query = '𠮷'.repeat(200);
  const invalid = query + '末';
  const term = { id: crypto.randomUUID(), name: '合成学期', archived: false, created_at: at, starts_on: null };
  const semesters = async () => ({ items: [term], next_cursor: null });
  const courses = vi.fn<(query: { q?: string }) => Promise<typeof empty>>(async () => empty);
  const value = { accountKey: 'synthetic:search', online: true, api: { courses, semesters } } as unknown as AppData;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const router = createMemoryRouter([{ path: '/courses', element: createElement(CourseList) }],
    { initialEntries: ['/courses?' + new URLSearchParams({ q: invalid, sort: 'name' })] });
  const page = render(createElement(QueryClientProvider, { client },
    createElement(AppDataProvider, { value, children: createElement(RouterProvider, { router }) })));
  try {
    const input = await screen.findByLabelText('搜索课程') as HTMLInputElement;
    expect(input.hasAttribute('maxlength')).toBe(false);
    expect(input.value).toBe(invalid);
    expect(screen.getByRole('alert').textContent).toContain('200');
    expect(courses).not.toHaveBeenCalled();
    vi.useFakeTimers();
    const advance = () => act(async () => { await vi.advanceTimersByTimeAsync(400); });
    fireEvent.change(input, { target: { value: query } });
    await advance();
    const saved = router.state.location;
    expect(new URLSearchParams(saved.search).get('q')).toBe(query);
    expect(new URLSearchParams(saved.search).get('sort')).toBe('name');
    expect(courses).toHaveBeenCalledOnce();
    expect(courses.mock.calls[0][0].q).toBe(query);
    fireEvent.change(input, { target: { value: query + '  ' } });
    await advance();
    expect(router.state.location.key).toBe(saved.key);
    fireEvent.change(input, { target: { value: invalid } });
    await advance();
    expect(input.value).toBe(invalid);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(router.state.location.key).toBe(saved.key);
    expect(courses).toHaveBeenCalledOnce();
  } finally {
    page.unmount(); router.dispose(); client.clear(); vi.useRealTimers();
  }
});

it('requires a new choice for a missing course and retries a mismatched creation receipt with its original key', async () => {
  const first = { id: crypto.randomUUID(), name: '第一门课', archived: false };
  const other = { id: crypto.randomUUID(), name: '第二门课', archived: false };
  const id = crypto.randomUUID();
  const title = '𠮷'.repeat(200);
  const writes: { key: string | null; course_id: string; title: string }[] = [];
  const room = { id, course_id: other.id, title, deleted_at: null, capture_ended_at: null,
    flows: { capture: 'idle', upload: 'pending', asr: 'idle', ai: 'idle', sync: 'synced' } };
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input, location.href);
    const path = url.pathname.replace('/api/web/v1', '');
    if (path === '/auth/session') return response('0');
    if (path === '/me') return Response.json(student);
    if (path === '/courses') {
      const next = url.searchParams.get('cursor') === 'more';
      return Response.json({ items: [next ? other : first], next_cursor: next ? null : 'more' });
    }
    if (path === '/class-sessions' && init.method === 'POST') {
      writes.push({ ...JSON.parse(String(init.body)), key: new Headers(init.headers).get('Idempotency-Key') });
      return Response.json(writes.length === 1 ? { ...room, course_id: first.id } : room, { status: 201 });
    }
    if (path === '/class-sessions/' + id) return Response.json(room);
    if (path === '/courses/' + other.id) return Response.json(other);
    return Response.json(empty);
  });
  history.replaceState(null, '', '/classrooms?course=' + crypto.randomUUID());
  open();
  const course = await screen.findByRole('combobox', { name: '课程' }) as HTMLSelectElement;
  const field = screen.getByLabelText('课堂标题') as HTMLInputElement;
  const submit = screen.getByRole('button', { name: '创建并进入课堂' }) as HTMLButtonElement;
  expect(course.value).toBe('');
  expect(field.hasAttribute('maxlength')).toBe(false);
  fireEvent.change(field, { target: { value: title } });
  expect(submit.disabled).toBe(true);
  fireEvent.submit(submit.form!);
  expect(writes).toHaveLength(0);
  fireEvent.change(course, { target: { value: other.id } });
  fireEvent.change(field, { target: { value: title + '末' } });
  expect(submit.disabled).toBe(true);
  expect(screen.getByText(/课堂标题最多 200 字/)).toBeTruthy();
  fireEvent.change(field, { target: { value: title } });
  fireEvent.submit(submit.form!);
  fireEvent.submit(submit.form!);
  await screen.findByText(/课堂创建结果尚未确认/);
  expect(location.pathname).toBe('/classrooms');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ course_id: other.id, title, key: expect.any(String) });
  fireEvent.click(submit);
  await screen.findByTestId('classroom-studio');
  expect(location.pathname).toBe('/classrooms/' + id + '/live');
  expect(writes).toEqual([writes[0], writes[0]]);
});

function openStudio(capture: 'idle' | 'recording' | 'paused', unavailable?: 'deleted' | 'mismatch',
  route: 'live' | 'record' | 'review' = 'live', read?: (path: string) => Promise<Response> | undefined) {
  const id = crypto.randomUUID(), courseId = crypto.randomUUID();
  const paths: string[] = [];
  const room = { id: unavailable === 'mismatch' ? crypto.randomUUID() : id, course_id: courseId, title: '合成课堂',
    deleted_at: unavailable === 'deleted' ? at : null, capture_ended_at: null,
    flows: { capture, upload: 'pending', asr: 'idle', ai: 'idle', sync: 'synced' } };
  vi.stubGlobal('fetch', async (input: string) => {
    const path = new URL(input, location.href).pathname.replace('/api/web/v1', '');
    paths.push(path);
    if (path === '/auth/session') return response('0');
    if (path === '/me') return Response.json(student);
    if (path === '/class-sessions/' + id) return Response.json(room);
    if (path === '/courses/' + courseId) return Response.json({ id: courseId, name: '合成课程' });
    return read?.(path) ?? Response.json(empty);
  });
  history.replaceState(null, '', '/classrooms/' + id + '/' + route);
  open();
  return { paths, id, courseId };
}

it.each(['idle', 'recording', 'paused'] as const)('loads the invited studio without fetching unused capture data (%s)', async capture => {
  const { paths, id, courseId } = openStudio(capture);
  const studio = within(await screen.findByTestId('classroom-studio'));
  await studio.findByRole('button', { name: '切换课程，合成课程' });
  expect((studio.getByRole('button', { name: '开始录音' }) as HTMLButtonElement).disabled).toBe(capture !== 'idle');
  expect(paths).toContain('/courses/' + courseId + '/materials');
  expect(paths).not.toContain('/class-sessions/' + id + '/slides');
  expect(paths).not.toContain('/me/preferences');
  expect(paths.some(path => path.includes('/transcript') || path.includes('/alpha-cloud/'))).toBe(false);
});

it('keeps the mounted studio read-only on a temporary refresh error, but drops it on denial', async () => {
  const id = crypto.randomUUID(), course_id = crypto.randomUUID();
  let status = 200;
  const classSession = vi.fn(async () => {
    if (status !== 200) throw new ApiClientError('http', status);
    return { id, course_id, title: '回读课堂', deleted_at: null, capture_ended_at: null, flows: { capture: 'idle' } };
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const value = {
    accountKey: 'test', online: true, classroom: createViewerClassroomShell('test'),
    api: { classSession, course: async () => ({ id: course_id, name: '合成课程' }),
      courses: async () => empty, classSessions: async () => empty, materials: async () => empty },
  } as unknown as AppData;
  const router = createMemoryRouter([{ path: '/:classId', element: createElement(ClassroomLive) }], { initialEntries: ['/' + id] });
  const page = render(createElement(QueryClientProvider, { client }, createElement(AppDataProvider, {
    value, children: createElement(RouterProvider, { router }),
  })));
  const refresh = async (code: number) => {
    status = code;
    await act(async () => { await client.invalidateQueries({ queryKey: ['account', 'test', 'class-session', id] }); });
  };
  try {
    const original = await screen.findByTestId('classroom-studio');
    fireEvent.click(screen.getByRole('button', { name: '专注模式' }));
    for (const code of [429, 503]) {
      await refresh(code);
      const retry = await screen.findByRole('button', { name: '重新读取课堂' });
      expect(screen.getByTestId('classroom-studio')).toBe(original);
      expect(original.dataset.focus).toBe('true');
      status = 200;
      fireEvent.click(retry);
      await waitFor(() => expect(screen.queryByText('重新读取课堂')).toBeNull());
      expect(screen.getByTestId('classroom-studio')).toBe(original);
    }
    await refresh(403);
    await screen.findByRole('link', { name: '返回课堂入口' });
    expect(screen.queryByTestId('classroom-studio')).toBeNull();
    expect(screen.queryByText('回读课堂')).toBeNull();
  } finally { page.unmount(); router.dispose(); client.clear(); }
});

it('clears only the revoked classroom including pending note snapshots and empty edit markers', () => {
  const { drafts } = createViewerClassroomShell('test');
  drafts.set('AB', 'new-note-intent', 'sent', 'new-note');
  drafts.set('AB', 'new-note-body', 'draft', 'new-note');
  drafts.set('AB', 'new-note-body', '', 'new-note');
  drafts.set('ABC', 'new-note-body', 'keep', 'new-note');
  drafts.clearClass('ab');
  expect(drafts.get('AB', 'new-note-intent')).toBe('');
  expect(drafts.pendingEdits('ab')).toBe(0);
  expect(drafts.get('ABC', 'new-note-body')).toBe('keep');
  expect(drafts.pendingEdits()).toBe(1);
});

it.each(['deleted', 'mismatch'] as const)('keeps an unavailable classroom out of the studio (%s)', async reason => {
  const { paths, courseId } = openStudio('idle', reason);
  await screen.findByRole('link', { name: '返回课堂入口' });
  expect(screen.queryByTestId('classroom-studio')).toBeNull();
  expect(screen.queryByText('合成课堂')).toBeNull();
  expect(paths).not.toContain('/courses/' + courseId);
  expect(paths).not.toContain('/courses/' + courseId + '/materials');
});

it.each([
  ['record', 'deleted'], ['record', 'mismatch'], ['review', 'deleted'], ['review', 'mismatch'],
] as const)('does not read related content for %s when the classroom is unavailable (%s)', async (route, reason) => {
  const { paths, id, courseId } = openStudio('idle', reason, route);
  await screen.findByRole('link', { name: route === 'record' ? '返回课堂入口' : '返回复习' });
  expect(screen.queryByText('合成课堂')).toBeNull();
  expect(paths).not.toContain('/courses/' + courseId);
  expect(paths.some(path => path.startsWith('/class-sessions/' + id + '/'))).toBe(false);
  expect(paths).not.toContain('/questions');
  expect(paths).not.toContain('/review-documents');
});

it('keeps the loading, empty and wrong-class states distinct on a local classroom record', async () => {
  let finishMarks!: (value: Response) => void;
  let finishQuestions!: (value: Response) => void;
  const { paths } = openStudio('idle', undefined, 'record', path => {
    if (path.endsWith('/marks')) return new Promise(resolve => { finishMarks = resolve; });
    if (path === '/questions') return new Promise(resolve => { finishQuestions = resolve; });
  });
  await screen.findByText('正在读取标记…');
  expect(screen.getByText('正在读取问题…')).toBeTruthy();
  expect(screen.queryByText('没有标记。')).toBeNull();
  expect(screen.queryByText('没有问题。')).toBeNull();
  expect(screen.queryByTestId('classroom-flows')).toBeNull();
  expect(screen.getByTestId('audio-status').textContent).toContain('本机录音');
  await waitFor(() => expect(paths).toContain('/questions'));
  finishMarks(Response.json({ items: [{ id: crypto.randomUUID(), class_session_id: crypto.randomUUID(), note: '别的课堂' }], next_cursor: null }));
  finishQuestions(Response.json(empty));
  await screen.findByText('无法核对标记所属的课堂。');
  await screen.findByText('没有问题。');
  expect(document.body.textContent).not.toContain('别的课堂');
  expect(paths.some(path => path.includes('/transcript') || path.includes('/alpha-cloud/'))).toBe(false);
});

function openMaterials(scenario: 'normal' | 'other-course' | 'other-receipt' | 'conflict') {
  const id = crypto.randomUUID();
  const path = '/courses/' + id;
  const reads: string[] = [];
  const writes: { base_revision: number; glossary: { term: string; meaning: string }[] }[] = [];
  const info = { id, name: '合成课程', language: 'zh', class_session_count: 1, icon_token: 'book', color_token: 'blue' };
  const material = { id: crypto.randomUUID(), course_id: id, revision: 2, language: 'zh', glossary: [], syllabus: '合成大纲' };
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input, location.href);
    const route = url.pathname.replace('/api/web/v1', '');
    if (route === '/auth/session') return response('0');
    if (route === '/me') return Response.json(student);
    if (route === path) return Response.json(scenario === 'other-course' ? { ...info, id: crypto.randomUUID() } : info);
    if (route !== path + '/materials') return Response.json(empty);
    if (init.method !== 'POST') {
      reads.push(url.search);
      const current = scenario === 'conflict' && writes.length ? { ...material, revision: 3, syllabus: '外部新版本' } : material;
      return Response.json({ items: [current], next_cursor: 'earlier' });
    }
    const body = JSON.parse(String(init.body));
    writes.push(body);
    if (scenario === 'conflict' && writes.length === 1) return Response.json({ error: { code: 'REVISION_CONFLICT' } }, { status: 409 });
    return Response.json({ ...material, id: crypto.randomUUID(), revision: body.base_revision + 1, syllabus: body.syllabus,
      glossary: scenario === 'other-receipt' ? [] : body.glossary, language: body.language }, { status: 201 });
  });
  history.replaceState(null, '', path + '/materials');
  open();
  return { reads, writes };
}

it('does not open the material editor for a mismatched course', async () => {
  const { reads } = openMaterials('other-course');
  await screen.findByRole('heading', { name: '无法读取课程' });
  expect(screen.queryByText('合成课程')).toBeNull();
  expect(reads).toEqual([]);
});

it.each(['normal', 'other-receipt'] as const)('requests only the current material and never silently drops a definition (%s)', async scenario => {
  const { reads, writes } = openMaterials(scenario);
  fireEvent.click(await screen.findByRole('button', { name: '添加术语' }));
  expect(reads).toEqual(['?limit=1']);
  const definition = screen.getByLabelText('释义 1') as HTMLInputElement;
  fireEvent.change(definition, { target: { value: '增加一单位产出所需的额外成本' } });
  const save = screen.getByRole('button', { name: '保存资料' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  expect(screen.getByText(/第 1 行只有释义/)).toBeTruthy();
  fireEvent.submit(save.form!);
  expect(writes).toHaveLength(0);
  fireEvent.change(screen.getByLabelText('术语 1'), { target: { value: '边际成本' } });
  fireEvent.click(save);
  if (scenario === 'normal') await screen.findByText('已保存到云端（版本 3）。');
  else {
    await screen.findByText(/服务返回了无法识别的结果/);
    expect(screen.queryByText(/已保存到云端/)).toBeNull();
  }
  expect(definition.value).toBe('增加一单位产出所需的额外成本');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ base_revision: 2, glossary: [{ term: '边际成本', meaning: definition.value }] });
});

it('keeps the whole pasted syllabus and glossary visible and counts non-BMP characters once', async () => {
  const { writes } = openMaterials('normal');
  fireEvent.click(await screen.findByRole('button', { name: '添加术语' }));
  const syllabus = screen.getByLabelText('课程大纲') as HTMLTextAreaElement;
  const term = screen.getByLabelText('术语 1') as HTMLInputElement;
  const meaning = screen.getByLabelText('释义 1') as HTMLInputElement;
  const save = screen.getByRole('button', { name: '保存资料' }) as HTMLButtonElement;
  const text = '𠮷'.repeat(120_000);
  const name = '𠮷'.repeat(160);
  const definition = '📚'.repeat(1000);
  for (const [field, value, message] of [
    [syllabus, text, /大纲最多 12 万字/],
    [term, name, /第 1 行术语最多 160 字/],
    [meaning, definition, /第 1 行释义最多 1000 字/],
  ] as const) {
    expect(field.hasAttribute('maxlength')).toBe(false);
    fireEvent.change(field, { target: { value: value + '末' } });
    expect(field.value).toBe(value + '末');
    expect(screen.getByText(message)).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.submit(save.form!);
    expect(writes).toHaveLength(0);
    fireEvent.change(field, { target: { value } });
    expect(save.disabled).toBe(false);
  }
  fireEvent.change(meaning, { target: { value: '坏\ud800' } });
  expect(screen.getByText(/第 1 行含无效字符/)).toBeTruthy();
  expect(save.disabled).toBe(true);
  fireEvent.change(meaning, { target: { value: definition } });
  fireEvent.click(save);
  await screen.findByText('已保存到云端（版本 3）。');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ syllabus: text, glossary: [{ term: name, meaning: definition }] });
});

it('uses the new material revision only when overwrite was explicitly selected', async () => {
  const { writes } = openMaterials('conflict');
  const field = await screen.findByLabelText('课程大纲') as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: '我新写的大纲' } });
  fireEvent.click(screen.getByRole('button', { name: '保存资料' }));
  await screen.findByText('外部新版本');
  expect(field.value).toBe('我新写的大纲');
  fireEvent.submit(field.form!);
  expect(writes).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '以我的输入覆盖最新版本' }));
  await screen.findByText('已保存到云端（版本 4）。');
  expect(writes.map(write => write.base_revision)).toEqual([2, 3]);
  expect(field.value).toBe('我新写的大纲');
});

it.each(['users', 'invites', 'usage', 'runtime', 'api'])('keeps the account check on direct navigation to the %s admin screen', async section => {
  const paths: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const path = new URL(input, location.href).pathname.replace('/api/web/v1', '');
    paths.push(path);
    if (path === '/auth/session') return response('0');
    return Response.json(path === '/me' ? student : empty);
  });
  history.replaceState(null, '', '/admin/' + section);
  open();
  await screen.findByTestId('admin-denied');
  expect(paths).toContain('/me');
  expect(paths.some(path => path.startsWith('/admin/') || path.startsWith('/alpha-cloud/'))).toBe(false);
});

const backgroundKey = (id: string) => 'classroom-os.background.v1.' + createHash('sha256').update('background:v1:' + id).digest('hex');

it('keeps the background switch local to a browser account and never starts recording or transcription', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const path = new URL(input, location.href).pathname.replace('/api/web/v1', '');
    calls.push(path);
    if (path === '/auth/session') return response('0');
    if (path === '/me') return Response.json(student);
    return Response.json(empty);
  });
  const getUserMedia = vi.fn();
  const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  try {
    history.replaceState(null, '', '/settings/privacy');
    open();
    const toggle = await screen.findByRole('checkbox', { name: '允许后台录音' }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(screen.getByText(/实时转写须另行确认/)).toBeDefined();
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(backgroundAllowed(student.id)).toBe(false);
    expect(localStorage.getItem(backgroundKey(student.id))).toBe('0');
    const saved = JSON.stringify(localStorage);
    for (const value of [student.id, student.email, session.session_id, session.csrf_token]) expect(saved).not.toContain(value);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(calls.some(path => path.startsWith('/alpha-cloud/') || path.includes('/capture/'))).toBe(false);
  } finally {
    if (original) Object.defineProperty(navigator, 'mediaDevices', original);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});

it('respects persisted opt-outs on mount, account changes, local toggles and other tabs', () => {
  const owner = crypto.randomUUID(), peer = crypto.randomUUID();
  const key = backgroundKey(owner);
  localStorage.setItem(key, '0');
  const hook = renderHook((id: string) => useBackgroundPreference(id), { initialProps: owner });
  expect(hook.result.current.enabled).toBe(false);
  hook.rerender(peer);
  expect(hook.result.current.enabled).toBe(true);
  act(() => hook.result.current.setEnabled(false));
  expect(localStorage.getItem(backgroundKey(peer))).toBe('0');
  hook.rerender(owner);
  const second = renderHook(() => useBackgroundPreference(owner));
  act(() => hook.result.current.setEnabled(true));
  expect(second.result.current.enabled).toBe(true);
  expect(backgroundAllowed(peer)).toBe(false);
  const enabled = localStorage.getItem(key);
  expect(enabled).toMatch(/^1:[0-9a-f-]{36}$/);
  act(() => {
    localStorage.setItem(key, '0');
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: '0', oldValue: enabled }));
  });
  expect(hook.result.current.enabled).toBe(false);
  expect(second.result.current.enabled).toBe(false);
  expect(backgroundAllowed(owner)).toBe(false);
});

it('fails closed for invalid or unavailable device preferences and a failed opt-out', () => {
  const owner = crypto.randomUUID();
  localStorage.setItem(backgroundKey(owner), 'malformed');
  const { result } = renderHook(() => useBackgroundPreference(owner));
  expect(result.current.enabled).toBe(false);
  expect(result.current.error).not.toBe('');
  act(() => result.current.setEnabled(true));
  expect(result.current).toMatchObject({ enabled: true, error: '' });
  const fail = () => { throw new DOMException('blocked', 'SecurityError'); };
  const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(fail);
  try { expect(backgroundAllowed(owner)).toBe(false); } finally { get.mockRestore(); }
  const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(fail);
  try { act(() => result.current.setEnabled(false)); } finally { set.mockRestore(); }
  expect(result.current.enabled).toBe(false);
  expect(result.current.error).toContain('保存失败');
  expect(backgroundAllowed(owner)).toBe(false);
  act(() => result.current.setEnabled(false));
  expect(result.current).toMatchObject({ enabled: false, error: '' });
});

it('displays personal usage beyond legacy limits without reporting a billing pause', async () => {
  vi.stubGlobal('fetch', async (input: string) => {
    const path = new URL(input, location.href).pathname.replace('/api/web/v1', '');
    if (path === '/auth/session') return response('0');
    if (path === '/me') return Response.json(student);
    if (path === '/me/quota') {
      const period = { period_start: at, period_end: '2027-01-01T00:00:00Z', limit: 0, remaining: 0 };
      return Response.json({ platform_billing_state: 'blocked100', asr_enabled: false, ai_enabled: false, buckets: [
        { ...period, kind: 'interactive_month_count', settled: 24, reserved: 2, submitted: 1, unknown: 4 },
        { ...period, kind: 'asr_month_ms', settled: 7000, reserved: 1000, submitted: 1000, unknown: 3000 },
      ] });
    }
    return Response.json(empty);
  });
  history.replaceState(null, '', '/settings/usage');
  open();
  const usage = await screen.findByTestId('quota');
  expect(screen.getByRole('link', { name: '个人用量' })).toBeDefined();
  expect(usage.textContent).toContain('已结算 24 次 · 处理中 3 次 · 结果未知 4 次');
  expect(usage.textContent).toContain('已结算 7 秒 · 处理中 2 秒 · 结果未知 3 秒');
  expect(usage.textContent).toContain('不设使用额度');
  expect(usage.textContent).not.toMatch(/剩余|上限|暂停|预算|配额/);
});

it('keeps monthly provider meters separate from the cost ledger and groups all pages by account, model or date', async () => {
  const me = { ...student, id: crypto.randomUUID(), role: 'admin', mfa_enabled: true };
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input, location.href);
    const path = url.pathname.replace('/api/web/v1', '');
    if (path === '/auth/session') return response('0', me);
    if (path === '/me') return Response.json(me);
    if (path === '/alpha-cloud/usage') {
      requests.push(url.search);
      expect(new Headers(init.headers).get('X-CSRF-Token')).toBe(session.csrf_token);
      expect(init.method).toBe('GET');
      const month = url.searchParams.get('month')!;
      const cursor = month.replace('-', '') + '01' + 'a'.repeat(64);
      const item = { day: month + '-01', user_id: student.id, email: student.email, kind: 'ai', model: 'model-a',
        requests: 3, reported: 1, missing: 1, pending: 1, input_tokens: 12, output_tokens: 4, total_tokens: 16, asr_seconds: null };
      if (!url.searchParams.has('cursor')) return Response.json({ month, next_cursor: cursor, items: [item] });
      expect(url.searchParams.get('cursor')).toBe(cursor);
      return Response.json({ month, next_cursor: null, items: [
        { ...item, day: month + '-02', user_id: me.id, email: null, input_tokens: 20, output_tokens: 9, total_tokens: 29 },
        { ...item, kind: 'asr', model: 'voice-a', input_tokens: null, output_tokens: null, total_tokens: null, asr_seconds: 32 },
      ] });
    }
    if (path === '/admin/usage') return Response.json({
      period_start: at, period_end: '2027-01-01T00:00:00Z', price_version: 'multiple-or-unreconciled',
      budget_microyuan: '0', safety_reserve_microyuan: '0', fixed_and_accrued_microyuan: '1000000',
      settled_microyuan: '2000000', reserved_microyuan: '3000000', unknown_microyuan: '4000000', ledger_reconciled_at: null,
    });
    return Response.json(empty);
  });
  history.replaceState(null, '', '/admin/usage');
  open();
  const ledger = await screen.findByTestId('admin-usage');
  expect(ledger.closest('details')?.open).toBe(false);
  expect(ledger.textContent).toContain('已结算¥2.00');
  expect(ledger.textContent).toContain('处理中（预留）¥3.00');
  expect(ledger.textContent).toContain('结果未知¥4.00');
  expect(ledger.textContent).toContain('风险合计¥10.00');
  expect(ledger.textContent).toContain('实际收费以服务商账单为准');
  expect(ledger.textContent).not.toMatch(/新任务可用|预算|暂停|提醒线/);
  expect(within(ledger).queryByRole('meter')).toBeNull();
  const totals = await screen.findByTestId('provider-usage-totals');
  expect(totals.textContent).toContain('输入 Token32输出 Token13合计 Token45转写时长（秒）32');
  const table = screen.getByRole('table', { name: '按账号汇总' });
  expect(table.textContent).toContain('已清除账号');
  expect(table.textContent).toContain('未提供');
  const totalCells = [...table.querySelectorAll('tfoot td')];
  expect(totalCells.map(cell => cell.lastElementChild?.textContent)).toEqual(['32', '13', '45', '32', '3', '3', '3']);
  expect(totalCells.map(cell => cell.querySelector('[aria-hidden="true"]')?.textContent)).toEqual(
    [...table.querySelectorAll('thead th')].slice(1).map(cell => cell.textContent));
  const group = screen.getByRole('combobox', { name: '汇总方式' });
  fireEvent.change(group, { target: { value: 'model' } });
  expect(screen.getByRole('table', { name: '按模型汇总' }).textContent).toContain('转写 · voice-a');
  fireEvent.change(screen.getByLabelText('筛选账号'), { target: { value: student.id } });
  expect(totals.textContent).toContain('合计 Token16');
  fireEvent.change(screen.getByLabelText('筛选模型'), { target: { value: '转写 · voice-a' } });
  fireEvent.change(group, { target: { value: 'day' } });
  expect(screen.getByRole('table', { name: '按日期汇总' }).textContent).toContain('—');
  expect(totals.textContent).toContain('合计 Token—转写时长（秒）32');
  expect(requests).toHaveLength(2);
});

it('limits invited account actions to eligible students and keeps all account usage read-only', async () => {
  const me = { ...student, id: crypto.randomUUID(), email: 'operator@example.test', role: 'admin', mfa_enabled: true };
  const peer = { ...me, id: crypto.randomUUID(), email: 'peer@example.test' };
  const disabled = { ...student, id: crypto.randomUUID(), email: 'disabled@example.test', status: 'disabled' };
  const pending = { ...student, id: crypto.randomUUID(), email: 'pending@example.test', status: 'pending' };
  const members = [me, peer, student, disabled, pending];
  const writes: string[] = [];
  const buckets = [{ kind: 'summary_month_count', period_start: at, limit: 8, settled: 9, reserved: 2, submitted: 1, unknown: 4, remaining: 0 }];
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
  for (const user of [me, peer, student]) {
    if (user !== student) expect(row(user.id).queryByRole('button', { name: /停用|恢复/ })).toBeNull();
    fireEvent.click(row(user.id).getByRole('button', { name: `查看 ${user.email} 的用量` }));
    const bucket = await screen.findByTestId('admin-bucket-summary_month_count');
    expect(within(bucket).getAllByRole('cell').slice(2).map(cell => cell.textContent)).toEqual(['9 次', '3 次', '4 次']);
    expect(within(bucket).queryByRole('button', { name: /追加/ })).toBeNull();
    expect(screen.getByTestId('admin-quota').textContent).not.toMatch(/剩余|上限|追加|暂停/);
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
  }
  expect(row(pending.id).queryByRole('button')).toBeNull();
  expect(row(disabled.id).getByRole('button', { name: '恢复' })).toBeDefined();
  expect(row(disabled.id).queryByRole('button', { name: /用量|额度/ })).toBeNull();
  expect(row(student.id).getByRole('button', { name: '停用' })).toBeDefined();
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
