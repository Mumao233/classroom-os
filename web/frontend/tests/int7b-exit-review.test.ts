// @vitest-environment jsdom
import { createElement, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExitReview, ExitWorkspace } from '../src/app/ExitReview';
import { readExitPage } from '../src/app/exit-page';
import { discardExitInventory, readExitInventory, type ExitInventory } from '../src/cache/exit-inventory';
import { DATABASE_NAME, DATABASE_VERSION, openCacheDatabase } from '../src/cache/indexed-db';
import { exportDraftText } from '../src/sync/historical-recovery';
import type { OfflineSyncRuntime } from '../src/sync/runtime';

vi.mock('../src/cache/exit-inventory', () => ({ readExitInventory: vi.fn(), discardExitInventory: vi.fn() }));
vi.mock('../src/app/exit-page', () => ({ readExitPage: vi.fn() }));
vi.mock('../src/sync/historical-recovery', () => ({ exportDraftText: vi.fn() }));

type Props = ComponentProps<typeof ExitReview>;
const session = {
  user: { id: 'owner', mfa_enabled: false }, session_id: 'session', device_id: 'device',
} as Props['session'];
const empty: ExitInventory = { current: 0, historical: 0, recordings: 0, fingerprint: 'empty', currentDraftIds: [] };
const draft: ExitInventory = { ...empty, current: 1, fingerprint: 'first', currentDraftIds: ['edit'] };
const idle = { audio: { active: false, pending: 0, unsafe: false, fingerprint: '' }, edits: 0, elsewhere: false, fingerprint: '' };
const saveLabel = '我已打开导出的文件，确认内容完整';
const clearFile = '清除已导出的草稿并继续';
const keep = '保留在锁定恢复区并继续';
const keepDrafts = '在此浏览器保留加密草稿并继续';
const acceptLoss = '我已了解无法恢复，继续操作';
const discard = '放弃本地内容';
const confirm = '确认放弃并继续';
const submit = '同步本次草稿';
const download = '导出本次草稿';
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const absent = (name: string) => expect(screen.queryByRole('button', { name })).toBeNull();
const click = async (name: string) => {
  const target = await screen.findByRole('button', { name }) as HTMLButtonElement;
  expect(target.disabled).toBe(false);
  await act(async () => { fireEvent.click(target); });
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('indexedDB', { databases: async () => [] });
  vi.mocked(readExitInventory).mockResolvedValue(draft);
  vi.mocked(readExitPage).mockResolvedValue(idle);
  vi.mocked(exportDraftText).mockResolvedValue({ items: [{ id: 'edit', title: '个人稿', text: '合成测试' }], withheld: 0 });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:synthetic'; }
    static revokeObjectURL() { /* Test URL has no allocated resource. */ }
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function review({ online = true, enabled = true, historicalRecovery = true, localDraftRecovery = false, unlocked = true, action = 'logout' }: {
  online?: boolean; enabled?: boolean; historicalRecovery?: boolean; localDraftRecovery?: boolean; unlocked?: boolean; action?: Props['action'];
} = {}) {
  const state = { unlocked, pending: [{ state: 'local_only', reference: { objectId: 'note', operationId: 'edit' } }], revocations: {} };
  const runtime = Object.assign(new EventTarget(), {
    awaitEditorDraftSaves: vi.fn(async () => undefined), retryEditorDraftSaves: vi.fn(async () => undefined),
    hasUnsavedEditorDrafts: vi.fn(() => false),
    snapshot: () => structuredClone(state),
    unlock: vi.fn(async () => { state.unlocked = true; }),
    flush: vi.fn(async () => { state.pending = []; vi.mocked(readExitInventory).mockResolvedValue(empty); }),
  });
  const holds = vi.fn(() => true), cancel = vi.fn(), verify = vi.fn(), sent = vi.fn();
  const approve = vi.fn<Props['approve']>(async choice => {
    if (action !== 'logout') await choice.recheck();
    sent(choice.discard);
  });
  const props: Props = { session, action, enabled, historicalRecovery, client: { holds } as unknown as Props['client'], approve, cancel, verify };
  const value = { runtime: enabled ? runtime as unknown as OfflineSyncRuntime : null, online, localDraftRecovery };
  render(createElement(ExitWorkspace.Provider, { value }, createElement(ExitReview, props)));
  return { runtime, state, holds, cancel, verify, approve, sent };
}

describe('INT-7b-2 shared-device exit review', () => {
  it.each(['logout', 'logoutAll', 'changePassword', 'disableMfa', 'confirmMfa', 'revokeDevice', 'deleteAccount'] as const)(
    'limits retention to the current browser and to drafts for %s', async action => {
      const { sent, runtime } = review({ action, historicalRecovery: false, localDraftRecovery: true });
      await screen.findByText(/本次登录有 1 条未同步草稿/);
      absent(keep);
      expect(sent).not.toHaveBeenCalled();
      if (action === 'deleteAccount') {
        absent(keepDrafts);
        await click(discard);
        await click(confirm);
        expect(sent).toHaveBeenCalledWith(draft);
      } else {
        screen.getByText(/学习缓存和录音不能恢复/);
        await click(keepDrafts);
        expect(sent).toHaveBeenCalledWith(undefined);
        expect(runtime.flush).not.toHaveBeenCalled();
      }
    });

  it.each([0, 1])('does not offer recording recovery alongside %i drafts', async current => {
    vi.mocked(readExitInventory).mockResolvedValue({ ...(current ? draft : empty), recordings: 1 });
    const { sent } = review({ historicalRecovery: false, localDraftRecovery: true });
    await screen.findByText(/本版本无法恢复录音/);
    absent(keep); absent(keepDrafts);
    expect(document.body.textContent).not.toMatch(/待上传录音|7 天内/);
    if (current) { await click(download); absent(clearFile); }
    await click('仍要继续');
    expect(sent).not.toHaveBeenCalled();
    await click(acceptLoss);
    expect(sent).toHaveBeenCalledWith(undefined);
  });

  it.each(['logout', 'logoutAll', 'changePassword', 'disableMfa', 'confirmMfa', 'revokeDevice', 'deleteAccount'] as const)(
    'requires an explicit loss decision for %s even with device trust when recovery is unavailable', async action => {
      const { sent, approve } = review({ action, historicalRecovery: false });
      await screen.findByText(/本次登录有 1 条未同步草稿/);
      absent(keep); absent(keepDrafts); absent(acceptLoss);
      expect(document.body.textContent).not.toMatch(/锁定恢复区|180 天|验证身份取回/);
      expect(button(submit).disabled).toBe(false);
      expect(button(download).disabled).toBe(false);
      if (action === 'deleteAccount') {
        absent('仍要继续');
        await click(discard);
        expect(approve).not.toHaveBeenCalled();
        await click(confirm);
        expect(sent).toHaveBeenCalledWith(draft);
      } else {
        screen.getByText(/本版本也无法恢复未同步的内容/);
        await click('仍要继续');
        expect(approve).not.toHaveBeenCalled();
        await click(acceptLoss);
        expect(sent).toHaveBeenCalledWith(undefined);
      }
      expect(discardExitInventory).not.toHaveBeenCalled();
    });

  it('does not promise historical access for old drafts or recordings when leaving an unsupported browser', async () => {
    vi.stubGlobal('indexedDB', { databases: async () => [{ name: DATABASE_NAME, version: DATABASE_VERSION }] });
    vi.mocked(readExitInventory).mockResolvedValue({ ...empty, historical: 1, recordings: 2 });
    const { sent } = review({ enabled: false, historicalRecovery: false });
    await screen.findByText(/上次登录还留下 1 条草稿/);
    expect(document.body.textContent).not.toMatch(/上次登录留下的内容|待上传录音|7 天内|180 天/);
    absent(keep); absent(submit); absent(download);
    await click('仍要继续');
    expect(sent).not.toHaveBeenCalled();
    await click(acceptLoss);
    expect(sent).toHaveBeenCalledWith(undefined);
  });

  it('supports sync and a clean exit without historical recovery', async () => {
    const { sent } = review({ historicalRecovery: false });
    await click(submit);
    absent('仍要继续');
    await click('继续退出当前会话');
    expect(sent).toHaveBeenCalledWith(undefined);
  });

  it('allows a verified offline export before changing a password without recovery', async () => {
    const { sent } = review({ action: 'changePassword', online: false, historicalRecovery: false });
    await screen.findByText(/当前离线/);
    expect(button(submit).disabled).toBe(true);
    await click(download);
    expect(button(clearFile).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(saveLabel));
    await click(clearFile);
    expect(sent).toHaveBeenCalledWith(draft);
  });

  it.each([0, 1])('does not let export bypass the recording loss warning with %i unsaved edits', async edits => {
    vi.mocked(readExitInventory).mockResolvedValue({ ...draft, recordings: 1 });
    vi.mocked(readExitPage).mockResolvedValue({ ...idle, edits, fingerprint: 'unsaved' });
    const { approve, cancel } = review({ historicalRecovery: false });
    await click(download);
    absent(keep); absent(clearFile); absent('只放弃本页内容，保留加密草稿');
    await click('仍要继续');
    if (edits) screen.getByText(/本页未保存的编辑将丢失/);
    await click('取消操作');
    expect(approve).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rechecks changed ciphertext instead of reusing a loss decision', async () => {
    const { sent } = review({ historicalRecovery: false });
    await click('仍要继续');
    vi.mocked(readExitInventory).mockResolvedValue({ ...draft, fingerprint: 'changed' });
    await click(acceptLoss);
    await screen.findByText(/待处理内容已变化/);
    absent(acceptLoss);
    expect(sent).not.toHaveBeenCalled();
  });

  it('keeps an exit path when inventory is unreadable without promising recovery', async () => {
    vi.mocked(readExitInventory).mockRejectedValue(new Error('DATABASE_BLOCKED'));
    const { sent } = review({ historicalRecovery: false });
    await click('仍要继续');
    absent(keep);
    expect(sent).not.toHaveBeenCalled();
    await click(acceptLoss);
    expect(sent).toHaveBeenCalledWith(undefined);
  });

  it.each([true, false])('continues with an empty inventory without touching the queue (historical recovery %s)', async historicalRecovery => {
    vi.mocked(readExitInventory).mockResolvedValue(empty);
    const { runtime, sent } = review({ historicalRecovery });
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(runtime.unlock).not.toHaveBeenCalled();
    expect(runtime.flush).not.toHaveBeenCalled();
    expect(discardExitInventory).not.toHaveBeenCalled();
  });

  it('counts locked drafts without decrypting them and permits cancellation after choosing discard', async () => {
    const { runtime, cancel, approve } = review({ unlocked: false });
    await screen.findByText(/本次登录有 1 条未同步草稿/);
    expect(readExitInventory).toHaveBeenCalledWith('owner', 'device');
    expect(runtime.unlock).not.toHaveBeenCalled();
    expect(exportDraftText).not.toHaveBeenCalled();
    absent(confirm);
    await click(discard);
    expect(button(confirm).disabled).toBe(false);
    await click('取消操作');
    expect(cancel).toHaveBeenCalledOnce();
    expect(approve).not.toHaveBeenCalled();
    expect(discardExitInventory).not.toHaveBeenCalled();
  });

  it('leaves cleanup to the host after confirmation, never erasing before a failed request', async () => {
    const { approve } = review();
    approve.mockRejectedValueOnce(new Error('request failed'));
    await click(discard);
    await click(confirm);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ discard: draft }));
    expect(screen.getByRole('status').textContent).toContain('尚未继续');
    expect(discardExitInventory).not.toHaveBeenCalled();
  });

  it('stops on a different operation even when the count is unchanged', async () => {
    const { sent } = review();
    await click(discard);
    vi.mocked(readExitInventory).mockResolvedValue({ ...draft, fingerprint: 'replacement', currentDraftIds: ['new'] });
    await click(confirm);
    expect(sent).not.toHaveBeenCalled();
    expect(discardExitInventory).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('待处理内容已变化');
    absent(confirm);
  });

  it('rechecks again after reauthentication before ending all sessions', async () => {
    const { approve, sent } = review({ action: 'logoutAll' });
    approve.mockImplementationOnce(async choice => {
      vi.mocked(readExitInventory).mockResolvedValue({ ...draft, fingerprint: 'another tab' });
      await choice.recheck();
      sent(choice.discard);
    });
    await click(keep);
    expect(approve).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
    await expect(approve.mock.results[0].value).rejects.toMatchObject({ code: 'EXIT_CHANGED' });
  });

  it('does not offer locked retention when account deletion destroys recovery keys', async () => {
    const { sent } = review({ action: 'deleteAccount' });
    await screen.findByRole('button', { name: discard });
    absent(keep);
    expect(sent).not.toHaveBeenCalled();
  });

  it('never reports synchronization while offline', async () => {
    const { runtime, approve } = review({ online: false });
    await screen.findByText(/本次登录有 1 条未同步草稿/);
    expect(button(submit).disabled).toBe(true);
    expect(runtime.flush).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
  });

  it('waits for a failed conflict draft save to be retried before allowing exit', async () => {
    const { runtime } = review();
    runtime.awaitEditorDraftSaves.mockRejectedValueOnce(new Error('quota'));
    await screen.findByText(/合并稿尚未写入本地/);
    absent(discard);
    absent(keep);
    await click('重新检查');
    expect(runtime.retryEditorDraftSaves).toHaveBeenCalledOnce();
    expect(button(keep).disabled).toBe(false);
  });

  it('blocks a conflict edit begun while the metadata read was in flight', async () => {
    vi.mocked(readExitInventory).mockResolvedValue(empty);
    const { runtime, sent } = review();
    runtime.hasUnsavedEditorDrafts.mockReturnValue(true);
    await screen.findByText(/合并稿尚未写入本地/);
    absent(discard); absent(keep);
    expect(sent).not.toHaveBeenCalled();
  });

  it('keeps the dialog open when flush resolves but a row still lacks a receipt', async () => {
    const { runtime, state, approve } = review();
    runtime.flush.mockImplementationOnce(async () => { state.pending[0].state = 'failed'; });
    await click(submit);
    expect(runtime.flush).toHaveBeenCalledOnce();
    expect(screen.getByRole('status').textContent).toContain('仍有未确认的草稿或冲突');
    expect(approve).not.toHaveBeenCalled();
    expect(button(keep).disabled).toBe(false);
    expect(discardExitInventory).not.toHaveBeenCalled();
  });

  it('requires a fresh decision after a successful sync', async () => {
    const { sent } = review();
    await click(submit);
    expect(screen.getByRole('status').textContent).toContain('本次登录的草稿队列已清空');
    expect(sent).not.toHaveBeenCalled();
    await click('继续退出当前会话');
    expect(sent).toHaveBeenCalledWith(undefined);
  });

  it('does not count a failed download as an export', async () => {
    vi.mocked(HTMLAnchorElement.prototype.click).mockImplementationOnce(() => { throw new Error('download refused'); });
    const { sent } = review();
    await click(download);
    expect(exportDraftText).toHaveBeenCalledOnce();
    expect(screen.getByRole('status').textContent).toContain('导出未完成');
    expect(screen.queryByLabelText(saveLabel)).toBeNull();
    absent(clearFile);
    expect(sent).not.toHaveBeenCalled();
  });

  it('requires the user to verify the saved file before clearing', async () => {
    const { runtime, sent } = review({ unlocked: false });
    const password = await screen.findByLabelText('解锁草稿用的当前密码');
    expect(button(download).disabled).toBe(true);
    fireEvent.change(password, { target: { value: 'synthetic' } });
    await click(download);
    expect(runtime.unlock).toHaveBeenCalledWith('synthetic', undefined);
    expect(runtime.flush).not.toHaveBeenCalled();
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
    expect(button(clearFile).disabled).toBe(true);
    expect(sent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText(saveLabel));
    await click(clearFile);
    expect(sent).toHaveBeenCalledWith(draft);
  });

  it('cannot clear earlier sign-ins on the strength of the current file', async () => {
    vi.mocked(readExitInventory).mockResolvedValue({ ...draft, historical: 1 });
    review();
    await click(download);
    expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce();
    absent(clearFile);
  });

  it('refuses to start a download if authority changed while preparing the file', async () => {
    const { state } = review();
    vi.mocked(exportDraftText).mockImplementationOnce(async () => {
      state.revocations = { note: 1 };
      return { items: [{ id: 'edit', title: '个人稿', text: 'synthetic' }], withheld: 0 };
    });
    await click(download);
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('无法完整导出');
    absent(clearFile);
  });

  it('refuses a file spanning a lock and fresh unlock with the same document counts', async () => {
    const { runtime } = review();
    vi.mocked(exportDraftText).mockImplementationOnce(async () => {
      Object.assign(runtime, { authorizationWindow: 2 });
      return { items: [{ id: 'edit', title: '个人稿', text: 'synthetic' }], withheld: 0 };
    });
    await click(download);
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    expect(screen.getByRole('status').textContent).toContain('无法完整导出');
  });

  it('refuses to clear drafts omitted from a partial or stale export', async () => {
    vi.mocked(exportDraftText).mockResolvedValue({ items: [{ id: 'other', title: '修改', text: 'synthetic' }], withheld: 0 });
    const { sent } = review();
    await click(download);
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    absent(clearFile);
    expect(sent).not.toHaveBeenCalled();
    expect(discardExitInventory).not.toHaveBeenCalled();
  });

  it('requires a new decision for an edit replaced in memory during confirmation', async () => {
    vi.mocked(readExitInventory).mockResolvedValue(empty);
    vi.mocked(readExitPage).mockResolvedValue({ ...idle, edits: 1, fingerprint: '1' });
    const { sent } = review();
    await screen.findByText(/本页有 1 份未保存的编辑/);
    absent(keep); absent(submit); absent(download);
    await click(discard);
    expect(sent).not.toHaveBeenCalled();
    vi.mocked(readExitPage).mockResolvedValue({ ...idle, edits: 1, fingerprint: '2' });
    await click(confirm);
    expect(sent).not.toHaveBeenCalled();
    await screen.findByText(/待处理内容已变化/);
    await click(discard);
    await click(confirm);
    expect(sent).toHaveBeenCalledWith(undefined);
  });

  it('can abandon only the page edit while retaining ciphertext, even after a download', async () => {
    vi.mocked(readExitPage).mockResolvedValue({ ...idle, edits: 1, fingerprint: 'unsaved' });
    const { sent } = review();
    await click(download);
    absent(clearFile); absent(keep);
    await click('只放弃本页内容，保留加密草稿');
    expect(sent).not.toHaveBeenCalled();
    await screen.findByText(/本页未保存的编辑将丢失/);
    await click(confirm);
    expect(sent).toHaveBeenCalledWith(undefined);
  });

  it('cannot retain either form of draft on account deletion', async () => {
    vi.mocked(readExitPage).mockResolvedValue({ ...idle, edits: 1, fingerprint: 'unsaved' });
    const { sent } = review({ action: 'deleteAccount' });
    await screen.findByText(/本页有 1 份未保存的编辑/);
    absent(keep); absent('只放弃本页内容，保留加密草稿');
    await click(discard);
    await click(confirm);
    expect(sent).toHaveBeenCalledWith(draft);
  });

  it.each(['logout', 'logoutAll', 'changePassword', 'disableMfa', 'confirmMfa', 'revokeDevice', 'deleteAccount'] as const)(
    'checks existing ciphertext before %s even when new offline writes are disabled', async action => {
      vi.stubGlobal('indexedDB', { databases: async () => [{ name: DATABASE_NAME, version: DATABASE_VERSION }] });
      const existing = { ...draft, historical: 1, recordings: 2 };
      vi.mocked(readExitInventory).mockResolvedValue(existing);
      const { sent, approve } = review({ enabled: false, action });
      await screen.findByText(/本版本未开放离线恢复/);
      expect(readExitInventory).toHaveBeenCalledWith('owner', 'device', DATABASE_NAME, 'existing');
      screen.getByText(/上次登录还留下 1 条草稿/);
      screen.getByText(/2 个加密录音片段/);
      absent(submit); absent(download);
      expect(approve).not.toHaveBeenCalled();
      if (action === 'deleteAccount') {
        absent(keep);
        await click(discard);
        screen.getByText(/未同步草稿和录音将永久无法恢复/);
        expect(approve).not.toHaveBeenCalled();
        vi.mocked(readExitInventory).mockResolvedValue({ ...existing, fingerprint: 'another edit' });
        await click(confirm);
        expect(sent).not.toHaveBeenCalled();
        await screen.findByText(/待处理内容已变化/);
      } else {
        await click(keep);
        expect(sent).toHaveBeenCalledWith(undefined);
      }
      expect(discardExitInventory).not.toHaveBeenCalled();
    });

  it.each([undefined, {}, { databases: async () => { throw new Error('denied'); } },
    ...[DATABASE_VERSION - 1, DATABASE_VERSION + 1].map(version => ({
      databases: async () => [{ name: DATABASE_NAME, version }],
    }))])('requires explicit risk confirmation for an uninspectable store %#', async store => {
    vi.stubGlobal('indexedDB', store);
    const { approve, sent } = review({ enabled: false, action: 'deleteAccount' });
    await click('仍要继续');
    screen.getByText(/注销将销毁全部恢复密钥，未同步的加密草稿和录音将永久无法恢复/);
    expect(approve).not.toHaveBeenCalled();
    await click('确认风险并继续');
    expect(sent).toHaveBeenCalledWith(undefined);
    expect(readExitInventory).not.toHaveBeenCalled();
    expect(discardExitInventory).not.toHaveBeenCalled();
  });

  it('aborts creation or upgrade if the database is replaced after enumeration', async () => {
    const abort = vi.fn();
    const request = { transaction: { abort } } as unknown as IDBOpenDBRequest;
    vi.stubGlobal('indexedDB', { open: () => request });
    const reading = openCacheDatabase(DATABASE_NAME, 'existing');
    request.onupgradeneeded!.call(request, { oldVersion: 0 } as IDBVersionChangeEvent);
    expect(abort).toHaveBeenCalledOnce();
    request.onerror!.call(request, new Event('error'));
    await expect(reading).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  });

  it('stops if a store appears after a confirmed empty inventory', async () => {
    const databases = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{ name: DATABASE_NAME, version: DATABASE_VERSION }]);
    vi.stubGlobal('indexedDB', { databases });
    const { sent } = review({ enabled: false, action: 'deleteAccount' });
    await screen.findByText(/待处理内容已变化/);
    expect(sent).not.toHaveBeenCalled();
  });

  it('checks memory-only audio even while offline drafts are disabled', async () => {
    vi.mocked(readExitPage).mockResolvedValue({ ...idle, audio: { ...idle.audio, pending: 3, unsafe: true }, fingerprint: 'tail' });
    const { sent } = review({ enabled: false });
    await screen.findByText(/本页有 3 个录音片段未确认上传/);
    expect(readExitInventory).not.toHaveBeenCalled();
    absent(keep);
    await click(discard);
    expect(sent).not.toHaveBeenCalled();
    await click(confirm);
    expect(sent).toHaveBeenCalledWith(undefined);
  });

  it.each(['active', 'elsewhere'] as const)('blocks exit while recording is %s', async risk => {
    vi.mocked(readExitPage).mockResolvedValue({ ...idle, elsewhere: risk === 'elsewhere',
      audio: { ...idle.audio, active: risk === 'active', unsafe: risk === 'active' }, fingerprint: risk });
    const { approve } = review({ enabled: false });
    await screen.findByRole('alert');
    absent(discard);
    absent(keep);
    expect(approve).not.toHaveBeenCalled();
  });

  it('requires two explicit choices to proceed when metadata is unavailable and never requests cleanup', async () => {
    vi.mocked(readExitInventory).mockRejectedValue(new Error('DATABASE_BLOCKED'));
    const { sent, approve } = review();
    await click('仍要继续');
    expect(approve).not.toHaveBeenCalled();
    await click('确认风险并继续');
    expect(sent).toHaveBeenCalledWith(undefined);
    expect(discardExitInventory).not.toHaveBeenCalled();
  });

  it('rejects the decision if the session was replaced while the prompt was open', async () => {
    const { holds, sent, cancel, verify } = review();
    await screen.findByRole('button', { name: keep });
    holds.mockReturnValue(false);
    await click(keep);
    expect(cancel).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledOnce();
    expect(sent).not.toHaveBeenCalled();
    expect(discardExitInventory).not.toHaveBeenCalled();
  });
});
