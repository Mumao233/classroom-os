import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Link } from 'react-router';
import type { OfflineSyncRuntime } from '../sync/runtime';
import { ConflictPanel, ConflictRecoveryList } from '../sync/ConflictPanel';
import { useOfflineState } from '../features/offline-review';
import { Button, Input, Panel, StatusBadge } from '../ui';

/** INT-7: off unless the build enables it for a deployment whose server has trusted devices and cache keys on. */
export const OFFLINE_ENABLED = import.meta.env.VITE_OFFLINE === 'enabled';

type Purpose = 'drafts' | 'learning';
const LABEL: Record<Purpose, string> = { drafts: '草稿', learning: '学习缓存' };
type Notice = { kind: 'expiring' | 'expired'; scope: Purpose } | { kind: 'reconnect' } | { kind: 'access' } | null;

const failure = (error: unknown) => {
  const code = (error as { code?: string }).code;
  if (code === 'DISABLED' || code === 'SERVICE_DISABLED') return '此部署未开启离线使用。';
  if (code === 'FORBIDDEN') return '只有已信任的设备可以离线使用。请先在设备列表里信任本设备。';
  if (code === 'REAUTH_REQUIRED' || code === 'INVALID_CREDENTIALS') return '密码或验证码不正确，请重试。';
  if (code === 'SYNC_BUSY') return '另一项解锁仍在进行，请稍候。';
  if (code === 'LOCKED') return '登录状态已变化，请重新登录后再解锁。';
  return '暂时无法解锁，请联网后重试。';
};
const STATE: Record<string, string> = { local_only: '待提交', syncing: '正在提交', synced: '已提交', conflict: '有冲突', failed: '提交失败', restricted: '无权提交' };
type Row = { reference: { objectId: string; operationId?: string }; state: string; error?: string | null };
/**
 * Failures that do not establish what the server did (a lost answer, an unavailable service or receipt lookup):
 * the write may already be applied, so the row awaits confirmation instead of being reported as not accepted.
 */
const UNCONFIRMED = new Set(['SYNC_FAILED', 'RESULT_UNKNOWN', 'RESULT_UNAVAILABLE', 'STORAGE_UNAVAILABLE', 'RATE_LIMITED', 'SERVICE_DISABLED',
  'CAPACITY_EXCEEDED', 'INVALID_RECEIPT', 'LOCKED', 'PENDING']);
const unconfirmed = (row: Row) => row.state === 'failed' && UNCONFIRMED.has(row.error ?? 'SYNC_FAILED');
export const rowState = (row: Row) => unconfirmed(row) ? '待确认' : STATE[row.state] ?? row.state;
type QueueView = { unlocked: boolean; pending: ReadonlyArray<Row> };
const rowKey = (row: Row) => JSON.stringify([row.reference.objectId, row.reference.operationId ?? null]);
/**
 * What a send achieved, from the queue before and after it. The runtime drops a row once the server acknowledged
 * it, so a row that left the queue while drafts stayed unlocked was submitted; anything else is reported as it is.
 */
export function flushSummary(before: QueueView, after: QueueView): string {
  if (!after.unlocked) return '草稿已锁定，提交结果尚未确认。内容仍加密保留，重新解锁后会再核对。';
  const remaining = new Set(after.pending.map(rowKey));
  const rows = after.pending.filter(row => before.pending.some(item => rowKey(item) === rowKey(row)));
  const count = (state: string) => rows.filter(row => row.state === state).length;
  const synced = before.pending.filter(row => !remaining.has(rowKey(row))).length + count('synced');
  const conflict = count('conflict'), refused = count('restricted') + rows.filter(row => row.state === 'failed' && !unconfirmed(row)).length;
  const waiting = rows.length - count('synced') - conflict - refused;
  const parts = [synced && `${synced} 条已提交`, conflict && `${conflict} 条有冲突，请在下方处理`, refused && `${refused} 条未被接受，内容仍加密保留`,
    waiting && `${waiting} 条尚未确认，内容仍加密保留，稍后会再试`].filter(Boolean);
  return parts.length ? `离线保存的修改：${parts.join('；')}。` : '没有待提交的离线修改。';
}
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Re-renders on runtime changes and once a minute, so the remaining time stays current. */
function useWindows(runtime: OfflineSyncRuntime) {
  const [, tick] = useState(0);
  useEffect(() => { const id = setInterval(() => tick(n => n + 1), 60_000); return () => clearInterval(id); }, []);
  return useSyncExternalStore(
    listener => { runtime.addEventListener('change', listener); return () => runtime.removeEventListener('change', listener); },
    () => JSON.stringify(runtime.windows()),
  );
}

/** A warning before a purpose's offline window closes, and a notice after it has closed. Shown on every page. */
export function OfflineNotice({ runtime, accountPath, className }: { runtime: OfflineSyncRuntime; accountPath: string; className?: string }) {
  const [notice, setNotice] = useState<Notice>(null);
  useEffect(() => {
    const listen = (kind: 'expiring' | 'expired') => (event: Event) => {
      const scope = (event as CustomEvent<{ scope: string }>).detail?.scope;
      if (scope === 'drafts' || scope === 'learning') setNotice({ kind, scope });
    };
    const expiring = listen('expiring'), expired = listen('expired');
    // Reconnecting locks every window. Drafts saved offline wait, encrypted, until drafts are unlocked again.
    let waiting = false;
    const change = () => { waiting = runtime.snapshot().pending.length > 0; };
    const locked = () => { if (waiting) setNotice({ kind: 'reconnect' }); waiting = false; };
    const access = (event: Event) => {
      if ((event as CustomEvent<{ hadAccess: boolean }>).detail.hadAccess) setNotice({ kind: 'access' });
    };
    runtime.addEventListener('authority-changed', access);
    runtime.addEventListener('expiring', expiring);
    runtime.addEventListener('expired', expired);
    runtime.addEventListener('change', change);
    runtime.addEventListener('locked', locked);
    return () => {
      runtime.removeEventListener('expiring', expiring); runtime.removeEventListener('expired', expired);
      runtime.removeEventListener('change', change); runtime.removeEventListener('locked', locked);
      runtime.removeEventListener('authority-changed', access);
    };
  }, [runtime]);
  if (!notice) return null;
  const text = notice.kind === 'access' ? '内容访问权限有变化，草稿和学习缓存已锁定。未提交的草稿仍加密保留，请联网后重新验证。'
    : notice.kind === 'reconnect' ? '已重新联网。离线保存的修改仍加密保留在本设备，在账号与安全页解锁草稿后会提交。'
    : notice.kind === 'expiring'
    ? `${LABEL[notice.scope]}的离线使用即将到期。到期后内容仍保留在本设备上，联网重新验证即可继续。`
    : `${LABEL[notice.scope]}的离线使用已到期，已关闭。内容仍保留在本设备上，联网后在账号与安全页重新解锁。`;
  return <div className={className} role={notice.kind === 'expiring' ? 'status' : 'alert'}>
    <p>{text} <Link to={accountPath}>前往解锁</Link></p>
    <Button variant="ghost" onClick={() => setNotice(null)}>知道了</Button>
  </div>;
}

/** Account page section: unlock each purpose for offline use and see when each window closes. */
export function OfflinePanel({ runtime, online }: { runtime: OfflineSyncRuntime; online: boolean }) {
  const windows = JSON.parse(useWindows(runtime)) as Array<{ scope: Purpose; expiresAt: number }>;
  const pending = useOfflineState(runtime)?.pending ?? [];
  const [password, setPassword] = useState('');
  const [mfa, setMfa] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const clear = () => setMessage('');
    runtime.addEventListener('authority-changed', clear);
    return () => runtime.removeEventListener('authority-changed', clear);
  }, [runtime]);
  const open = (scope: Purpose) => windows.find(window => window.scope === scope);
  const unlock = (scope: Purpose) => async (event?: FormEvent) => {
    event?.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      if (scope === 'drafts') await runtime.unlock(password, mfa || undefined);
      else await runtime.unlockLearning(password, mfa || undefined);
      setMessage(`${LABEL[scope]}已解锁。`);
      // Identity, authority and tombstones were just checked by the unlock: send what was saved offline.
      if (scope === 'drafts' && runtime.snapshot().pending.length) {
        const before = runtime.snapshot();
        try { await runtime.flush(); setMessage(`草稿已解锁。${flushSummary(before, runtime.snapshot())}`); }
        catch { setMessage('草稿已解锁，但离线修改暂未全部提交。内容仍加密保留，稍后会再试。'); }
      }
    } catch (error) { setMessage(failure(error)); }
    finally { setPassword(''); setMfa(''); setBusy(false); }
  };
  return <Panel>
    <h2>离线使用</h2>
    <p>草稿和学习缓存分别解锁。每种内容解锁后，断网时最多继续使用 30 分钟，到期时间各自计算，一种到期不影响另一种。</p>
    <ul>
      {(['drafts', 'learning'] as const).map(scope => {
        const window = open(scope);
        return <li key={scope}>{LABEL[scope]}：{window
          ? <><StatusBadge tone="success">已解锁</StatusBadge> {clock(window.expiresAt)} 到期</>
          : <StatusBadge tone="neutral">未解锁</StatusBadge>}</li>;
      })}
    </ul>
    <form onSubmit={unlock('drafts')}>
      <Input label="当前密码" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} />
      <Input label="验证器验证码（如已开启）" type="text" inputMode="numeric" autoComplete="one-time-code" value={mfa} onChange={e => setMfa(e.target.value)} />
      <Button type="submit" disabled={busy || !online || !password}>解锁草稿</Button>{' '}
      <Button variant="secondary" disabled={busy || !online || !password} onClick={() => void unlock('learning')()}>解锁学习缓存</Button>
    </form>
    {!online && <p>解锁需要联网。</p>}
    {message && <p role="status">{message}</p>}
    {open('drafts') && pending.length > 0 && <>
      <h3>离线保存的修改</h3>
      <ul>{pending.map(row => <li key={`${row.reference.objectId}:${row.reference.operationId}`}>
        {row.reference.objectType === 'personal_revision' ? '个人稿' : '修改'} · {rowState(row)}
        {row.state === 'conflict' && <ConflictPanel runtime={runtime} reference={row.reference} generation={row.reference.generation + 1} />}
      </li>)}</ul>
      <Button variant="secondary" disabled={busy || !online} onClick={() => { setMessage(''); const before = runtime.snapshot(); void runtime.flush().then(() => setMessage(flushSummary(before, runtime.snapshot())), () => setMessage('暂未全部提交，内容仍加密保留。')); }}>立即提交</Button>
    </>}
    {open('drafts') && <ConflictRecoveryList runtime={runtime} />}
  </Panel>;
}
