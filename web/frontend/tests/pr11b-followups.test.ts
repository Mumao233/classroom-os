// @vitest-environment jsdom
/**
 * PR-11b follow-ups (PR11B-ACCEPTANCE.md “已知问题” 1–6, decision doc items 4–5): the admin pages over the
 * in-memory Mock backend, with failures injected per API method.
 */
import { createElement } from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api/client';
import { AppDataProvider, type AppData } from '../src/features/data';
import { AdminReauthError, type AdminReauthPort } from '../src/features/admin';
import { AdminInvites } from '../src/pages/admin/AdminInvites';
import { AdminRuntime } from '../src/pages/admin/AdminRuntime';
import { AdminUsers } from '../src/pages/admin/AdminUsers';
import { createRevocationLedger } from '../src/features/revocation';
import { createMockBackend } from '../src/mock/backend';
import type { components } from '../src/generated/openapi';

type S = components['schemas'];
type Method = (...args: never[]) => Promise<unknown>;
const teardown: (() => void)[] = [];
afterEach(() => { cleanup(); for (const stop of teardown.splice(0)) stop(); });

const B_ID = 'b0000000-0000-4000-8000-000000000001';
const ISSUED = 'd0000000-0000-4000-8000-000000000101';
const errorBody = (code: string, extra: Record<string, unknown> = {}) => ({ error: { code, message: 'm', request_id: '00000000-0000-4000-8000-000000000001', retryable: false, retry_after_seconds: null, current_revision: null, conflict_id: null, task_id: null, ...extra } });
const httpError = (status: number, code: string, extra: Record<string, unknown> = {}) => new ApiClientError('http', status, errorBody(code, extra) as never);
const networkError = () => new ApiClientError('network');

function harness(Page: () => ReturnType<typeof createElement>, onUnauthenticated?: () => void) {
  const backend = createMockBackend();
  let keys = 0;
  const newKey = () => `0f000000-0000-4000-8000-${String(++keys).padStart(12, '0')}`;
  const reply = (method: string, path: string, query: Record<string, string> = {}, body?: unknown, key: string | null = null, token: string | null = null) => {
    const answer = backend.handle('C', method, path, new URLSearchParams(query), body, key, token)!;
    if (answer.status >= 400) throw new ApiClientError('http', answer.status, answer.body as never);
    return answer.body;
  };
  const base: Record<string, Method> = {
    me: async () => reply('GET', '/me'),
    quota: async () => reply('GET', '/me/quota'),
    adminUsers: async () => reply('GET', '/admin/users', { limit: '100' }),
    adminUserQuota: (async (id: string) => reply('GET', `/admin/users/${id}/quota`)) as Method,
    adminInvitations: async () => reply('GET', '/admin/invitations', { limit: '100' }),
    adminAudit: (async (cursor: string | null) => reply('GET', '/admin/audit', cursor ? { limit: '50', cursor } : { limit: '50' })) as Method,
    adminHealth: async () => reply('GET', '/admin/health'),
    adminSwitches: async () => reply('GET', '/admin/switches'),
    adminUpdateUser: (async (id: string, body: unknown, key: string, token: string) => reply('PATCH', `/admin/users/${id}`, {}, body, key, token)) as Method,
    adminCreateInvitation: (async (body: unknown, key: string, token: string) => reply('POST', '/admin/invitations', {}, body, key, token)) as Method,
    adminReissueInvitation: (async (id: string, body: unknown, key: string, token: string) => reply('POST', `/admin/invitations/${id}/reissue`, {}, body, key, token)) as Method,
    adminAdjustQuota: (async (body: unknown, key: string, token: string) => reply('POST', '/admin/quota-adjustments', {}, body, key, token)) as Method,
    adminUpdateSwitches: (async (body: unknown, key: string, token: string) => reply('PATCH', '/admin/switches', {}, body, key, token)) as Method,
  };
  const api: Record<string, Method> = { ...base };
  const adminReauth: AdminReauthPort = {
    issue: async (binding, password, code) => {
      const proof = backend.issueAdminProof('C', binding, password, code);
      if ('error' in proof) throw new AdminReauthError(proof.error === 'MFA_REQUIRED' ? 'mfa' : proof.error === 'FORBIDDEN' ? 'forbidden' : 'failed');
      return proof;
    },
  };
  /** Another administrator's write, straight to the Mock backend. */
  const elsewhere = (operationId: 'adminUpdateUser' | 'adminUpdateSwitches', targetId: string | null, method: string, path: string, body: unknown) => {
    const key = newKey();
    const proof = backend.issueAdminProof('C', { operationId, targetId, idempotencyKey: key, body }, 'synthetic-password', '123456');
    if ('error' in proof) throw new Error(proof.error);
    return reply(method, path, {}, body, key, proof.token);
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  // The account ledger as the shell installs it, where a test needs to see the session end.
  const revocation = onUnauthenticated && createRevocationLedger({ client, accountKey: 'acct', hooks: { onUnauthenticated } });
  if (revocation) teardown.push(revocation.install());
  const value = { api, accountKey: 'acct', online: true, now: () => Date.now(), capture: {}, localRisk: {}, dataSourceLabel: null, adminReauth, revocation } as unknown as AppData;
  const view = render(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, createElement(AppDataProvider, { value }, createElement(Page)))));
  const invalidate = (...parts: string[]) => act(() => client.invalidateQueries({ queryKey: ['account', 'acct', 'admin', ...parts] }));
  return { backend, base, api, client, view, invalidate, elsewhere, user: userEvent.setup() };
}
type Harness = ReturnType<typeof harness>;

/** Reason first, then password + code. */
async function verify(h: Harness) {
  const dialog = screen.getByTestId('admin-action');
  await h.user.type(within(dialog).getByLabelText('当前密码'), 'synthetic-password');
  await h.user.type(within(dialog).getByLabelText('验证器中的 6 位验证码'), '123456');
  await h.user.click(within(dialog).getByRole('button', { name: '验证并执行' }));
}
async function prepare(h: Harness, reason: string) {
  await h.user.type(within(screen.getByTestId('admin-action')).getByLabelText('操作理由'), reason);
  await h.user.click(screen.getByRole('button', { name: '下一步：验证身份' }));
}

it('[P1] a write refused for MFA hides every admin projection at once, even when the re-reads fail', async () => {
  const h = harness(AdminUsers);
  const row = await screen.findByTestId(`admin-user-${B_ID}`);
  await h.user.click(within(row).getByRole('button', { name: '停用' }));
  await prepare(h, '合成：写入本身被拒');
  // MFA is withdrawn after the proof; the reads that follow cannot reach the server.
  h.api.adminUpdateUser = async () => { throw httpError(403, 'MFA_REQUIRED'); };
  h.api.me = async () => { throw networkError(); };
  h.api.adminUsers = async () => { throw networkError(); };
  await verify(h);
  await waitFor(() => expect(screen.queryByTestId('admin-users')).toBeNull());
  expect(screen.queryByTestId('admin-action')).toBeNull();
});

it('[P1] a create reply arriving after an access refusal never shows its one-time token', async () => {
  const h = harness(AdminInvites);
  expect(within(await screen.findByTestId('admin-invitations')).getAllByRole('row')).toHaveLength(5);
  let release: (() => void) | null = null;
  h.api.adminCreateInvitation = ((...args: never[]) => new Promise((resolve, reject) => { release = () => { h.base.adminCreateInvitation!(...args).then(resolve, reject); }; })) as Method;
  await h.user.click(screen.getByRole('button', { name: '创建邀请' }));
  await h.user.click(screen.getByLabelText('单次邀请'));
  await prepare(h, '合成：迟到的令牌');
  await verify(h);
  await waitFor(() => expect(release).not.toBeNull());
  // While the create is in flight a read is refused and the administrator cannot be re-confirmed yet.
  h.api.adminInvitations = async () => { throw httpError(403, 'FORBIDDEN'); };
  h.api.me = () => new Promise(() => {});
  await h.invalidate('invitations');
  await waitFor(() => expect(screen.queryByTestId('admin-action')).toBeNull());
  // The list can be read again, but the refusal is not yet reconciled when the reply arrives. The refresh
  // after the reply then shows the list, with the new invitation, to the (again authorised) administrator.
  h.api.adminInvitations = h.base.adminInvitations!;
  await act(async () => { release!(); });
  await waitFor(() => expect(within(screen.getByTestId('admin-invitations')).getAllByRole('row')).toHaveLength(6));
  expect(screen.queryByTestId('invite-token')).toBeNull();
});

it('[P2] a projection refused again after the access re-check is not re-read automatically', async () => {
  const h = harness(AdminUsers);
  const refused = vi.fn(async () => { throw httpError(403, 'FORBIDDEN'); });
  h.api.adminUsers = refused;
  await waitFor(() => expect(refused).toHaveBeenCalledTimes(2));
  await act(() => new Promise(resolve => setTimeout(resolve, 300)));
  expect(refused).toHaveBeenCalledTimes(2);
  // The administrator can still ask for it explicitly.
  await h.user.click(await screen.findByRole('button', { name: '重新读取' }));
  await waitFor(() => expect(refused).toHaveBeenCalledTimes(3));
  await act(() => new Promise(resolve => setTimeout(resolve, 300)));
  expect(refused).toHaveBeenCalledTimes(3);
});

it('[P2] audit pages kept from before a refusal stay hidden when only the first page is read again', async () => {
  const h = harness(AdminRuntime);
  const record = (id: string, reason: string): S['AuditRecord'] => ({ id, actor_id: null, operation: 'adminUpdateSwitches', target_type: 'platform', target_id: null, reason, created_at: '2026-10-28T08:00:00Z' } as S['AuditRecord']);
  let olderPages: 'ok' | 'fail' = 'ok';
  h.api.adminAudit = (async (cursor: string | null) => {
    if (cursor === null) return { items: [record('0e000000-0000-4000-8000-000000000001', '合成：第一页')], next_cursor: 'page-2' };
    if (olderPages === 'fail') throw networkError();
    return { items: [record('0e000000-0000-4000-8000-000000000002', '合成：第二页')], next_cursor: null };
  }) as Method;
  await screen.findByRole('region', { name: '管理操作记录' });
  const audit = () => within(screen.getByRole('region', { name: '管理操作记录' }));
  await audit().findByText('合成：第一页');
  await h.user.click(audit().getByRole('button', { name: '加载更早的记录' }));
  await audit().findByText('合成：第二页');
  // A refusal (health read), access re-confirmed, and the re-read fails on the second audit page.
  olderPages = 'fail';
  let healthRefusals = 1;
  h.api.adminHealth = async () => { if (healthRefusals-- > 0) throw httpError(403, 'FORBIDDEN'); return h.base.adminHealth!(); };
  await h.invalidate('health');
  await waitFor(() => expect(audit().queryByText('合成：第二页')).toBeNull());
  expect(audit().queryByText('合成：第一页')).toBeNull();
  // Once the whole list is read again it is shown again.
  // The failed re-read settles as an error with an explicit retry (nothing of the old pages shown).
  const retry = await audit().findByRole('button', { name: '重新读取' });
  expect(audit().queryByText('合成：第二页')).toBeNull();
  olderPages = 'ok';
  await h.user.click(retry);
  await audit().findByText('合成：第二页');
  expect(audit().getByText('合成：第一页')).toBeTruthy();
});

it('[P2] a refused quota read closes the adjustment dialog opened from it', async () => {
  const h = harness(AdminUsers);
  const row = await screen.findByTestId(`admin-user-${B_ID}`);
  await h.user.click(within(row).getByRole('button', { name: /的额度$/ }));
  const panel = await screen.findByTestId('admin-quota');
  await h.user.click((await within(panel).findAllByRole('button', { name: /^追加/ }))[0]!);
  expect(screen.getByText(/当前上限/)).toBeTruthy();
  h.api.adminUserQuota = async () => { throw httpError(404, 'NOT_FOUND'); };
  await h.invalidate('user-quota');
  await waitFor(() => expect(screen.queryByTestId('admin-action')).toBeNull());
  expect(screen.queryByText(/当前上限/)).toBeNull();
});

it('[P2] a status change keeps its reason after a revision conflict and is rebased explicitly', async () => {
  const h = harness(AdminUsers);
  const sent = vi.fn(h.base.adminUpdateUser!);
  h.api.adminUpdateUser = sent;
  const row = await screen.findByTestId(`admin-user-${B_ID}`);
  await h.user.click(within(row).getByRole('button', { name: '停用' }));
  await prepare(h, '合成：冲突后保留理由');
  // Another administrator stops and restores the account meanwhile (two revisions later, still active).
  const listed = (h.backend.handle('C', 'GET', '/admin/users', new URLSearchParams('limit=100'), undefined, null, null)!.body as S['UserPage']).items.find(item => item.id === B_ID)!;
  const stopped = h.elsewhere('adminUpdateUser', B_ID, 'PATCH', `/admin/users/${B_ID}`, { base_revision: listed.revision, status: 'disabled', reason: '其他管理员' }) as S['User'];
  h.elsewhere('adminUpdateUser', B_ID, 'PATCH', `/admin/users/${B_ID}`, { base_revision: stopped.revision, status: 'active', reason: '其他管理员' });
  await verify(h);
  expect(await screen.findByTestId('admin-failed')).toBeTruthy();
  await screen.findByTestId('user-status-latest');
  await h.user.click(screen.getByTestId('admin-rebase'));
  expect((within(screen.getByTestId('admin-action')).getByLabelText('操作理由') as HTMLTextAreaElement).value).toBe('合成：冲突后保留理由');
  await h.user.click(screen.getByRole('button', { name: '下一步：验证身份' }));
  await verify(h);
  await waitFor(() => expect(screen.queryByTestId('admin-action')).toBeNull());
  expect(within(screen.getByTestId(`admin-user-${B_ID}`)).getByText('已停用')).toBeTruthy();
  const [first, second] = sent.mock.calls as unknown as Array<[string, S['AdminUserPatch'], string, string]>;
  expect(second![1].base_revision).toBe(listed.revision + 2);
  expect(second![2]).not.toBe(first![2]);
});

it('[P2] a switch change keeps its reason and edits after a revision conflict', async () => {
  const h = harness(AdminRuntime);
  const sent = vi.fn(h.base.adminUpdateSwitches!);
  h.api.adminUpdateSwitches = sent;
  await screen.findByTestId('admin-switches');
  await h.user.click(screen.getByRole('checkbox', { name: /^实时转写/ }));
  await h.user.click(screen.getByRole('button', { name: '保存变更' }));
  await prepare(h, '合成：开关冲突');
  const before = h.backend.handle('C', 'GET', '/admin/switches', new URLSearchParams(), undefined, null, null)!.body as S['AdminSwitches'];
  h.elsewhere('adminUpdateSwitches', null, 'PATCH', '/admin/switches', { base_revision: before.revision, reason: '其他管理员', ai_summary_enabled: !before.ai_summary_enabled });
  await verify(h);
  await screen.findByTestId('switches-latest');
  await h.user.click(screen.getByTestId('admin-rebase'));
  const dialog = within(screen.getByTestId('admin-action'));
  expect((dialog.getByLabelText('操作理由') as HTMLTextAreaElement).value).toBe('合成：开关冲突');
  expect(screen.getByTestId('switch-changes').textContent).toContain('实时转写');
  await h.user.click(screen.getByRole('button', { name: '下一步：验证身份' }));
  await verify(h);
  await waitFor(() => expect(screen.queryByTestId('admin-action')).toBeNull());
  const second = (sent.mock.calls as unknown as Array<[S['AdminSwitchesPatch']]>)[1]![0];
  expect(second).toMatchObject({ base_revision: before.revision + 1, asr_streaming_enabled: !before.asr_streaming_enabled });
  expect(second).not.toHaveProperty('ai_summary_enabled');
});

it('[P2] a lost create names its invitation in full and offers the reissue of exactly that row', async () => {
  const h = harness(AdminInvites);
  const twin = 'e0000000-0000-4000-8000-000000000101';
  h.api.adminInvitations = async () => {
    const page = await h.base.adminInvitations!() as S['InvitationPage'];
    const issued = page.items.find(item => item.id === ISSUED)!;
    return { ...page, items: [...page.items, { ...issued, id: twin }] };
  };
  const table = await screen.findByTestId('admin-invitations');
  // Two invitations share the short reference: both rows show their full ID.
  await within(table).findByText(twin);
  expect(within(table).getByText(ISSUED)).toBeTruthy();
  h.api.adminCreateInvitation = async () => { throw httpError(409, 'SECRET_ALREADY_ISSUED', { conflict_id: ISSUED }); };
  await h.user.click(screen.getByRole('button', { name: '创建邀请' }));
  await h.user.click(screen.getByLabelText('单次邀请'));
  await prepare(h, '合成：回复丢失的创建');
  await verify(h);
  expect((await screen.findByTestId('admin-failed')).textContent).toContain(ISSUED);
  await h.user.click(screen.getByTestId('invite-conflict-reissue'));
  expect(await screen.findByText(/将为这个/)).toBeTruthy();
  await prepare(h, '合成：重新签发');
  const reissue = vi.spyOn(h.api, 'adminReissueInvitation');
  await verify(h);
  await screen.findByTestId('invite-token');
  expect(reissue.mock.calls[0]![0]).toBe(ISSUED);
});

it('[P3] the invitation form refuses an email whose local part is longer than 64 characters', async () => {
  const h = harness(AdminInvites);
  await screen.findByTestId('admin-invitations');
  await h.user.click(screen.getByRole('button', { name: '创建邀请' }));
  const email = screen.getByLabelText('受邀邮箱');
  await h.user.type(screen.getByLabelText('操作理由'), '合成：邮箱长度');
  await h.user.type(email, `${'a'.repeat(65)}@example.invalid`);
  expect(screen.getByText(/最多 64 个字符/)).toBeTruthy();
  expect((screen.getByRole('button', { name: '下一步：验证身份' }) as HTMLButtonElement).disabled).toBe(true);
  await h.user.clear(email);
  await h.user.type(email, `${'a'.repeat(64)}@example.invalid`);
  expect((screen.getByRole('button', { name: '下一步：验证身份' }) as HTMLButtonElement).disabled).toBe(false);
});

it('[r0] a switch toggled back before a conflict is not carried onto the new revision', async () => {
  const h = harness(AdminRuntime);
  const sent = vi.fn(h.base.adminUpdateSwitches!);
  h.api.adminUpdateSwitches = sent;
  await screen.findByTestId('admin-switches');
  const billing = screen.getByRole('checkbox', { name: /^收费总闸/ });
  await h.user.click(billing);
  await h.user.click(billing);
  await h.user.click(screen.getByRole('checkbox', { name: /^实时转写/ }));
  await h.user.click(screen.getByRole('button', { name: '保存变更' }));
  await prepare(h, '合成：来回切换');
  // Another administrator turns billing off meanwhile.
  const before = h.backend.handle('C', 'GET', '/admin/switches', new URLSearchParams(), undefined, null, null)!.body as S['AdminSwitches'];
  h.elsewhere('adminUpdateSwitches', null, 'PATCH', '/admin/switches', { base_revision: before.revision, reason: '其他管理员', billing_enabled: false });
  await verify(h);
  await screen.findByTestId('switches-latest');
  await h.user.click(screen.getByTestId('admin-rebase'));
  expect(screen.getByTestId('switch-changes').textContent).not.toContain('收费总闸');
  await h.user.click(screen.getByRole('button', { name: '下一步：验证身份' }));
  await verify(h);
  await waitFor(() => expect(screen.queryByTestId('admin-action')).toBeNull());
  const second = (sent.mock.calls as unknown as Array<[S['AdminSwitchesPatch']]>)[1]![0];
  expect(second).not.toHaveProperty('billing_enabled');
  expect((h.backend.handle('C', 'GET', '/admin/switches', new URLSearchParams(), undefined, null, null)!.body as S['AdminSwitches']).billing_enabled).toBe(false);
});

it('[r0] an audit refetch whose later page is refused again is not re-read automatically', async () => {
  const h = harness(AdminRuntime);
  const record = (id: string, reason: string) => ({ id, actor_id: null, operation: 'adminUpdateSwitches', target_type: 'platform', target_id: null, reason, created_at: '2026-10-28T08:00:00Z' });
  let refuseOlder = false;
  const older = vi.fn(async () => { if (refuseOlder) throw httpError(403, 'FORBIDDEN'); return { items: [record('0e000000-0000-4000-8000-000000000002', '合成：第二页')], next_cursor: null }; });
  h.api.adminAudit = (async (cursor: string | null) => cursor === null ? { items: [record('0e000000-0000-4000-8000-000000000001', '合成：第一页')], next_cursor: 'page-2' } : older()) as Method;
  await screen.findByRole('region', { name: '管理操作记录' });
  const audit = () => within(screen.getByRole('region', { name: '管理操作记录' }));
  await audit().findByText('合成：第一页');
  await h.user.click(audit().getByRole('button', { name: '加载更早的记录' }));
  await audit().findByText('合成：第二页');
  refuseOlder = true;
  await h.invalidate('audit');
  // The refused re-read, then one automatic reconciliation, then nothing more without the administrator.
  await waitFor(() => expect(older).toHaveBeenCalledTimes(3));
  await act(() => new Promise(resolve => setTimeout(resolve, 300)));
  expect(older).toHaveBeenCalledTimes(3);
  expect(audit().queryByText('合成：第二页')).toBeNull();
});

it('[r0] a failed re-read after a conflict can be retried inside the dialog, keeping the reason', async () => {
  const h = harness(AdminUsers);
  const row = await screen.findByTestId(`admin-user-${B_ID}`);
  await h.user.click(within(row).getByRole('button', { name: '停用' }));
  await prepare(h, '合成：冲突后读取失败');
  const listed = (h.backend.handle('C', 'GET', '/admin/users', new URLSearchParams('limit=100'), undefined, null, null)!.body as S['UserPage']).items.find(item => item.id === B_ID)!;
  const stopped = h.elsewhere('adminUpdateUser', B_ID, 'PATCH', `/admin/users/${B_ID}`, { base_revision: listed.revision, status: 'disabled', reason: '其他管理员' }) as S['User'];
  h.elsewhere('adminUpdateUser', B_ID, 'PATCH', `/admin/users/${B_ID}`, { base_revision: stopped.revision, status: 'active', reason: '其他管理员' });
  h.api.adminUsers = async () => { throw networkError(); };
  await verify(h);
  expect(await screen.findByTestId('admin-failed')).toBeTruthy();
  expect((screen.getByTestId('admin-rebase') as HTMLButtonElement).disabled).toBe(true);
  h.api.adminUsers = h.base.adminUsers!;
  await h.user.click(await screen.findByTestId('admin-conflict-reload'));
  await waitFor(() => expect((screen.getByTestId('admin-rebase') as HTMLButtonElement).disabled).toBe(false));
  await h.user.click(screen.getByTestId('admin-rebase'));
  expect((within(screen.getByTestId('admin-action')).getByLabelText('操作理由') as HTMLTextAreaElement).value).toBe('合成：冲突后读取失败');
});

it('[r1] a create confirmed after its page was left keeps the invitation in the list cache, never its token', async () => {
  const h = harness(AdminInvites);
  await screen.findByTestId('admin-invitations');
  let release: (() => void) | null = null;
  h.api.adminCreateInvitation = ((...args: never[]) => new Promise((resolve, reject) => { release = () => { h.base.adminCreateInvitation!(...args).then(resolve, reject); }; })) as Method;
  await h.user.click(screen.getByRole('button', { name: '创建邀请' }));
  await h.user.click(screen.getByLabelText('单次邀请'));
  await prepare(h, '合成：离开页面后的回复');
  await verify(h);
  await waitFor(() => expect(release).not.toBeNull());
  h.view.unmount();
  await act(async () => { release!(); });
  await waitFor(() => expect((h.client.getQueryData(['account', 'acct', 'admin', 'invitations']) as S['InvitationPage']).items).toHaveLength(5));
  expect(JSON.stringify(h.client.getQueryCache().getAll().map(query => query.state.data))).not.toContain('one_time_token');
});

it('[r1] a lost create naming an invitation that can no longer be reissued says why', async () => {
  const h = harness(AdminInvites);
  const revoked = 'd0000000-0000-4000-8000-000000000103';
  await screen.findByTestId('admin-invitations');
  h.api.adminCreateInvitation = async () => { throw httpError(409, 'SECRET_ALREADY_ISSUED', { conflict_id: revoked }); };
  await h.user.click(screen.getByRole('button', { name: '创建邀请' }));
  await h.user.click(screen.getByLabelText('单次邀请'));
  await prepare(h, '合成：已撤销的邀请');
  await verify(h);
  const button = await screen.findByTestId('invite-conflict-reissue') as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  expect(button.textContent).toContain('不能重新签发');
});

/** Whether the one-time token panel was ever inserted into the document, even if it was removed again at once. */
function watchToken() {
  let seen = false;
  const note = (records: MutationRecord[]) => {
    for (const record of records) for (const node of record.addedNodes)
      if (node instanceof Element && (node.matches('[data-testid="invite-token"]') || node.querySelector('[data-testid="invite-token"]'))) seen = true;
  };
  const observer = new MutationObserver(note);
  observer.observe(document.body, { childList: true, subtree: true });
  teardown.push(() => observer.disconnect());
  return () => { note(observer.takeRecords()); return seen; };
}

it('[r3] the token watch sees the panel of an ordinary create', async () => {
  const h = harness(AdminInvites);
  await screen.findByTestId('admin-invitations');
  const tokenSeen = watchToken();
  await h.user.click(screen.getByRole('button', { name: '创建邀请' }));
  await h.user.click(screen.getByLabelText('单次邀请'));
  await prepare(h, '合成：正常创建');
  expect(tokenSeen()).toBe(false);
  await verify(h);
  await screen.findByTestId('invite-token');
  expect(tokenSeen()).toBe(true);
});

it('[r3] a 401 on the quota read ends the account session even when its panel unmounts and /me is unreachable', async () => {
  const ended = vi.fn();
  const h = harness(AdminUsers, ended);
  const row = await screen.findByTestId(`admin-user-${B_ID}`);
  let refuse: (() => void) | null = null;
  h.api.adminUserQuota = () => new Promise((_resolve, reject) => { refuse = () => reject(httpError(401, 'UNAUTHENTICATED')); });
  h.api.me = async () => { throw networkError(); };
  await h.user.click(within(row).getByRole('button', { name: /的额度$/ }));
  await waitFor(() => expect(refuse).not.toBeNull());
  // Outside act, as in the browser: React may unmount the panel before the rejection reaches the query.
  setTimeout(() => refuse!(), 0);
  await waitFor(() => expect(screen.queryByTestId('admin-quota')).toBeNull());
  await waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
});

it('[r2] a refused list read and a create reply settling in the same tick never show the token', async () => {
  const h = harness(AdminInvites);
  await screen.findByTestId('admin-invitations');
  let releaseCreate: (() => void) | null = null;
  h.api.adminCreateInvitation = ((...args: never[]) => new Promise((resolve, reject) => { releaseCreate = () => { h.base.adminCreateInvitation!(...args).then(resolve, reject); }; })) as Method;
  await h.user.click(screen.getByRole('button', { name: '创建邀请' }));
  await h.user.click(screen.getByLabelText('单次邀请'));
  await prepare(h, '合成：同一时刻的拒绝与回复');
  await verify(h);
  await waitFor(() => expect(releaseCreate).not.toBeNull());
  // A list re-read is in flight too; MFA is withdrawn, and the administrator cannot be re-confirmed yet.
  let refuseList: (() => void) | null = null;
  h.api.adminInvitations = () => new Promise((_resolve, reject) => { refuseList = () => reject(httpError(403, 'MFA_REQUIRED')); });
  h.api.me = () => new Promise(() => {});
  void h.client.invalidateQueries({ queryKey: ['account', 'acct', 'admin', 'invitations'] });
  await waitFor(() => expect(refuseList).not.toBeNull());
  const tokenSeen = watchToken();
  // Both settle before React renders again.
  await act(async () => { refuseList!(); releaseCreate!(); });
  await waitFor(() => expect(screen.queryByTestId('admin-action')).toBeNull());
  h.api.adminInvitations = h.base.adminInvitations!;
  await h.invalidate('invitations');
  await waitFor(() => expect(within(screen.getByTestId('admin-invitations')).getAllByRole('row')).toHaveLength(6));
  expect(screen.queryByTestId('invite-token')).toBeNull();
  expect(tokenSeen()).toBe(false);
});
