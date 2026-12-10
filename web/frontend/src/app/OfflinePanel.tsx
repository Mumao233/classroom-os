import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { Link } from 'react-router';
import type { OfflineSyncRuntime } from '../sync/runtime';
import { ConflictRecoveryList } from '../sync/ConflictPanel';
import { Button, Input, Panel, StatusBadge } from '../ui';

/** INT-7: off unless the build enables it for a deployment whose server has trusted devices and cache keys on. */
export const OFFLINE_ENABLED = import.meta.env.VITE_OFFLINE === 'enabled';

type Purpose = 'drafts' | 'learning';
const LABEL: Record<Purpose, string> = { drafts: '草稿', learning: '学习缓存' };
type Notice = { kind: 'expiring' | 'expired'; scope: Purpose } | null;

const failure = (error: unknown) => {
  const code = (error as { code?: string }).code;
  if (code === 'DISABLED' || code === 'SERVICE_DISABLED') return '此部署未开启离线使用。';
  if (code === 'FORBIDDEN') return '只有已信任的设备可以离线使用。请先在设备列表里信任本设备。';
  if (code === 'REAUTH_REQUIRED' || code === 'INVALID_CREDENTIALS') return '密码或验证码不正确，请重试。';
  if (code === 'SYNC_BUSY') return '另一项解锁仍在进行，请稍候。';
  if (code === 'LOCKED') return '登录状态已变化，请重新登录后再解锁。';
  return '暂时无法解锁，请联网后重试。';
};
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
    runtime.addEventListener('expiring', expiring);
    runtime.addEventListener('expired', expired);
    return () => { runtime.removeEventListener('expiring', expiring); runtime.removeEventListener('expired', expired); };
  }, [runtime]);
  if (!notice) return null;
  const text = notice.kind === 'expiring'
    ? `${LABEL[notice.scope]}的离线使用即将到期。到期后内容仍保留在本设备上，联网重新验证即可继续。`
    : `${LABEL[notice.scope]}的离线使用已到期，已关闭。内容仍保留在本设备上，联网后在账号与安全页重新解锁。`;
  return <div className={className} role={notice.kind === 'expired' ? 'alert' : 'status'}>
    <p>{text} <Link to={accountPath}>前往解锁</Link></p>
    <Button variant="ghost" onClick={() => setNotice(null)}>知道了</Button>
  </div>;
}

/** Account page section: unlock each purpose for offline use and see when each window closes. */
export function OfflinePanel({ runtime, online }: { runtime: OfflineSyncRuntime; online: boolean }) {
  const windows = JSON.parse(useWindows(runtime)) as Array<{ scope: Purpose; expiresAt: number }>;
  const [password, setPassword] = useState('');
  const [mfa, setMfa] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const open = (scope: Purpose) => windows.find(window => window.scope === scope);
  const unlock = (scope: Purpose) => async (event?: FormEvent) => {
    event?.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      if (scope === 'drafts') await runtime.unlock(password, mfa || undefined);
      else await runtime.unlockLearning(password, mfa || undefined);
      setMessage(`${LABEL[scope]}已解锁。`);
    } catch (error) { setMessage(failure(error)); }
    finally { setPassword(''); setMfa(''); setBusy(false); }
  };
  return <Panel>
    <h2>离线使用</h2>
    <p>草稿和学习缓存分别解锁。每种内容解锁后，断网时最多继续使用 30 分钟，到期时间各自计算。重新解锁草稿会同时关闭学习缓存，需要的话再解锁一次学习缓存。</p>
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
    {open('drafts') && <ConflictRecoveryList runtime={runtime} />}
  </Panel>;
}
