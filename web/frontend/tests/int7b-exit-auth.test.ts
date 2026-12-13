// @vitest-environment jsdom
import { createElement } from 'react';
import { webcrypto } from 'node:crypto';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discardExitInventory, readExitInventory } from '../src/cache/exit-inventory';

vi.mock('../src/cache/exit-inventory', () => ({ discardExitInventory: vi.fn(), readExitInventory: vi.fn() }));
const at = '2026-12-12T00:00:00Z';
const user = { id: crypto.randomUUID(), revision: 1, created_at: at, updated_at: at, email: 'synthetic@example.test',
  nickname: '', school: '', major: '', role: 'student', status: 'active', mfa_enabled: true };
const session = { user, session_id: crypto.randomUUID(), device_id: crypto.randomUUID(), csrf_token: 'c'.repeat(43) };
const otherDevice = crypto.randomUUID();
const inventory = { current: 1, historical: 0, recordings: 0, fingerprint: 'first', currentDraftIds: ['one'] };
const enter = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label, { exact: true }), { target: { value } });
const press = async (name: string) => {
  const button = await screen.findByRole('button', { name }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
};
const credentials = () => { enter('当前密码', 'synthetic-password'); enter('当前验证器验证码', '123456'); };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('crypto', webcrypto);
  vi.stubEnv('VITE_OFFLINE', 'enabled');
  vi.stubEnv('VITE_ACCOUNT_DELETION', 'enabled');
  vi.mocked(readExitInventory).mockResolvedValue(inventory);
  vi.mocked(discardExitInventory).mockResolvedValue(undefined);
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function start() {
  const writes: string[] = [];
  const server = { proof: () => {}, fail: false, ended: false };
  const fresh = { ...session, session_id: crypto.randomUUID(), device_id: crypto.randomUUID(), csrf_token: 'f'.repeat(43) };
  let verified = false;
  vi.stubGlobal('fetch', async (url: string) => {
    const path = url.replace('/api/web/v1', '');
    if (path === '/auth/login') return Response.json({ state: 'mfa_required', challenge_id: crypto.randomUUID(),
      user: null, device_id: null, csrf_token: null, receiver_challenge: 'v'.repeat(43) });
    if (path === '/auth/login/mfa') {
      verified = true;
      return Response.json({ state: 'authenticated', challenge_id: null, user, device_id: fresh.device_id, csrf_token: fresh.csrf_token });
    }
    if (path === '/auth/session' && verified) return Response.json(fresh);
    if (path === '/auth/session') return server.ended
      ? Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 }) : Response.json(session);
    if (path === '/auth/csrf') return Response.json({ csrf_token: 'b'.repeat(43) });
    if (path === '/me/devices') return Response.json({ items: [session.device_id, otherDevice].map(id =>
      ({ id, device_name: '测试浏览器', trusted: true, revoked_at: null })), next_cursor: null });
    if (path === '/me/deletion-preview') return Response.json({ confirmation_token: 't'.repeat(43), revision: 2, class_session_count: 0, media_bytes: 0, expires_at: at });
    writes.push(path);
    if (path === '/auth/reauth') { server.proof(); return Response.json({ reauth_token: 'r'.repeat(43) }); }
    if (path === '/auth/mfa/enroll') return Response.json({ enrollment_id: crypto.randomUUID(), otpauth_uri: 'otpauth://totp/synthetic' });
    if (server.fail) return Response.json({ error: { code: 'STORAGE_UNAVAILABLE' } }, { status: 503 });
    server.ended = !path.includes(otherDevice);
    return Response.json(path === '/auth/mfa/confirm' ? { codes: ['synthetic-once'] } : {});
  });
  const { default: AuthWorkbench } = await import('../src/app/AuthWorkbench');
  render(createElement(AuthWorkbench));
  await screen.findByRole('heading', { name: user.email });
  return { server, writes };
}

describe('INT-7b-2 authenticated commands', () => {
  it.each([
    ['退出当前会话', '/auth/logout'], ['退出全部会话', '/auth/logout-all'], ['更改密码', '/auth/password/change'],
    ['确认新验证器', '/auth/mfa/confirm'], ['关闭双重验证', '/auth/mfa/disable'],
    ['撤销设备', '/me/devices/' + session.device_id + '/revoke'], ['注销账户', '/me/delete'],
  ])('checks before %s and preserves the sensitive command', async (label, path) => {
    const { writes } = await start();
    if (label === '确认新验证器') {
      credentials(); await press('更换验证器'); await screen.findByLabelText('新验证器验证码');
      enter('新验证器验证码', '654321');
    }
    if (label === '注销账户') {
      await press('查看注销影响');
      fireEvent.click(await screen.findByLabelText('我了解注销后无法恢复'));
    }
    if (label === '撤销设备') { await press('查看设备'); await screen.findByText(/当前设备/); }
    credentials();
    if (label === '更改密码') enter('新密码', 'synthetic-new-password');
    writes.length = 0;
    if (label === '撤销设备') fireEvent.click(within(screen.getAllByRole('listitem')[0]).getByRole('button', { name: label }));
    else await press(label);
    await screen.findByRole('dialog', { name: '离开前检查' });
    expect(writes).toEqual([]);
    expect(readExitInventory).toHaveBeenCalledWith(user.id, session.device_id);
    if (label === '注销账户') {
      expect(screen.queryByRole('button', { name: '保留在锁定恢复区并继续' })).toBeNull();
      await press('放弃本地内容');
      expect(discardExitInventory).not.toHaveBeenCalled();
      await press('确认放弃并继续');
    } else await press('保留在锁定恢复区并继续');
    await screen.findByRole('heading', { name: '登录课间' });
    expect(writes).toEqual(path === '/auth/logout' ? [path] : ['/auth/reauth', path]);
    if (label === '注销账户') expect(discardExitInventory).toHaveBeenCalledWith(user.id, session.device_id, inventory, true);
    else expect(discardExitInventory).not.toHaveBeenCalled();
    if (label === '确认新验证器') {
      expect(screen.queryByText('synthetic-once')).toBeNull();
      await screen.findByRole('heading', { name: '恢复码已暂时隐藏' });
      enter('邮箱', user.email); enter('密码', 'synthetic-password'); await press('继续');
      await screen.findByRole('heading', { name: '验证登录' });
      expect(screen.queryByText('synthetic-once')).toBeNull();
      enter('验证器验证码', '234567'); await press('验证');
      await screen.findByText('synthetic-once');
      expect(writes).toEqual(['/auth/reauth', path]);
    }
  });

  it('does not intercept revocation of another device', async () => {
    const { writes } = await start();
    await press('查看设备'); await screen.findByText(/其他设备/); credentials();
    fireEvent.click(within(screen.getAllByRole('listitem')[1]).getByRole('button', { name: '撤销设备' }));
    await screen.findByText('已撤销该设备。');
    expect(writes).toEqual(['/auth/reauth', '/me/devices/' + otherDevice + '/revoke']);
    expect(readExitInventory).not.toHaveBeenCalled();
  });

  it('refuses the final write if another tab replaces a draft while the proof is in flight', async () => {
    const { server, writes } = await start();
    server.proof = () => { vi.mocked(readExitInventory).mockResolvedValue({ ...inventory, fingerprint: 'replacement' }); };
    credentials(); await press('退出全部会话'); await press('放弃本地内容'); await press('确认放弃并继续');
    await screen.findByText(/验证期间待处理内容已变化/);
    expect(writes).toEqual(['/auth/reauth']);
    expect(discardExitInventory).not.toHaveBeenCalled();
  });

  it('keeps the ciphertext after an unconfirmed logout even with explicit discard', async () => {
    const { server, writes } = await start();
    server.fail = true;
    await press('退出当前会话'); await press('放弃本地内容'); await press('确认放弃并继续');
    await screen.findByText('服务暂不可用，请稍后重试。');
    expect(writes).toEqual(['/auth/logout']);
    expect(discardExitInventory).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: user.email })).toBeDefined();
  });
});
