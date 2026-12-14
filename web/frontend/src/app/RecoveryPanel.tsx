import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation } from 'react-router';
import type { AuthClient } from '../api/auth-client';
import type { components } from '../generated/openapi';
import { useOfflineState } from '../features/offline-review';
import { HistoricalRecovery, listLeftovers, listRecoverableKeys, removeLeftover } from '../sync/historical-recovery';
import type { Leftover, RecoverableKey, RecoveryOutcome } from '../sync/historical-recovery';
import type { OfflineSyncRuntime } from '../sync/runtime';
import type { CacheWrite } from '../cache/types';
import { listRecordings } from '../cache/recording-pool';
import { Button, Input, Panel, StatusBadge } from '../ui';
import { flushSummary, rowState } from './OfflinePanel';
import { downloadDrafts } from './draft-download';
import styles from './AuthWorkbench.module.css';

type Session = components['schemas']['SessionContext'];
type Entry = { key: RecoverableKey; local: Leftover | null };
type Listing = { entries: Entry[]; orphans: Leftover[]; disabled: boolean };

const date = (value: string | number) => new Date(value).toLocaleDateString('zh-CN');
const failure = (error: unknown) => {
  const code = (error as { code?: string }).code;
  if (code === 'SERVICE_DISABLED' || code === 'DISABLED') return '此部署未开启恢复。内容仍加密保留在本浏览器。';
  if (code === 'REAUTH_REQUIRED' || code === 'INVALID_CREDENTIALS' || code === 'UNAUTHENTICATED') return '密码或验证码不正确，或者需要重新登录一次，请重试。';
  if (code === 'GONE') return '这项内容已处理，或者已过恢复期限。请刷新列表。';
  if (code === 'RATE_LIMITED') return '尝试过于频繁，请稍后再试。';
  if (code === 'LOCKED' || code === 'STALE_OPERATION') return '恢复窗口已关闭，内容仍加密保留。请重新打开。';
  if (code === 'REVISION_CONFLICT') return '本设备已有同一内容的修改。请先在“离线使用”里处理它，再移动这一条。';
  if (code === 'QUOTA_EXCEEDED') return '本设备的草稿空间不足。请先提交已有修改，或者改用导出。';
  return '本次操作没有完成，内容仍加密保留。请联网后重试。';
};


/** Shown on every page: an earlier sign-in left unsynced content here. Reads only this account's metadata on this browser. */
export function LeftoverNotice({ session, accountPath, className, localDraftsOnly = false }: { session: Session; accountPath: string; className?: string; localDraftsOnly?: boolean }) {
  const [items, setItems] = useState(0);
  const [audio, setAudio] = useState(false);
  const owner = session.user.id, device = session.device_id;
  // Counted again on every page change, so it goes once the content was handled. The account page shows the list itself.
  const { pathname } = useLocation();
  useEffect(() => {
    let active = true;
    setItems(0);
    setAudio(false);
    if (pathname === accountPath) return;
    void listLeftovers(owner, device).then(found => {
      if (active) setItems(found.filter(row => row.scope === 'drafts' && row.deviceId !== device).reduce((sum, value) => sum + value.items, 0));
    }, () => undefined);
    if (!localDraftsOnly) void listRecordings(owner).then(found => { if (active) setAudio(found.length > 0); }, () => undefined);
    return () => { active = false; };
  }, [owner, device, pathname, accountPath, localDraftsOnly]);
  if (!items && !audio) return null;
  return <div className={className} role="status">
    <p>{items > 0 && <>上次登录在这个浏览器里留下 {items} 条未提交的{localDraftsOnly ? '草稿' : '内容'}，已加密保留。</>}
      {audio && '本浏览器有未确认上传的录音。请在停录或租约失效后 7 天内补传或导出。'}<Link to={accountPath}>前往处理</Link></p>
    <Button variant="ghost" onClick={() => { setItems(0); setAudio(false); }}>知道了</Button>
  </div>;
}

/** Account page section: what earlier sign-ins left unsynced, and the way to submit, export or give it up. */
export function RecoveryPanel({ client, session, offline, online, recordingRevision, localDraftsOnly = false, onApplied }: {
  client: AuthClient; session: Session; offline: OfflineSyncRuntime; online: boolean; recordingRevision: number; localDraftsOnly?: boolean;
  onApplied?: () => void;
}) {
  const owner = session.user.id, device = session.device_id;
  const [listing, setListing] = useState<Listing | null>(null);
  const [opened, setOpened] = useState<HistoricalRecovery | null>(null);
  const [password, setPassword] = useState('');
  const [mfa, setMfa] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [giveUp, setGiveUp] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(async (): Promise<Listing> => {
    const local = (await listLeftovers(owner, device, undefined, localDraftsOnly)).filter(value =>
      value.deviceId !== device && (!localDraftsOnly || value.scope === 'drafts'));
    if (localDraftsOnly && !local.length) return { entries: [], orphans: [], disabled: false };
    let keys: RecoverableKey[] = [], disabled = false;
    try { keys = await listRecoverableKeys(client); }
    catch (error) {
      if ((error as { code?: string }).code !== 'SERVICE_DISABLED') throw error;
      disabled = true;
    }
    const entries = keys.filter(key => !localDraftsOnly || (key.scope === 'drafts' && key.class_session_id === null && key.capture_epoch_id === undefined))
      .map(key => ({ key, local: local.find(value => value.keyId === key.key_id && value.deviceId === key.source_device_id && value.scope === key.scope) ?? null }))
      .filter(({ key, local }) => local || (!localDraftsOnly && (key.scope !== 'recording_recovery' || key.reported_pending !== 0)));
    return { disabled, entries,
      orphans: local.filter(value => value.items > 0 && value.scope === 'drafts' && !entries.some(entry => entry.local === value)) };
  }, [client, owner, device, localDraftsOnly]);
  useEffect(() => {
    if (!online) return;
    let active = true;
    void load().then(value => { if (active) setListing(value); }, () => { if (active) setMessage('暂时无法读取上次登录留下的内容，请稍后刷新。'); });
    return () => { active = false; };
  }, [load, online, recordingRevision]);
  // The key lives only as long as this view: leaving the page closes the window, also one that is still being unlocked.
  // Keep the reference across the transition from unlocking to opened, including before React commits.
  const activeRecovery = useRef<HistoricalRecovery | null>(null);
  useEffect(() => {
    const lock = () => activeRecovery.current?.lockNow();
    offline.addEventListener('authority-changed', lock);
    return () => {
      offline.removeEventListener('authority-changed', lock);
      activeRecovery.current?.close();
      activeRecovery.current = null;
    };
  }, [offline]);
  useEffect(() => () => {
    if (opened && activeRecovery.current === opened) { activeRecovery.current = null; opened.close(); }
  }, [opened]);
  // As for the ordinary offline windows (Workspace): the service coming back closes it, with or without a browser event.
  // An unlock that spans the outage is refused as well.
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) activeRecovery.current?.lockNow();
    wasOnline.current = online;
  }, [online, opened]);
  useEffect(() => {
    if (!opened) return;
    const closed = () => { setOpened(null); setMessage('恢复窗口已关闭，内容仍加密保留在本浏览器。'); };
    opened.addEventListener('locked', closed);
    opened.addEventListener('expired', closed);
    // It may have closed between the unlock and this effect; that event is already gone.
    if (!opened.snapshot().unlocked) closed();
    return () => { opened.removeEventListener('locked', closed); opened.removeEventListener('expired', closed); };
  }, [opened]);
  useEffect(() => {
    if (!opened || !onApplied) return;
    opened.addEventListener('applied', onApplied);
    return () => opened.removeEventListener('applied', onApplied);
  }, [opened, onApplied]);

  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setMessage('');
    try { setMessage(await work()); }
    catch (error) { setMessage(failure(error)); }
    finally { setBusy(false); }
  };
  const refresh = async () => { setListing(await load()); };
  const credentials = () => {
    const used: [string, string | undefined] = [password, mfa || undefined];
    setPassword(''); setMfa(''); setConfirmed(false); setGiveUp(null);
    return used;
  };
  const open = (entry: Entry) => (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !entry.local || entry.key.scope !== 'drafts' || entry.key.requires_new_login) return;
    void run(async () => {
      const recovery = new HistoricalRecovery(client, entry.key);
      activeRecovery.current = recovery;
      try { await recovery.unlock(...credentials()); }
      catch (error) {
        if (activeRecovery.current === recovery) { activeRecovery.current = null; recovery.close(); }
        throw error;
      }
      // The page went away meanwhile and has closed it.
      if (activeRecovery.current !== recovery) return '';
      setOpened(recovery);
      return '已打开，最多可查看 30 分钟。';
    });
  };
  const abandonElsewhere = (key: RecoverableKey) => run(async () => {
    const recovery = new HistoricalRecovery(client, key);
    try { await recovery.confirmOnly(...credentials()); await recovery.finish('abandoned'); }
    finally { recovery.close(); }
    await refresh();
    return '已放弃，不会再提醒。';
  });

  if (!listing || (!listing.entries.length && !listing.orphans.length)) return message ? <Panel><p role="status">{message}</p></Panel> : null;
  const ready = online && !busy && !!password && confirmed && (!session.user.mfa_enabled || /^\d{6}$/.test(mfa));
  return <Panel>
    <h2>上次登录留下的内容</h2>
    {localDraftsOnly ? <p>这里只能取回此账号在本浏览器中留下的加密草稿，不含学习缓存或录音。请联网验证身份。打开后不会自动提交，可以先导出核对。</p>
      : <p>每次完整登录都算一台新设备。之前的登录结束时没有提交的修改仍加密保留在当时的浏览器里，你可以取回后提交、导出或放弃。</p>}
    {listing.disabled && <p>此部署未开启恢复，下面的内容暂时无法打开。</p>}
    {!opened && listing.entries.length > 0 && <div className={styles.form}>
      <Input label="取回内容用的当前密码" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} />
      {(!localDraftsOnly || session.user.mfa_enabled) && <Input label="取回内容用的验证码（如已开启）" type="text" inputMode="numeric" maxLength={6} autoComplete="one-time-code" value={mfa} onChange={e => setMfa(e.target.value)} />}
      <label className={styles.check}><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />我确认处理自己之前登录留下的内容</label>
    </div>}
    <ul className={styles.list}>
      {listing.entries.map(({ key, local }) => {
        const label = key.scope === 'drafts' ? '草稿' : '录音';
        const isOpen = opened?.source.key_id === key.key_id;
        return <li key={key.key_id}>
          <div>
            <strong>{key.source_device_name}</strong> · {label}{local && ` · 本浏览器 ${local.items} 条`}
            <p>登录于 {date(key.superseded_at)} 结束。{date(key.destroy_at)} 之后无法再恢复。</p>
            {local?.items === 0 && <p>本浏览器已没有待提交的草稿。核对保存结果后，请打开并选择“完成”。</p>}
            {key.requires_new_login && <p>需要先退出并重新登录一次，才能取回。</p>}
            {!local && <p>内容不在这个浏览器里。请在当时使用的浏览器登录后处理；如果不再需要，可以在这里放弃。</p>}
            {local && key.scope === 'recording_recovery' && <p>请在“待上传录音”中单独验证，补传或导出片段。</p>}
          </div>
          {!opened && !key.requires_new_login && local && key.scope === 'drafts' && <Button disabled={!ready} onClick={open({ key, local })}>打开</Button>}
          {!opened && !key.requires_new_login && !local && (giveUp === key.key_id
            ? <Button variant="danger" disabled={!ready} onClick={() => void abandonElsewhere(key)}>确认放弃，无法找回</Button>
            : <Button variant="secondary" disabled={!ready} onClick={() => setGiveUp(key.key_id)}>放弃</Button>)}
          {isOpen && <OpenRecovery recovery={opened} offline={offline} online={online} busy={busy} run={run}
            done={async text => { setOpened(null); await refresh(); return text; }} />}
        </li>;
      })}
      {listing.orphans.map(value => <li key={`${value.deviceId}:${value.keyId}`}>
        <div>
          <strong>{value.scope === 'drafts' ? '草稿' : '录音'}</strong> · 本浏览器 {value.items} 条 · 最后使用于 {date(value.lastUsedAt)}
          {!listing.disabled && <p>服务端没有列出它的密钥：那次登录可能仍然有效（可在登录列表里结束它），也可能已过恢复期限。</p>}
        </div>
        {!localDraftsOnly && !listing.disabled && (giveUp === value.keyId
          ? <Button variant="danger" disabled={busy} onClick={() => void run(async () => { await removeLeftover(owner, device, value); setGiveUp(null); await refresh(); return '已从本浏览器删除。'; })}>确认删除，无法找回</Button>
          : <Button variant="ghost" disabled={busy} onClick={() => setGiveUp(value.keyId)}>从本浏览器删除</Button>)}
      </li>)}
    </ul>
    {!online && <p>取回内容需要联网。</p>}
    {message && <p role="status">{message}</p>}
  </Panel>;
}

/** The drafts of one opened key. Nothing is sent before the user asks, and nothing is deleted before the server answered. */
function OpenRecovery({ recovery, offline, online, busy, run, done }: {
  recovery: HistoricalRecovery; offline: OfflineSyncRuntime; online: boolean; busy: boolean;
  run: (work: () => Promise<string>) => Promise<void>; done: (message: string) => Promise<string>;
}) {
  const pending = useOfflineState(recovery)?.pending ?? [];
  const draftsOpen = useOfflineState(offline)?.unlocked === true;
  const [left, setLeft] = useState<{ items: number; unexported: number } | null>(null);
  const [saved, setSaved] = useState(false);
  const [abandoning, setAbandoning] = useState(false);
  const measure = useCallback(async () => { setLeft(await recovery.remaining()); }, [recovery]);
  useEffect(() => { void measure().catch(() => undefined); }, [measure, pending.length]);
  const submit = () => run(async () => {
    const before = recovery.snapshot();
    await recovery.flush();
    await measure();
    return flushSummary(before, recovery.snapshot());
  });
  const exportAll = () => run(async () => {
    const window = recovery.authorizationWindow;
    const { items, withheld } = await recovery.exportText();
    if (!recovery.snapshot().unlocked || window !== recovery.authorizationWindow) return '恢复窗口已关闭，未导出文件。';
    setSaved(false);
    if (items.length) downloadDrafts(items);
    await measure();
    return [items.length ? `已生成包含 ${items.length} 条内容的文件，请确认它已保存。` : '没有可以导出的内容。',
      withheld ? `${withheld} 条的来源已删除或无权查看，不能导出。` : ''].join('');
  });
  const move = (reference: CacheWrite) => run(async () => {
    await recovery.moveDraft(reference, offline);
    await measure();
    try { await offline.flush(); } catch { /* It is stored in this device's queue, which sends again later. */ }
    return '已移到本设备，请在“离线使用”里继续处理。';
  });
  const finish = (outcome: RecoveryOutcome, text: string) => run(async () => { await recovery.finish(outcome); return done(text); });
  const empty = left?.items === 0, allExported = !!left && left.items > 0 && left.unexported === 0;
  return <div className={styles.section}>
    {pending.length > 0 && <ul>{pending.map(row => <li key={`${row.reference.objectId}:${row.reference.operationId}`}>
      <span>{row.reference.resolutionOf ? '冲突处理' : '修改'} · <StatusBadge tone={row.state === 'conflict' || row.state === 'restricted' ? 'warning' : 'neutral'}>{rowState(row)}</StatusBadge></span>
      {row.state === 'conflict' && (draftsOpen
        ? <Button variant="secondary" disabled={busy || !online} onClick={() => void move(row.reference)}>移到本设备处理冲突</Button>
        : <span>处理冲突需要先信任本设备并解锁草稿，也可以导出。</span>)}
    </li>)}</ul>}
    {left && left.items > pending.length && <p>另有 {left.items - pending.length} 条没有提交过的合并稿，只能导出。</p>}
    <div className={styles.actions}>
      <Button disabled={busy || !online || !pending.length} onClick={() => void submit()}>提交全部</Button>
      <Button variant="secondary" disabled={busy || !online || empty} onClick={() => void exportAll()}>导出为文件</Button>
      {empty && <Button disabled={busy || !online} onClick={() => void finish('synced', '已处理完毕，本浏览器里的旧内容已清除。')}>完成</Button>}
      {!empty && !abandoning && <Button variant="ghost" disabled={busy} onClick={() => setAbandoning(true)}>放弃剩余内容</Button>}
      <Button variant="ghost" disabled={busy} onClick={() => recovery.lockNow()}>暂不处理</Button>
    </div>
    {allExported && <>
      <label className={styles.check}><input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} />我已打开导出的文件，确认内容完整</label>
      <div className={styles.actions}><Button disabled={busy || !online || !saved} onClick={() => void finish('exported', '已记录为导出，本浏览器里的旧内容已清除。')}>清除本浏览器里的旧内容</Button></div>
    </>}
    {abandoning && <>
      <p>放弃后，这里剩下的 {left?.items ?? pending.length} 条内容会被删除，无法找回。</p>
      <div className={styles.actions}>
        <Button variant="danger" disabled={busy || !online} onClick={() => void finish('abandoned', '已放弃，本浏览器里的旧内容已清除。')}>确认放弃，无法找回</Button>
        <Button variant="ghost" disabled={busy} onClick={() => setAbandoning(false)}>返回</Button>
      </div>
    </>}
  </div>;
}
