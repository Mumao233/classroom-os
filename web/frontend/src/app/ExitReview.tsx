import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AuthError, type AuthClient } from '../api/auth-client';
import { sha256 } from '../capture/ports';
import { readExitInventory, type ExitInventory } from '../cache/exit-inventory';
import { DATABASE_NAME, DATABASE_VERSION } from '../cache/indexed-db';
import type { components } from '../generated/openapi';
import { exportDraftText } from '../sync/historical-recovery';
import type { OfflineSyncRuntime } from '../sync/runtime';
import { Button, Dialog, Input } from '../ui';
import { readExitPage, type ExitPage } from './exit-page';
import { ALPHA_BETA } from './access';
import { downloadDrafts } from './draft-download';
import styles from './AuthWorkbench.module.css';

type Session = components['schemas']['SessionContext'];
const labels = {
  logout: '退出当前会话', logoutAll: '退出全部会话', deleteAccount: '注销账户', changePassword: '更改密码',
  disableMfa: '关闭双重验证', confirmMfa: '确认新验证器', revokeDevice: '撤销当前设备',
};
export type ExitAction = keyof typeof labels;
export type ExitApproval = { recheck(): Promise<void>; discard?: ExitInventory };
export const ExitWorkspace = createContext<{ runtime: OfflineSyncRuntime | null; online: boolean; localDraftRecovery?: boolean }>({ runtime: null, online: true });

type Check = { drafts: ExitInventory | null; page: ExitPage | null; unsaved: boolean };
const empty: ExitInventory = { current: 0, historical: 0, recordings: 0, currentDraftIds: [], fingerprint: '' };
const same = (a: Check, b: Check) => a.drafts?.fingerprint === b.drafts?.fingerprint
  && a.page?.fingerprint === b.page?.fingerprint && a.unsaved === b.unsaved;
const clear = ({ drafts, page, unsaved }: Check) => !!drafts && !drafts.current && !drafts.historical && !drafts.recordings
  && !!page && !page.edits && !page.audio.unsafe && page.elsewhere === false && !unsaved;

async function inspectStorage(session: Session, enabled: boolean): Promise<ExitInventory | null> {
  if (enabled) return readExitInventory(session.user.id, session.device_id);
  // Disabling offline writes does not remove ciphertext from earlier builds.
  const databases = await indexedDB.databases();
  const cache = databases.find(db => db.name === DATABASE_NAME);
  if (!cache) return empty;
  if (cache.version !== DATABASE_VERSION) return null;
  return readExitInventory(session.user.id, session.device_id, DATABASE_NAME, 'existing');
}

async function inspect(session: Session, runtime: OfflineSyncRuntime | null, enabled: boolean): Promise<Check> {
  let unsaved = false;
  if (enabled && runtime) {
    try { await runtime.awaitEditorDraftSaves(); } catch { unsaved = true; }
  }
  const drafts = await inspectStorage(session, enabled).catch(() => null);
  const page = await readExitPage(session.session_id).catch(() => null);
  if (enabled && runtime?.hasUnsavedEditorDrafts()) unsaved = true;
  return { drafts, page, unsaved };
}

type Props = {
  session: Session; client: AuthClient; action: ExitAction; enabled: boolean; historicalRecovery: boolean;
  cancel(): void; approve(approval: ExitApproval): Promise<void>; verify(): void;
};

/** Waiting for a decision must not block the auth host's cross-tab verification. */
export function ExitReview({ session, client, action, enabled, historicalRecovery, cancel, approve, verify }: Props) {
  const { runtime, online, localDraftRecovery } = useContext(ExitWorkspace);
  const recoverDrafts = historicalRecovery || !!(enabled && runtime && localDraftRecovery);
  const recoveryAvailable = useRef(recoverDrafts);
  useLayoutEffect(() => { recoveryAvailable.current = recoverDrafts; }, [recoverDrafts]);
  const [check, setCheck] = useState<Check | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'discard' | 'page' | 'unknown' | 'loss' | null>(null);
  const [exported, setExported] = useState(false);
  const [saved, setSaved] = useState(false);
  const [password, setPassword] = useState(''), [code, setCode] = useState('');
  const alive = useRef(false);
  const running = useRef(false);
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => {
    if (!alive.current) return false;
    if (client.holds(session)) return true;
    cancel(); verify(); return false;
  };
  const read = () => inspect(session, runtime, enabled);
  const show = (next: Check, text = '') => {
    setCheck(next); setMessage(text); setConfirm(null); setExported(false); setSaved(false);
  };
  const run = async (work: () => Promise<void>, failure: string) => {
    if (running.current || !current()) return;
    running.current = true; setBusy(true); setMessage('');
    try { await work(); }
    catch { if (current()) setMessage(failure); }
    finally { running.current = false; setBusy(false); }
  };

  // Never queue a second sign-out behind one from another tab: the cookie might by then have changed.
  const proceed = async (expected: Check, discard = false) => {
    const losingRecovery = () => recoverDrafts && !recoveryAvailable.current && !discard && action !== 'deleteAccount'
      && (!!expected.drafts?.current || !!expected.drafts?.historical);
    const submit = async () => {
      const latest = await read();
      if (!current()) return;
      if (!same(expected, latest)) { show(latest, '待处理内容已变化，请重新核对。'); return; }
      if (losingRecovery()) { show(latest, '草稿恢复暂不可用，请重新核对。'); return; }
      const recheck = async () => {
        const final = await read();
        if (!current()) throw new AuthError('STALE_ACCOUNT');
        if (!same(expected, final) || losingRecovery()) throw new AuthError('EXIT_CHANGED');
      };
      await approve({ recheck, discard: discard && expected.drafts && (expected.drafts.current || (action === 'deleteAccount' && expected.drafts.historical)) ? expected.drafts : undefined });
    };
    if (!navigator.locks) return submit();
    const scope = await sha256(new TextEncoder().encode(session.session_id));
    await navigator.locks.request('classroom-os:leave:' + scope, { ifAvailable: true }, async lock => {
      if (!lock) { show(expected, '另一个标签页正在结束会话，请等待并重新检查。'); return; }
      await submit();
    });
  };
  // Start once per mounted intent, including under Strict Mode. Renders during an attempt never resubmit it.
  const inspectOnce = useRef(() => void run(async () => {
    const initial = await read();
    if (!current()) return;
    if (clear(initial)) {
      try { await proceed(initial); }
      catch { if (current()) show(initial, '暂时无法核对会话，请稍后重试。'); }
    } else show(initial);
  }, '暂时无法核对会话，请稍后重试。'));
  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) inspectOnce.current(); });
    return () => { active = false; };
  }, []);

  if (!check) return <p role="status">{message || '正在检查本地内容…'}{message && <Button onClick={cancel}>取消操作</Button>}</p>;
  const { drafts, page, unsaved } = check;
  const audio = page?.audio;
  const unknown = !drafts || !page || page.elsewhere === null;
  const deleting = action === 'deleteAccount';
  const unlocked = enabled && runtime?.snapshot().unlocked;
  const local = !!drafts?.current;
  const audioRisk = !historicalRecovery && !!drafts?.recordings;
  const cannotRecover = !deleting && (audioRisk || (!historicalRecovery && !drafts)
    || (!recoverDrafts && (local || !!drafts?.historical)));
  const retain = recoverDrafts && !cannotRecover && !deleting;
  const blocked = !!audio?.active || !!page?.elsewhere || unsaved;
  const memoryOnly = !!page?.edits || !!audio?.unsafe;
  const finish = (discard = false) => void run(() => proceed(check, discard), '暂时无法核对会话，尚未继续。');
  const refresh = () => void run(async () => {
    if (unsaved && runtime) await runtime.retryEditorDraftSaves();
    const next = await read();
    if (current()) show(next);
  }, '暂时无法保存或检查，请稍后重试。');
  const handle = (mode: 'sync' | 'export') => void run(async () => {
    if (!runtime || !drafts) return;
    setExported(false); setSaved(false); setConfirm(null);
    if (!runtime.snapshot().unlocked) {
      const secret = password, mfa = code;
      setPassword(''); setCode('');
      await runtime.unlock(secret, mfa || undefined);
    }
    const before = await read();
    if (!current()) return;
    if (!same(check, before)) { show(before, '内容已变化，请重新核对。'); return; }
    if (mode === 'sync') {
      await runtime.flush();
      const after = await read();
      if (!current()) return;
      const state = runtime.snapshot();
      const complete = state.unlocked && !state.pending.length && after.drafts?.current === 0 && !after.unsaved;
      show(after, complete ? '本次登录的草稿队列已清空。' : '仍有未确认的草稿或冲突。请在“离线使用”中核对，或导出后处理。');
      return;
    }
    const revocations = JSON.stringify(runtime.snapshot().revocations);
    const window = runtime.authorizationWindow;
    const { items, withheld } = await exportDraftText(runtime);
    const after = await read();
    if (!current()) return;
    if (!same(check, after)) { show(after, '导出期间内容已变化，请重新检查。'); return; }
    const state = runtime.snapshot();
    const ids = new Set(items.map(item => item.id));
    if (!state.unlocked || runtime.authorizationWindow !== window || JSON.stringify(state.revocations) !== revocations || withheld || !items.length
      || ids.size !== drafts.currentDraftIds.length || drafts.currentDraftIds.some(id => !ids.has(id))) {
      setMessage('部分草稿已锁定、来源不可访问或尚未载入，无法完整导出。请重新解锁并核对。'); return;
    }
    downloadDrafts(items);
    setExported(true);
  }, mode === 'sync' ? '未能确认同步完成。请核对网络、解锁信息和队列状态。' : '导出未完成，原稿仍保留。请检查解锁信息和浏览器下载设置。');

  return <Dialog open onOpenChange={open => { if (!open && !busy) cancel(); }} title="离开前检查"
    description={`即将${labels[action]}。这里只检查本账号在这个浏览器中的内容，其他设备未检查。`}>
    {deleting && <p role="alert">注销将立即销毁本账号所有恢复密钥。即使已同步，注销后也无法再访问。需要留存的内容请先导出。</p>}
    {unknown && <p role="alert">无法确认{!drafts ? '本地草稿与加密录音' : ''}{!drafts && (!page || page.elsewhere === null) ? '和' : ''}{!page ? '页面编辑与录音状态' : page.elsewhere === null ? '其他标签页的状态' : ''}。请关闭占用存储的旧标签页后重试。继续可能丢失未保存的内容。</p>}
    {unsaved && <p role="alert">合并稿尚未写入本地，退出可能丢失。请重新检查以重试保存。</p>}
    {drafts && local && <p>本次登录有 {drafts.current} 条未同步草稿。{unlocked ? '已解锁。' : '草稿已锁定。'}</p>}
    {!!drafts?.historical && <p>上次登录还留下 {drafts.historical} 条草稿。{enabled && recoverDrafts && '要同步、导出或放弃这些内容，请取消操作，在“上次登录留下的内容”中单独验证。'}</p>}
    {!!drafts?.recordings && <p>本浏览器还有 {drafts.recordings} 个加密录音片段未确认上传。{enabled && historicalRecovery && '请取消操作，在“待上传录音”里补传、导出或放弃。'}
      {deleting ? '注销后将永久无法解密。' : historicalRecovery && '退出会锁定录音。请在停止采集或租约失效后 7 天内登录此浏览器处理。'}</p>}
    {cannotRecover && recoverDrafts ? <p role="alert">仅草稿支持在原浏览器中尝试恢复。本版本无法恢复录音。</p> :
      cannotRecover && <p role="alert">本次登录结束后，即使加密内容仍在本机，本版本也无法恢复未同步的内容。
      {local && enabled && '请先同步或导出本次草稿，或取消操作。'}</p>}
    {page?.elsewhere && <p role="alert">另一个标签页还有未保存的编辑或录音任务，请先回到该页处理。</p>}
    {!!page?.edits && <p role="alert">本页有 {page.edits} 份未保存的编辑。请取消操作，回到课堂笔记、个人稿或提问框保存或复制内容。这些编辑只在本页内存中，不会随加密草稿同步、导出或恢复。</p>}
    {audio?.unsafe && (ALPHA_BETA ? <p role="alert">录音只暂存在当前页面，请先回到原课堂停止录音并下载。退出后无法恢复。</p> :
      <p role="alert">{audio.active ? '采集尚未结束，请取消操作并先结束采集。' : '录音上传、停止确认或转写尚未完成。'}
      本页有 {audio.pending} 个录音片段未确认上传。片段只在本页内存中，离开后无法恢复。请联网等待自动续传，再重新检查。</p>)}
    {clear(check) && <p>本次检查没有发现待处理内容。</p>}
    {message && <p role="status">{message}</p>}
    {!confirm && <>
      {!enabled && historicalRecovery && (!drafts || local || !!drafts.historical || !!drafts.recordings) && <p>本版本未开放离线恢复。如需保留内容，请先取消操作，在支持恢复的版本中处理。</p>}
      {local && enabled && !runtime && <p>要解锁、同步或导出，请取消操作并前往工作区的“账号与安全”。</p>}
      {local && enabled && runtime && <>
        {!unlocked && <div className={styles.form}>
          <Input label="解锁草稿用的当前密码" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} />
          {session.user.mfa_enabled && <Input label="解锁草稿用的验证码" autoComplete="one-time-code" value={code} onChange={e => setCode(e.target.value)} />}
        </div>}
        {!online && <p>当前离线，无法同步或重新解锁。</p>}
        <div className={styles.actions}>
          <Button disabled={busy || !online || (!unlocked && !password)} onClick={() => handle('sync')}>同步本次草稿</Button>
          <Button variant="secondary" disabled={busy || (!unlocked && (!password || !online))} onClick={() => handle('export')}>导出本次草稿</Button>
        </div>
        {exported && <>
          <p>请打开下载的文件核对内容。导出不会提交到服务器，也不会自动删除原稿。</p>
          {!drafts?.historical && (historicalRecovery || !drafts?.recordings) && !unknown && !memoryOnly && !blocked && <>
            <label className={styles.check}><input type="checkbox" checked={saved} onChange={e => setSaved(e.target.checked)} />我已打开导出的文件，确认内容完整</label>
            <Button variant="secondary" disabled={busy || !saved} onClick={() => finish(true)}>清除已导出的草稿并继续</Button>
          </>}
        </>}
      </>}
      {historicalRecovery && !blocked && !unknown && !deleting && (local || !!drafts?.historical) && <p>保留后加密草稿在本浏览器中锁定。恢复功能开启时，可重新登录并验证身份取回。密钥从原设备最后一个会话结束起最多保留 180 天。</p>}
      {retain && !historicalRecovery && !blocked && !unknown && (local || !!drafts?.historical) && <p>草稿只保存在此浏览器。重新登录后，请在“账号与安全”中联网验证，取回未过期的草稿。密钥从原设备最后一次会话结束起最多保留 180 天。清除浏览器数据会丢失草稿。学习缓存和录音不能恢复。</p>}
      <div className={styles.actions}>
        {clear(check) && <Button disabled={busy} onClick={() => finish()}>继续{labels[action]}</Button>}
        {!blocked && !unknown && !clear(check) && <>
          {retain && !memoryOnly && <Button variant="secondary" disabled={busy} onClick={() => finish()}>{historicalRecovery ? '保留在锁定恢复区并继续' : '在此浏览器保留加密草稿并继续'}</Button>}
          {retain && memoryOnly && local && <Button variant="secondary" disabled={busy} onClick={() => setConfirm('page')}>只放弃本页内容，保留加密草稿</Button>}
          {cannotRecover && <Button variant="danger" disabled={busy} onClick={() => setConfirm('loss')}>仍要继续</Button>}
          {(local || deleting || (memoryOnly && !cannotRecover)) && <Button variant="danger" disabled={busy} onClick={() => setConfirm('discard')}>{cannotRecover ? '清除本次草稿' : '放弃本地内容'}</Button>}
        </>}
        {!blocked && unknown && <Button variant="danger" disabled={busy} onClick={() => setConfirm('unknown')}>仍要继续</Button>}
        <Button variant="secondary" disabled={busy} onClick={refresh}>重新检查</Button>
      </div>
    </>}
    {confirm && <>
      <p role="alert">{confirm === 'unknown' && deleting ? '仍未查明是否有待处理内容。注销将销毁全部恢复密钥，未同步的加密草稿和录音将永久无法恢复。' :
        confirm === 'unknown' ? '仍未查明是否有待处理内容。继续不会主动清除草稿。' :
        confirm === 'loss' && recoverDrafts ? '继续不会清除本地加密内容，但重新登录后仍无法取回录音。' :
        confirm === 'loss' ? '继续不会清除本地加密内容，但重新登录后仍无法在本版本中取回这些内容。' :
        confirm === 'page' ? '加密草稿将保留在本浏览器中。' :
        deleting && !!drafts?.recordings ? '注销将销毁全部恢复密钥，本账号的未同步草稿和录音将永久无法恢复。' :
        deleting && (local || !!drafts?.historical) ? '注销后会清除本账号在此浏览器中本次和过去登录的未同步草稿，无法找回。' :
        local && '继续后会清除本次登录的未同步草稿，无法找回。'}
        {!!page?.edits && '本页未保存的编辑将丢失。'}{!!audio?.pending && '仅在内存中的未上传录音将丢失。'}
        {!!drafts?.recordings && !deleting && '加密录音仍会保留在本浏览器。'}确定要{labels[action]}吗？</p>
      <Button variant="danger" disabled={busy} onClick={() => finish(confirm === 'discard')}>{cannotRecover && confirm !== 'discard' ? '我已了解无法恢复，继续操作' : confirm === 'unknown' ? '确认风险并继续' : '确认放弃并继续'}</Button>
    </>}
    <div className={styles.actions}><Button variant="ghost" disabled={busy} onClick={cancel}>取消操作</Button></div>
  </Dialog>;
}
