import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { ALPHA_BETA } from '../../app/access';
import { useRegistrationStatus } from '../../app/AlphaRegistration';
import { ApiClientError } from '../../api/client';
import type { components } from '../../generated/openapi';
import { healthLabel, healthWarnings, heartbeatAge, invitationRefs, operationLabel, reasonError, targetTypeLabel } from '../../domain/admin';
import { formatDateTime } from '../../domain/dashboard';
import { describeAdminError, useAdminAccessLost, useAdminAudit, useAdminHealth, useAdminSwitches, useAdminUsers, useAdminWrite } from '../../features/admin';
import { describeError, ReadOnlyWhile, readableCache, useAppData } from '../../features/data';
import { Badge, Empty, Loading, QueryError } from '../common';
import { AdminActionDialog, AdminData, AdminPage, ReasonField } from './AdminShell';
import styles from '../pages.module.css';

type S = components['schemas'];
const healthTone = { healthy: 'success', degraded: 'warning', unavailable: 'danger' } as const;

/** AUTH-07 runtime page: health readings, platform switches (CAS + reason + reauth) and the audit trail. */
export function AdminRuntime() {
  return <AdminPage title="运行状态" detail={ALPHA_BETA ? '查看服务健康、注册状态和管理操作记录。' : '查看服务健康、平台开关和管理操作记录。'}>
    <Health />{ALPHA_BETA ? <AlphaServices/> : <Switches />}<Audit />
  </AdminPage>;
}

// The legacy registration_enabled switch controls invitations, not public email verification.
function AlphaServices() {
  const status = useRegistrationStatus();
  return <section className={styles.panel} aria-labelledby="admin-switches-title">
    <h2 id="admin-switches-title">注册与云服务</h2>
    {status === 'loading' ? <Loading label="正在读取注册状态…"/> : <div className={styles.stack} data-testid="admin-switches">
      {status === 'unavailable' ? <p role="alert">暂时无法确认邮箱注册状态。</p>
        : status === 'verify' ? <p>已达到发信上限。已有有效验证码的用户仍可完成注册。</p>
        : <label className={styles.choice}><input type="checkbox" checked={status === 'open'} disabled/>
          <span><strong>开放邮箱注册</strong><br/><span className={styles.hint}>开放时学生可通过邮箱验证码注册，关闭后已有账号仍可登录。</span></span>
        </label>}
      <p className={`${styles.small} ${styles.muted}`}>在 <Link to="/admin/site">站点设置</Link> 调整注册、发信和云服务保护，在 <Link to="/admin/api">API 设置</Link> 配置服务商。个人不设使用额度，云服务仍受站点费用保护。</p>
    </div>}
  </section>;
}

function Health() {
  const health = useAdminHealth();
  return <section className={styles.panel} aria-labelledby="admin-health-title">
    <div className={styles.sectionHead}><h2 id="admin-health-title">服务健康</h2><button type="button" className={styles.buttonGhost} onClick={() => void health.refetch()} disabled={health.isFetching}>{health.isFetching ? '正在检查…' : '重新检查'}</button></div>
    <AdminData query={health} label="正在读取运行状态…">{reading => {
      const warnings = healthWarnings(reading);
      const age = heartbeatAge(reading);
      return <div className={styles.stack} data-testid="admin-health">
        {warnings.length > 0 ? <div className={`${styles.banner} ${styles.bannerWarning}`} role="status" data-testid="admin-health-warnings"><div><strong>需要关注</strong><ul>{warnings.map(item => <li key={item}>{item}</li>)}</ul></div></div>
          : <p className={styles.success}>各项读数正常。</p>}
        <dl className={styles.dl}>
          <dt>数据库</dt><dd><Badge tone={healthTone[reading.database]}>{healthLabel[reading.database]}</Badge></dd>
          <dt>对象存储</dt><dd><Badge tone={healthTone[reading.objects]}>{healthLabel[reading.objects]}</Badge></dd>
          <dt>后台处理心跳</dt><dd>{age === null ? '没有记录' : `${age} 秒前`}</dd>
          <dt>最早排队任务</dt><dd>已等待 {reading.oldest_queued_seconds} 秒</dd>
          <dt>结果未知的任务</dt><dd>{reading.unknown_task_count} 个</dd>
          <dt>待删除 / 删除失败</dt><dd>{reading.pending_delete_count} 项 / {reading.failed_delete_count} 项</dd>
          <dt>进行中的实时转写</dt><dd>{reading.active_asr_streams} 路</dd>
          <dt>最近成功备份</dt><dd>{reading.last_backup_at ? formatDateTime(reading.last_backup_at) : '没有记录'}</dd>
          <dt>检查时间</dt><dd>{formatDateTime(reading.checked_at)}</dd>
        </dl>
      </div>;
    }}</AdminData>
  </section>;
}

/**
 * Editable configured switches (HTTP 0.4.0). Only members are edited, never the ASR/AI group fields, so a
 * PATCH never mixes a group with its member. `new_capture_enabled` is enforced at capture admission
 * (decision A, 2026-11-27); the active-user stage stays read-only (the service refuses changing it, 503).
 */
const switchKeys = ['billing_enabled', 'registration_enabled', 'new_capture_enabled', 'asr_streaming_enabled', 'asr_filetrans_enabled', 'ai_interaction_enabled', 'ai_summary_enabled'] as const;
type SwitchDraft = Pick<S['AdminSwitches'], typeof switchKeys[number]>;
/** Only the editable fields: the server revision is tracked apart from the draft and never edited. */
const draftOf = (value: S['AdminSwitches']): SwitchDraft => Object.fromEntries(switchKeys.map(key => [key, value[key]])) as SwitchDraft;
const switchFields: ReadonlyArray<{ key: typeof switchKeys[number]; label: string; hint: string }> = [
  { key: 'billing_enabled', label: '收费总闸', hint: '关闭后不再接收任何新的收费任务（转写、重新转写和 AI）；已提交的任务按原规则核对，已有内容仍可阅读。' },
  { key: 'registration_enabled', label: '开放邀请注册', hint: '关闭后已发出的邀请也不能注册新账号，已有账号不受影响。' },
  { key: 'new_capture_enabled', label: '新采集', hint: '关闭后不能开始新的课堂采集，也不能换到其他课堂或在中断过久后重新开始；正在进行的这节课可以继续、换设备接着采集或暂停后恢复。' },
  { key: 'asr_streaming_enabled', label: '实时转写', hint: '关闭后不再开始新的实时转写；已在进行的流按服务端规则结束，已有字幕保留。' },
  { key: 'asr_filetrans_enabled', label: '重新转写', hint: '关闭后不再接收新的重新转写任务。' },
  { key: 'ai_interaction_enabled', label: 'AI 问答与讲解', hint: '关闭后不再接收新的提问和讲解请求；已生成的内容仍可阅读。' },
  { key: 'ai_summary_enabled', label: 'AI 总结与卡片', hint: '关闭后不再生成新的总结和卡片；已有资料仍可阅读。' },
];

/** Summary of a group from the two member values on screen (draft included): all off, partly on, all on. */
const groupState = (a: boolean, b: boolean) => a && b ? '全部开启' : a || b ? '部分开启' : '全部关闭';

function Switches() {
  const switches = useAdminSwitches();
  const { online } = useAppData();
  const current = readableCache(switches);
  // Only explicitly edited fields, with the revision they were edited against. A refetch never turns an
  // untouched field into a requested change; a newer server revision makes the save a CAS conflict.
  const [draft, setDraft] = useState<{ base: S['AdminSwitches']; edits: Partial<SwitchDraft> } | null>(null);
  const [confirming, setConfirming] = useState<{ base: S['AdminSwitches']; edits: Partial<SwitchDraft> } | null>(null);
  const shown = current ? { ...current, ...draft?.edits } : null;
  const edit = (change: Partial<SwitchDraft>) => current && setDraft({ base: draft?.base ?? current, edits: { ...draft?.edits, ...change } });
  const changed = draft ? switchKeys.filter(key => key in draft.edits && draft.edits[key] !== draft.base[key]) : [];
  const rebased = draft !== null && current !== undefined && current.revision !== draft.base.revision;
  const lost = useAdminAccessLost();
  useEffect(() => { if (lost) { setConfirming(null); setDraft(null); } }, [lost]);
  // Moves the operator's actual changes onto the latest revision: only fields that differed from the base
  // they were made against (a toggle switched back is no change and must not overwrite another
  // administrator's value). A change that now equals the server value drops out of the change list.
  const intended = (from: { base: S['AdminSwitches']; edits: Partial<SwitchDraft> }): Partial<SwitchDraft> =>
    Object.fromEntries(switchKeys.filter(key => key in from.edits && from.edits[key] !== from.base[key]).map(key => [key, from.edits[key]]));
  const rebase = () => {
    if (!current || !draft) return;
    setDraft({ base: current, edits: intended(draft) });
    setConfirming(open => open && { base: current, edits: intended(open) });
  };
  return <ReadOnlyWhile stale={switches.isError}><section className={styles.panel} aria-labelledby="admin-switches-title">
    <h2 id="admin-switches-title">平台开关</h2>
    {!shown ? (switches.isError ? <QueryError error={switches.error} retry={() => void switches.refetch()} /> : <Loading label="正在读取平台开关…" />) : <div className={styles.stack} data-testid="admin-switches">
      {switches.isError && <div className={`${styles.banner} ${styles.bannerWarning}`} role="status"><div>刷新失败：{describeError(switches.error)} 以下为上次读取的开关。</div></div>}
      {switchFields.map(field => <label key={field.key} className={styles.choice}>
        <input type="checkbox" checked={shown[field.key]} disabled={ALPHA_BETA || !online || !current} onChange={event => edit({ [field.key]: event.target.checked })} />
        <span><strong>{field.label}</strong><br /><span className={styles.hint}>{field.hint}</span></span>
      </label>)}
      <dl className={styles.dl}>
          <dt>活跃用户阶段</dt><dd data-testid="active-user-stage">{shown.max_active_users} 人</dd>
          <dt>转写 / AI 汇总</dt><dd data-testid="switch-groups">转写{groupState(shown.asr_streaming_enabled, shown.asr_filetrans_enabled)} · AI {groupState(shown.ai_interaction_enabled, shown.ai_summary_enabled)}</dd>
      </dl>
      <p className={`${styles.small} ${styles.muted}`}>阶段切换（10 人 / 30 人）要等阶段切换规则确定后才开放。各服务还要同时满足收费总闸和额度预算才会接收新任务。</p>
      {rebased && <div className={`${styles.banner} ${styles.bannerWarning}`} role="status" data-testid="switches-rebased"><div className={styles.stack}>
        <span>开关已被其他管理员更新（最新版本 {current?.revision}）。你的修改是按旧版本做的，保存前请按最新状态核对。</span>
        <div className={styles.row}><button type="button" className={styles.buttonSecondary} disabled={!online} onClick={rebase}>按最新状态保留我的修改</button></div>
      </div></div>}
      <div className={styles.row}>
        {!ALPHA_BETA && <button type="button" className={styles.button} disabled={!online || !current || changed.length === 0} onClick={() => draft && setConfirming({ base: draft.base, edits: draft.edits })}>保存变更</button>}
        {draft && <button type="button" className={styles.buttonSecondary} onClick={() => setDraft(null)}>放弃修改</button>}
      </div>
    </div>}
    {/* One dialog for the whole edit: a rebase after a conflict keeps the reason typed in it. */}
    {confirming && <SwitchDialog base={confirming.base} edits={confirming.edits} latest={current} reload={() => void switches.refetch()} onRebase={rebase} onClose={() => setConfirming(null)} onSaved={() => { setConfirming(null); setDraft(null); }} />}
  </section></ReadOnlyWhile>;
}

function SwitchDialog({ base, edits, latest, reload, onRebase, onClose, onSaved }: { base: S['AdminSwitches']; edits: Partial<SwitchDraft>; latest: S['AdminSwitches'] | undefined; reload: () => void; onRebase: () => void; onClose: () => void; onSaved: () => void }) {
  const draft = { ...draftOf(base), ...edits };
  const [reason, setReason] = useState('');
  const write = useAdminWrite<S['AdminSwitchesPatch'], S['AdminSwitches']>({
    operationId: 'adminUpdateSwitches', targetId: () => null,
    send: (api, body, key, token) => api.adminUpdateSwitches(body, key, token),
    apply: (client, accountKey, saved) => client.setQueryData<S['AdminSwitches']>(['account', accountKey, 'admin', 'switches'], cached => !cached || cached.revision <= saved.revision ? saved : cached),
    onSuccess: onSaved,
  });
  const changes = switchKeys.filter(key => key in edits && draft[key] !== base[key]);
  const describe = (key: keyof SwitchDraft) => `${switchFields.find(field => field.key === key)!.label}：${base[key] ? '开' : '关'} → ${draft[key] ? '开' : '关'}`;
  const error = reasonError(reason);
  // Rebase only onto a read that reached the revision the conflict named (when the server named one).
  const conflictRevision = write.error instanceof ApiClientError ? write.error.currentRevision : null;
  const rebaseReady = latest !== undefined && latest.revision > base.revision && (conflictRevision === null || latest.revision >= conflictRevision);
  return <AdminActionDialog open onClose={onClose} write={write} danger={changes.some(key => draft[key] === false)}
    title="修改平台开关" description="开关对所有用户立即生效，并记入审计记录。"
    prepare={<><ul data-testid="switch-changes">{changes.map(key => <li key={key}>{describe(key)}</li>)}</ul><ReasonField id="switch-reason" value={reason} onChange={setReason} error={error} /></>}
    conflict={{
      ready: rebaseReady,
      detail: latest && rebaseReady ? <p className={styles.muted} data-testid="switches-latest">最新版本 {latest.revision}。理由和修改都已保留；重新核对后，变更列表按最新状态显示，确认后再提交。</p> : null,
      rebase: onRebase,
      reload,
    }}
    prepareValid={error === null && changes.length > 0}
    build={() => ({ base_revision: base.revision, reason, ...Object.fromEntries(changes.map(key => [key, draft[key]])) })} />;
}

function Audit() {
  const audit = useAdminAudit();
  const users = useAdminUsers();
  const emails = useMemo(() => new Map((readableCache(users)?.items ?? []).map(user => [user.id, user.email])), [users]);
  // "No longer listed" only after a complete, successful users read; otherwise the recorded ID is shown.
  const short = (id: string) => id.slice(0, 8);
  const who = (id: string | null) => id === null ? '—' : emails.get(id) ?? (users.status === 'success' ? `已不在列表中的账号（${short(id)}）` : `账号 ${short(id)}`);
  // Rows stay visible only while the latest failure (if any) was the transport; a denial hides them all.
  const items = readableCache(audit)?.pages.flatMap(page => page.items) ?? [];
  // Invitation references that would look alike on this page are shown in full.
  const refs = invitationRefs(items.flatMap(item => item.target_type === 'invitation' && item.target_id ? [item.target_id] : []));
  return <section className={styles.panel} aria-labelledby="admin-audit-title">
    <h2 id="admin-audit-title">管理操作记录</h2>
    <p className={`${styles.small} ${styles.muted}`}>记录操作人、对象和理由，不记录密码、验证码、邀请令牌或任何学习内容。</p>
    {audit.isPending ? <Loading label="正在读取操作记录…" /> : audit.isError && !items.length ? <QueryError error={audit.error} retry={() => void audit.refetch()} /> :
      items.length === 0 ? <Empty title="还没有管理操作" description={ALPHA_BETA ? '停用或恢复学生账号的操作会记录在这里。' : '停用账号、邀请、额度和开关的变更会记录在这里。'} /> : <>
        {(audit.isError || audit.isFetchNextPageError) && <p role="alert" className={styles.error}>{describeAdminError(audit.error, describeError)}</p>}
        <div className={styles.tableWrap}><table className={styles.table} data-testid="admin-audit">
          <thead><tr><th>时间</th><th>操作</th><th>对象</th><th>理由</th><th>操作人</th></tr></thead>
          <tbody>{items.map(item => <tr key={item.id}>
            <td>{formatDateTime(item.created_at)}</td>
            <td>{operationLabel[item.operation] ?? item.operation}</td>
            <td>{targetTypeLabel[item.target_type] ?? item.target_type}{item.target_type === 'user' && item.target_id ? `：${who(item.target_id)}` : item.target_type === 'invitation' && item.target_id ? ` ${refs.get(item.target_id)}` : ''}</td>
            <td className={styles.wrap}>{item.reason}</td>
            <td>{who(item.actor_id)}</td>
          </tr>)}</tbody>
        </table></div>
        {audit.hasNextPage && <button type="button" className={styles.buttonSecondary} disabled={audit.isFetchingNextPage} onClick={() => void audit.fetchNextPage()}>{audit.isFetchingNextPage ? '正在读取…' : '加载更早的记录'}</button>}
      </>}
  </section>;
}
