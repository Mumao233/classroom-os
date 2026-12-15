import { useEffect, useState } from 'react';
import { ALPHA_BETA } from '../../app/access';
import { ApiClientError } from '../../api/client';
import type { components } from '../../generated/openapi';
import { additionalUnits, bucketLabel, formatUnits, isDurationBucket, reasonError, roleLabel, statusLabel } from '../../domain/admin';
import { formatDate, formatDateTime } from '../../domain/dashboard';
import { isAdminDenial, useAdminAccessLost, useAdminUserQuota, useAdminUsers, useAdminWrite } from '../../features/admin';
import { ReadOnlyWhile, readableCache, useMe } from '../../features/data';
import { Badge, Empty } from '../common';
import { AdminActionDialog, AdminData, AdminPage, ReasonField } from './AdminShell';
import styles from '../pages.module.css';

type S = components['schemas'];
const statusTone: Record<S['User']['status'], string> = { active: 'success', pending: 'info', disabled: 'warning', deleting: 'danger' };
const usageLabel = ALPHA_BETA ? '用量' : '额度';
const measured = (kind: S['QuotaBucket']['kind'], value: number) =>
  ALPHA_BETA && isDurationBucket(kind) ? `${value / 1000} 秒` : formatUnits(kind, value);

/** AUTH-07 users page: account metadata, status changes and per-user quota — no study content. */
export function AdminUsers() {
  return <AdminPage title="用户" detail={ALPHA_BETA ? '管理学生账号状态，查看各账号的用量。' : '查看账号状态、停用或恢复账号，并按需追加个人额度。'}><UsersBody /></AdminPage>;
}

function UsersBody() {
  const users = useAdminUsers();
  const identity = useMe();
  const me = readableCache(identity);
  const mayManage = (user: S['User']) => me && user.id !== me.id && (!ALPHA_BETA || user.role === 'student');
  const [statusTarget, setStatusTarget] = useState<S['User'] | null>(null);
  const [quotaUser, setQuotaUser] = useState<S['User'] | null>(null);
  // A refused projection closes everything opened from it (selected records included).
  const lost = useAdminAccessLost();
  useEffect(() => { if (lost) { setStatusTarget(null); setQuotaUser(null); } }, [lost]);
  const members = readableCache(users)?.items;
  const quotaTarget = members?.find(user => user.id === quotaUser?.id && user.status === 'active');
  const latest = members?.find(user => user.id === statusTarget?.id);
  // A list kept after a failed refresh is read-only: no write is based on a projection marked stale.
  return <ReadOnlyWhile stale={users.isError || identity.isError}>
    <section className={styles.panel} aria-labelledby="admin-users-title"><h2 id="admin-users-title">账号</h2>
      <AdminData query={users} label="正在读取用户列表…">{page => page.items.length === 0 ? <Empty title="还没有用户" description="注册完成的账号会出现在这里。" /> :
        <div className={styles.tableWrap}><table className={styles.table} data-testid="admin-users">
          <thead><tr><th>账号</th><th>角色</th><th>状态</th><th>双重验证</th><th>注册时间</th><th>操作</th></tr></thead>
          <tbody>{page.items.map(user => <tr key={user.id} data-testid={`admin-user-${user.id}`}>
            <td><strong>{user.email}</strong>{user.nickname && <div className={styles.muted}>{user.nickname}</div>}</td>
            <td>{roleLabel[user.role]}</td>
            <td><Badge tone={statusTone[user.status]}>{statusLabel[user.status]}</Badge></td>
            <td>{user.mfa_enabled ? '已启用' : '未启用'}</td>
            <td>{formatDate(user.created_at)}</td>
            <td><div className={styles.row}>
              {user.status === 'active' && <button type="button" className={styles.buttonGhost} onClick={() => setQuotaUser(user)} aria-label={`查看 ${user.email} 的${usageLabel}`}>{usageLabel}</button>}
              {mayManage(user) && (user.status === 'active' || user.status === 'disabled') &&
                <button type="button" className={user.status === 'active' ? styles.buttonDanger : styles.buttonSecondary} onClick={() => setStatusTarget(user)}>{user.status === 'active' ? '停用' : '恢复'}</button>}
            </div></td>
          </tr>)}</tbody>
        </table></div>}
      </AdminData>
    </section>
    {quotaTarget && <QuotaPanel key={quotaTarget.id} user={quotaTarget} mayAdjust={!ALPHA_BETA} onClose={() => setQuotaUser(null)} />}
    {statusTarget && latest && mayManage(latest) && <StatusDialog key={statusTarget.id} user={statusTarget} latest={latest} reload={() => void users.refetch()} onClose={() => setStatusTarget(null)} />}
  </ReadOnlyWhile>;
}

/**
 * The status change chosen when the dialog opened (stop or restore) stays fixed. After a CAS conflict the
 * reason is kept and the request is rebased onto the re-read revision, once the operator has compared it.
 */
function StatusDialog({ user, latest, reload, onClose }: { user: S['User']; latest: S['User'] | undefined; reload: () => void; onClose: () => void }) {
  const [from] = useState(user.status);
  const next = from === 'active' ? 'disabled' : 'active';
  const [base, setBase] = useState(user);
  const [reason, setReason] = useState('');
  const write = useAdminWrite<S['AdminUserPatch'], S['User']>({
    operationId: 'adminUpdateUser', targetId: () => user.id,
    send: (api, body, key, token) => api.adminUpdateUser(user.id, body, key, token),
    apply: (client, accountKey, updated) => {
      client.setQueryData<S['UserPage']>(['account', accountKey, 'admin', 'users'], page => page && ({ ...page, items: page.items.map(item => item.id === updated.id && item.revision <= updated.revision ? updated : item) }));
      // A disabled account has no quota projection any more.
      if (updated.status !== 'active') client.removeQueries({ queryKey: ['account', accountKey, 'admin', 'user-quota', updated.id] });
    },
    onSuccess: onClose,
  });
  const error = reasonError(reason);
  // Rebased onto a revision where the change no longer applies (e.g. another administrator already did it).
  const applicable = base.status === from;
  // Rebase only onto a read that reached the revision the conflict named (when the server named one).
  const conflictRevision = write.error instanceof ApiClientError ? write.error.currentRevision : null;
  const rebaseReady = latest !== undefined && latest.revision > base.revision && (conflictRevision === null || latest.revision >= conflictRevision);
  return <AdminActionDialog open onClose={onClose} write={write} danger={next === 'disabled'}
    title={next === 'disabled' ? `停用账号 ${user.email}` : `恢复账号 ${user.email}`}
    description={next === 'disabled' ? '停用后该账号的全部会话立即失效，不能再登录；数据保留，可以再恢复。' : '恢复后该账号可以重新登录，原有数据不变。'}
    prepare={<>
      {!applicable && <p className={styles.error} data-testid="user-status-not-applicable">该账号当前为“{statusLabel[base.status]}”，这项操作已不适用。</p>}
      <ReasonField id="user-status-reason" value={reason} onChange={setReason} error={error} />
    </>}
    conflict={{
      ready: rebaseReady,
      detail: latest && rebaseReady ? <p className={styles.muted} data-testid="user-status-latest">最新状态：{statusLabel[latest.status]}（版本 {latest.revision}）。理由已保留，核对后可以按最新状态重新提交。</p> : null,
      rebase: () => { if (latest) setBase(latest); },
      reload,
    }}
    prepareValid={error === null && applicable} build={() => ({ base_revision: base.revision, status: next, reason })} />;
}

function QuotaPanel({ user, mayAdjust, onClose }: { user: S['User']; mayAdjust: boolean; onClose: () => void }) {
  const quota = useAdminUserQuota(user.id);
  const [bucket, setBucket] = useState<S['QuotaBucket'] | null>(null);
  // A refused quota read (e.g. NOT_FOUND once the account is no longer active) closes the adjustment it
  // was opened from: no limit read before the refusal stays on screen. A transport failure keeps the draft.
  const refused = quota.isError && isAdminDenial(quota.error);
  useEffect(() => { if (refused) setBucket(null); }, [refused]);
  // The dialog shows the latest readable bucket, not the copy taken when it was opened.
  const live = bucket ? readableCache(quota)?.buckets.find(item => item.kind === bucket.kind && item.period_start === bucket.period_start) : undefined;
  return <ReadOnlyWhile stale={quota.isError}><section className={styles.panel} aria-labelledby="admin-quota-title" data-testid="admin-quota">
    <div className={styles.sectionHead}><h2 id="admin-quota-title">{user.email} 的{usageLabel}</h2><button type="button" className={styles.buttonGhost} onClick={onClose}>收起</button></div>
    <AdminData query={quota} label={`正在读取${usageLabel}…`}>{view => <>
      <p className={`${styles.small} ${styles.muted}`}>{ALPHA_BETA
        ? '个人不设使用额度，云服务仍受站点费用保护。这里只显示用量统计，不含学习内容。'
        : <>转写服务（实时或重新转写）{view.asr_enabled ? '至少一项可用' : '全部暂停'}，AI 服务（问答或总结）{view.ai_enabled ? '至少一项可用' : '全部暂停'}；各项是否开放见运行状态页的平台开关。额度只记录用量数字，不包含任何学习内容。</>}</p>
      <div className={styles.tableWrap}><table className={styles.table}>
        <thead><tr><th>{usageLabel}</th><th>周期</th>{!ALPHA_BETA && <th>上限</th>}<th>已结算</th><th>处理中</th><th>结果未知</th>{!ALPHA_BETA && <th>剩余</th>}{mayAdjust && <th>操作</th>}</tr></thead>
        <tbody>{view.buckets.map(item => <tr key={`${item.kind}:${item.period_start}`} data-testid={`admin-bucket-${item.kind}`}>
          <td>{bucketLabel[item.kind]}</td><td>{formatDateTime(item.period_start)} 起</td>
          {!ALPHA_BETA && <td>{formatUnits(item.kind, item.limit)}</td>}
          <td>{measured(item.kind, item.settled)}</td>
          <td>{measured(item.kind, item.reserved + item.submitted)}</td><td>{measured(item.kind, item.unknown)}</td>
          {!ALPHA_BETA && <td><strong>{formatUnits(item.kind, item.remaining)}</strong></td>}
          {mayAdjust && <td><button type="button" className={styles.buttonGhost} onClick={() => setBucket(item)} aria-label={`追加${bucketLabel[item.kind]}`}>追加</button></td>}
        </tr>)}</tbody>
      </table></div>
    </>}</AdminData>
    {mayAdjust && bucket && live && !refused && <AdjustDialog key={`${bucket.kind}:${bucket.period_start}`} user={user} bucket={live} onClose={() => setBucket(null)} />}
  </section></ReadOnlyWhile>;
}

function AdjustDialog({ user, bucket, onClose }: { user: S['User']; bucket: S['QuotaBucket']; onClose: () => void }) {
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const write = useAdminWrite<S['QuotaAdjustment'], S['QuotaView']>({
    operationId: 'adminAdjustQuota', targetId: body => body.user_id,
    send: (api, body, key, token) => api.adminAdjustQuota(body, key, token),
    apply: (client, accountKey, quota, body) => client.setQueryData(['account', accountKey, 'admin', 'user-quota', body.user_id], quota),
    onSuccess: onClose,
  });
  const units = additionalUnits(bucket.kind, amount);
  const overflow = units !== null && !Number.isSafeInteger(bucket.limit + units);
  const error = reasonError(reason);
  return <AdminActionDialog open onClose={onClose} write={write}
    title={`追加${bucketLabel[bucket.kind]}`} description={`为 ${user.email} 在 ${formatDateTime(bucket.period_start)} 起的周期追加额度。追加只增加上限，不会退还或改写已有用量。`}
    prepare={<>
      <div className={styles.field}><label htmlFor="quota-amount">追加数量（{isDurationBucket(bucket.kind) ? '分钟' : '次'}）</label>
        <input id="quota-amount" inputMode="numeric" value={amount} onChange={event => setAmount(event.target.value)} aria-invalid={amount !== '' && units === null ? true : undefined} />
        <span className={amount !== '' && units === null ? styles.error : styles.hint}>{amount !== '' && units === null ? '请输入正整数。' : `当前上限 ${formatUnits(bucket.kind, bucket.limit)}，剩余 ${formatUnits(bucket.kind, bucket.remaining)}。`}</span></div>
      {overflow && <p className={styles.error} role="alert">追加后超过可用上限，请减少数量。</p>}
      <ReasonField id="quota-reason" value={reason} onChange={setReason} error={error} />
    </>}
    prepareValid={units !== null && !overflow && error === null}
    build={() => ({ user_id: user.id, bucket_kind: bucket.kind, period_start: bucket.period_start, additional_units: units ?? 0, reason })} />;
}
