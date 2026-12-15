import { useEffect, useState } from 'react';
import { ALPHA_BETA } from '../../app/access';
import type { QueryClient } from '@tanstack/react-query';
import { ApiClientError } from '../../api/client';
import type { components } from '../../generated/openapi';
import { invitationEmailValid, invitationKindLabel, invitationRef, invitationRefs, invitationStateLabel, reasonError } from '../../domain/admin';
import { formatDateTime } from '../../domain/dashboard';
import { isAdminDenial, useAdminAccessLost, useAdminInvitations, useAdminWrite } from '../../features/admin';
import { ReadOnlyWhile, readableCache, useAppData } from '../../features/data';
import { Badge, Empty } from '../common';
import { AdminActionDialog, AdminData, AdminPage, ReasonField } from './AdminShell';
import styles from '../pages.module.css';

type S = components['schemas'];
const stateTone: Record<S['Invitation']['state'], string> = { issued: 'info', consumed: 'success', revoked: 'neutral', expired: 'warning' };
type Issued = { token: string; invitation: S['Invitation']; reissued: boolean };

/** AUTH-07 invitations page. A one-time token lives only in this page's memory until it is dismissed. */
export function AdminInvites() {
  return <AdminPage title="邀请" detail={ALPHA_BETA ? '仅供查看历史邀请记录。开放注册时，学生可以在登录页通过邮箱验证注册。' : '创建、撤销或重新签发注册邀请。邀请只能注册学生账号。'}><InvitesBody /></AdminPage>;
}

function InvitesBody() {
  const invitations = useAdminInvitations();
  const { online } = useAppData();
  const [creating, setCreating] = useState(false);
  const [action, setAction] = useState<{ kind: 'revoke' | 'reissue'; invitation: S['Invitation'] } | null>(null);
  const [issued, setIssued] = useState<Issued | null>(null);
  // A denial (or an ended session) withdraws the secret for good; a later transport failure cannot show it again.
  const denied = invitations.isError && isAdminDenial(invitations.error);
  const lost = useAdminAccessLost();
  useEffect(() => { if (denied || lost) { setIssued(null); setAction(null); setCreating(false); } }, [denied, lost]);
  // A successful list that no longer shows the token's invitation as the issued revision withdraws the token
  // for good: a later failed read cannot bring it back.
  const fresh = invitations.isSuccess ? invitations.data : undefined;
  useEffect(() => {
    if (!fresh) return;
    setIssued(current => {
      if (!current) return current;
      const row = fresh.items.find(item => item.id === current.invitation.id);
      return row && row.state === 'issued' && row.revision === current.invitation.revision ? current : null;
    });
  }, [fresh]);
  // The receipt's metadata is merged by the write itself (mergeInvitation); only the token is handed here.
  const issue = (created: Created, reissued: boolean) => setIssued({ ...created, reissued });
  // A revoke or reissue of the token's invitation withdraws the token as soon as it is sent, whatever its outcome.
  const withdraw = (id: string) => setIssued(current => current?.invitation.id === id ? null : current);
  // A token is offered only while its invitation is still the issued revision the token belongs to.
  const listed = readableCache(invitations)?.items.find(item => item.id === issued?.invitation.id);
  // Never while admin access is lost: a token is shown only to an administrator whose access still stands.
  const tokenCurrent = issued !== null && !denied && !lost && (listed === undefined || (listed.state === 'issued' && listed.revision === issued.invitation.revision));
  const rows = readableCache(invitations)?.items ?? [];
  const refs = invitationRefs(rows.map(item => item.id));
  // A create whose reply was lost names its invitation (full ID): offer the reissue on exactly that row.
  const findInvitation = (id: string) => rows.find(item => item.id === id);
  const reissue = (row: S['Invitation']) => { setCreating(false); setAction({ kind: 'reissue', invitation: row }); };
  return <ReadOnlyWhile stale={invitations.isError}>
    {issued && tokenCurrent && <TokenPanel key={`${issued.invitation.id}:${issued.invitation.revision}`} issued={issued} label={refs.get(issued.invitation.id) ?? invitationRef(issued.invitation.id)} onDismiss={() => setIssued(null)} />}
    <section className={styles.panel} aria-labelledby="admin-invites-title">
      <div className={styles.sectionHead}><h2 id="admin-invites-title">邀请</h2>{!ALPHA_BETA && <button type="button" className={styles.button} disabled={!online} onClick={() => setCreating(true)}>创建邀请</button>}</div>
      <AdminData query={invitations} label="正在读取邀请…">{page => page.items.length === 0 ? <Empty title="还没有邀请" description={ALPHA_BETA ? '邮箱验证注册无需邀请码。' : '创建邀请后，把一次性令牌通过可信渠道交给受邀人。'} /> :
        <div className={styles.tableWrap}><table className={styles.table} data-testid="admin-invitations">
          <thead><tr><th>编号</th><th>类型</th><th>邮箱</th><th>状态</th><th>创建时间</th><th>有效至</th>{!ALPHA_BETA && <th>操作</th>}</tr></thead>
          <tbody>{page.items.map(item => <tr key={item.id} data-testid={`admin-invitation-${item.id}`}>
            <td>{refs.get(item.id)}</td><td>{invitationKindLabel[item.kind]}</td><td>{item.email_hint ?? '—'}</td>
            <td><Badge tone={stateTone[item.state]}>{invitationStateLabel[item.state]}</Badge></td>
            <td>{formatDateTime(item.created_at)}</td><td>{formatDateTime(item.expires_at)}</td>
            {!ALPHA_BETA && <td><div className={styles.row}>
              {(item.state === 'issued' || item.state === 'expired') && <button type="button" className={styles.buttonSecondary} disabled={!online} onClick={() => setAction({ kind: 'reissue', invitation: item })}>重新签发</button>}
              {item.state === 'issued' && <button type="button" className={styles.buttonDanger} disabled={!online} onClick={() => setAction({ kind: 'revoke', invitation: item })}>撤销</button>}
            </div></td>}
          </tr>)}</tbody>
        </table></div>}
      </AdminData>
    </section>
    {creating && <CreateDialog onClose={() => setCreating(false)} findInvitation={findInvitation} onReissue={reissue} onIssued={created => { setCreating(false); issue(created, false); }} />}
    {action?.kind === 'revoke' && <RevokeDialog key={action.invitation.id} invitation={action.invitation} onClose={() => setAction(null)} onDispatch={withdraw} onRevoked={id => { setAction(null); withdraw(id); }} />}
    {action?.kind === 'reissue' && <ReissueDialog key={action.invitation.id} invitation={action.invitation} onClose={() => setAction(null)} onDispatch={withdraw} onIssued={created => { setAction(null); issue(created, true); }} />}
  </ReadOnlyWhile>;
}

type Created = { token: string; invitation: S['Invitation'] };
/**
 * A confirmed create or reissue supersedes an older cached row (metadata only; the token never enters the
 * cache). It runs as the write's `apply`, so the receipt is kept even when its token is not shown.
 */
const mergeInvitation = (client: QueryClient, accountKey: string, invitation: S['Invitation']) =>
  client.setQueryData<S['InvitationPage']>(['account', accountKey, 'admin', 'invitations'], page => page && ({ ...page, items: page.items.some(item => item.id === invitation.id) ? page.items.map(item => item.id === invitation.id && item.revision <= invitation.revision ? invitation : item) : [invitation, ...page.items] }));
const created = (reply: S['InvitationCreated']): Created => ({ token: reply.one_time_token, invitation: reply.invitation });

function CreateDialog({ onClose, onIssued, findInvitation, onReissue }: { onClose: () => void; onIssued: (created: Created) => void; findInvitation: (id: string) => S['Invitation'] | undefined; onReissue: (row: S['Invitation']) => void }) {
  const [kind, setKind] = useState<S['InvitationCreate']['kind']>('email_bound');
  const [email, setEmail] = useState('');
  const [reason, setReason] = useState('');
  const write = useAdminWrite<S['InvitationCreate'], S['InvitationCreated']>({
    operationId: 'adminCreateInvitation', targetId: () => null,
    send: (api, body, key, token) => api.adminCreateInvitation(body, key, token),
    apply: (client, accountKey, reply) => mergeInvitation(client, accountKey, reply.invitation),
    onSuccess: reply => onIssued(created(reply)),
  });
  const emailValid = invitationEmailValid(email.trim());
  const conflictId = write.error instanceof ApiClientError && write.error.code === 'SECRET_ALREADY_ISSUED' ? write.error.conflictId : null;
  const conflictRow = conflictId ? findInvitation(conflictId) : undefined;
  const reissuable = conflictRow !== undefined && (conflictRow.state === 'issued' || conflictRow.state === 'expired');
  return <AdminActionDialog open onClose={onClose} write={write} title="创建邀请" description="邮箱邀请只能由该邮箱注册；单次邀请任何人都可使用一次。邀请默认 7 天内有效。"
    prepare={<>
      <fieldset className={styles.stack} style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className={styles.fieldLegend}>邀请类型</legend>
        <label className={styles.choice}><input type="radio" name="invite-kind" checked={kind === 'email_bound'} onChange={() => setKind('email_bound')} /> <span>邮箱邀请</span></label>
        <label className={styles.choice}><input type="radio" name="invite-kind" checked={kind === 'single_use'} onChange={() => setKind('single_use')} /> <span>单次邀请</span></label>
      </fieldset>
      {kind === 'email_bound' && <div className={styles.field}><label htmlFor="invite-email">受邀邮箱</label>
        <input id="invite-email" type="email" autoComplete="off" value={email} onChange={event => setEmail(event.target.value)} aria-invalid={email !== '' && !emailValid ? true : undefined} />
        {email !== '' && !emailValid && <span className={styles.error}>请输入有效的邮箱地址（@ 前最多 64 个字符）。</span>}</div>}
      <ReasonField id="invite-reason" value={reason} onChange={setReason} error={reasonError(reason)} />
    </>}
    failedAction={conflictId && <button type="button" className={styles.button} data-testid="invite-conflict-reissue" disabled={!reissuable} onClick={() => conflictRow && onReissue(conflictRow)}>
      {reissuable ? '重新签发这个邀请' : conflictRow ? `该邀请${invitationStateLabel[conflictRow.state]}，不能重新签发` : '列表中还没有这个邀请'}</button>}
    prepareValid={(kind === 'single_use' || emailValid) && reasonError(reason) === null}
    build={() => kind === 'email_bound' ? { kind, email: email.trim(), reason } : { kind, reason }} />;
}

function RevokeDialog({ invitation, onClose, onRevoked, onDispatch }: { invitation: S['Invitation']; onClose: () => void; onRevoked: (id: string) => void; onDispatch: (id: string) => void }) {
  const [reason, setReason] = useState('');
  const write = useAdminWrite<S['InvitationAction'], S['Invitation']>({
    operationId: 'adminRevokeInvitation', targetId: () => invitation.id,
    send: (api, body, key, token) => api.adminRevokeInvitation(invitation.id, body, key, token),
    onDispatch: () => onDispatch(invitation.id),
    apply: (client, accountKey, revoked) => client.setQueryData<S['InvitationPage']>(['account', accountKey, 'admin', 'invitations'], page => page && ({ ...page, items: page.items.map(item => item.id === revoked.id && item.revision <= revoked.revision ? revoked : item) })),
    onSuccess: () => onRevoked(invitation.id),
  });
  return <AdminActionDialog open onClose={onClose} write={write} danger title="撤销邀请"
    description={`撤销后这个${invitationKindLabel[invitation.kind]}${invitation.email_hint ? `（${invitation.email_hint}）` : ''}立即失效，已注册的账号不受影响。`}
    prepare={<ReasonField id="revoke-reason" value={reason} onChange={setReason} error={reasonError(reason)} />}
    prepareValid={reasonError(reason) === null} build={() => ({ reason })} confirmLabel="下一步：验证身份后撤销" />;
}

function ReissueDialog({ invitation, onClose, onIssued, onDispatch }: { invitation: S['Invitation']; onClose: () => void; onIssued: (created: Created) => void; onDispatch: (id: string) => void }) {
  const [reason, setReason] = useState('');
  const write = useAdminWrite<S['InvitationAction'], S['InvitationCreated']>({
    operationId: 'adminReissueInvitation', targetId: () => invitation.id,
    send: (api, body, key, token) => api.adminReissueInvitation(invitation.id, body, key, token),
    onDispatch: () => onDispatch(invitation.id),
    apply: (client, accountKey, reply) => mergeInvitation(client, accountKey, reply.invitation),
    onSuccess: reply => onIssued(created(reply)),
  });
  return <AdminActionDialog open onClose={onClose} write={write} title="重新签发邀请"
    description={`将为这个${invitationKindLabel[invitation.kind]}${invitation.email_hint ? `（${invitation.email_hint}）` : ''}生成新的一次性令牌，旧令牌立即失效，有效期重新计算。`}
    prepare={<ReasonField id="reissue-reason" value={reason} onChange={setReason} error={reasonError(reason)} />}
    prepareValid={reasonError(reason) === null} build={() => ({ reason })} />;
}

/** Shown once: the token is not cached, not persisted and cannot be shown again after dismissal. */
function TokenPanel({ issued, label, onDismiss }: { issued: Issued; label: string; onDismiss: () => void }) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const copy = () => { navigator.clipboard.writeText(issued.token).then(() => setCopied('yes'), () => setCopied('failed')); };
  return <section className={`${styles.banner} ${styles.bannerWarning}`} role="status" aria-labelledby="invite-token-title" data-testid="invite-token">
    <div className={styles.stack}>
      <strong id="invite-token-title">{issued.reissued ? '新的一次性令牌' : '邀请已创建'}（{label}）：只显示这一次</strong>
      <span>{invitationKindLabel[issued.invitation.kind]}{issued.invitation.email_hint ? `（${issued.invitation.email_hint}）` : ''}，有效至 {formatDateTime(issued.invitation.expires_at)}。请通过可信渠道交给受邀人；关闭后无法再次查看，只能重新签发。</span>
      <div className={styles.field}><label htmlFor="invite-token-value">一次性令牌</label><input id="invite-token-value" readOnly value={issued.token} onFocus={event => event.target.select()} /></div>
      <div className={styles.row}>
        <button type="button" className={styles.buttonSecondary} onClick={copy}>复制令牌</button>
        <button type="button" className={styles.button} onClick={onDismiss}>我已保存，关闭</button>
        {copied === 'yes' && <span className={styles.success}>已复制</span>}
        {copied === 'failed' && <span className={styles.error}>复制失败，请手动选中复制。</span>}
      </div>
    </div>
  </section>;
}
