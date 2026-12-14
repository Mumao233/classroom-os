import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { ApiClientError, type ApiClient } from '../api/client';
import { ALPHA_BETA } from '../app/access';
import { canonicalJson } from '../domain/admin';
import type { components } from '../generated/openapi';
import { isDefinitiveRejection } from './classroom';
import { isAuthoritativeDenial, isUnauthenticated, type RevocationLedger } from './revocation';
import { useAppData } from './data';

type S = components['schemas'];

export type AdminOperationId = 'adminUpdateUser' | 'adminCreateInvitation' | 'adminRevokeInvitation' | 'adminReissueInvitation' | 'adminAdjustQuota' | 'adminUpdateSwitches';
export type AdminReauthBinding = { operationId: AdminOperationId; targetId: string | null; idempotencyKey: string; body: unknown };

/** Why a reauthentication proof could not be issued. */
export class AdminReauthError extends Error {
  constructor(readonly kind: 'unavailable' | 'failed' | 'forbidden' | 'mfa' | 'network' | 'disabled' | 'invalid' | 'recheck') { super(`admin reauth: ${kind}`); this.name = 'AdminReauthError'; }
}
/**
 * Issues a purpose-bound proof for one admin write (operation, target, Idempotency-Key, exact body).
 * Password and code are passed through once and never kept.
 */
export type AdminReauthPort = { issue(binding: AdminReauthBinding, password: string, code: string): Promise<{ token: string; expires_at: string }> };
/** Used where no signed-in administrator is known: every admin write stays disabled. */
export const unavailableAdminReauth: AdminReauthPort = { issue: () => Promise.reject(new AdminReauthError('unavailable')) };

/** Proof target per operation (HTTP 0.4.0; decision PR11B-CONTRACT-DECISION-20261124 §1). */
const ACCOUNT_TARGETED: ReadonlySet<AdminOperationId> = new Set(['adminAdjustQuota', 'adminUpdateSwitches', 'adminCreateInvitation']);
export function reauthOperation(binding: AdminReauthBinding, adminId: string): S['ReauthOperation'] {
  const target = ACCOUNT_TARGETED.has(binding.operationId) ? { kind: 'account', id: adminId } : { kind: binding.operationId === 'adminUpdateUser' ? 'user' : 'invitation', id: binding.targetId ?? '' };
  return { purpose: binding.operationId, target, candidate_parameters: { idempotency_key: binding.idempotencyKey, body: binding.body } } as S['ReauthOperation'];
}
/**
 * `POST /auth/reauth` for the six admin purposes (HTTP 0.4.0). The reauth request has its own key; the
 * returned proof is held by the write intent in memory only. A purpose whose backend write is not
 * implemented yet answers 503 SERVICE_DISABLED (decision §1), shown per operation.
 */
export function createHttpAdminReauth(api: ApiClient, adminId: () => string | null, newKey: () => string = () => crypto.randomUUID()): AdminReauthPort {
  return {
    async issue(binding, password, code) {
      const id = adminId();
      if (!id) throw new AdminReauthError('unavailable');
      // The invited deployment never requests proofs for invitations, switches
      // or the operator's own account. The server verifies the target role.
      if (ALPHA_BETA && (!binding.targetId || binding.targetId === id ||
        (binding.operationId !== 'adminUpdateUser' && binding.operationId !== 'adminAdjustQuota') ||
        (binding.operationId === 'adminAdjustQuota' && (binding.body as S['QuotaAdjustment'] | null)?.user_id !== binding.targetId))) {
        throw new AdminReauthError('disabled');
      }
      try {
        const result = await api.reauthenticate({ password, mfa_code: code, operation: reauthOperation(binding, id) }, newKey());
        return { token: result.reauth_token, expires_at: result.expires_at };
      } catch (failure) {
        if (!(failure instanceof ApiClientError)) throw failure;
        if (failure.kind === 'network') throw new AdminReauthError('network');
        if (failure.kind !== 'http') throw failure;
        // 401 is both "wrong current password" and "session ended": the caller rechecks the session.
        if (failure.status === 401) throw new AdminReauthError('recheck');
        const kinds: Partial<Record<NonNullable<ApiClientError['code']>, AdminReauthError['kind']>> = { REAUTH_REQUIRED: 'failed', FORBIDDEN: 'forbidden', MFA_REQUIRED: 'mfa', SERVICE_DISABLED: 'disabled', VALIDATION_FAILED: 'invalid' };
        const kind = failure.code ? kinds[failure.code] : undefined;
        // Other refusals (an ended session, rate limits) keep their own handling.
        if (!kind) throw failure;
        throw new AdminReauthError(kind);
      }
    },
  };
}

const adminKey = (...parts: unknown[]) => ['admin', ...parts];
/**
 * Admin read authorisation, per account epoch (one QueryClient). A projection is shown only after a GET
 * that started after the latest refusal applying to it has succeeded:
 * - a role, MFA or session refusal (on any admin read, or on reauthentication) applies to every admin
 *   projection — the account-wide gate — and re-checks `/me`; once `/me` confirms admin access, every admin
 *   projection is read again;
 * - a resource refusal (NOT_FOUND, GONE) applies to its own query only.
 * A mutation receipt written into the cache, or a GET already in flight when the refusal arrived, never
 * authorises a projection.
 */
type Access = {
  seq: number; gate: number; lost: boolean; denied: Map<string, number>; authorized: Map<string, number>;
  /** Account-wide refusals of a projection since its last successful read: after the second, it is no longer re-read automatically. */
  refusals: Map<string, number>;
  version: number; listeners: Set<() => void>;
};
const accessByClient = new WeakMap<QueryClient, Access>();
const accessOf = (client: QueryClient) => {
  let access = accessByClient.get(client);
  if (!access) { access = { seq: 0, gate: 0, lost: false, denied: new Map(), authorized: new Map(), refusals: new Map(), version: 0, listeners: new Set() }; accessByClient.set(client, access); }
  return access;
};
/** Where each page of a paged admin read started: a page shown after a refusal must itself have started after it. */
const pageStarted = new WeakMap<object, number>();
const notify = (access: Access) => { access.version += 1; for (const listener of access.listeners) listener(); };
/** A refusal of the admin role, MFA or the session (not of one resource). */
export const isAccessDenial = (error: unknown) => isUnauthenticated(error) || (error instanceof ApiClientError && (error.code === 'FORBIDDEN' || error.code === 'MFA_REQUIRED'));
/** Records an account-wide refusal: every admin projection is hidden at once and the administrator re-checked. */
export function denyAdminAccess(client: QueryClient, api: ApiClient, accountKey: string) {
  const access = accessOf(client);
  access.seq += 1;
  access.gate = access.seq;
  access.lost = true;
  notify(access);
  void (async () => {
    try {
      const me = await client.fetchQuery({ queryKey: ['account', accountKey, 'me'], queryFn: ({ signal }) => api.me(signal), staleTime: 0 });
      if (me.role !== 'admin' || !me.mfa_enabled) return;
      access.lost = false;
      notify(access);
      // Access reconfirmed: active projections re-read now, inactive ones on their next visit. A projection
      // refused again right after such a re-read stays hidden until an explicit retry (or its next visit):
      // one automatic reconciliation per refusal, never a refuse → recheck → re-read loop.
      await client.invalidateQueries({
        queryKey: ['account', accountKey, 'admin'],
        predicate: query => (access.refusals.get(JSON.stringify(query.queryKey)) ?? 0) < 2,
      });
    } catch { /* An ended session retires the account epoch (revocation ledger); a transport failure keeps the gate. */ }
  })();
}
function useAccess(client: QueryClient) {
  const access = accessOf(client);
  useSyncExternalStore(listener => { access.listeners.add(listener); return () => { access.listeners.delete(listener); }; }, () => access.version);
  return access;
}
/** Whether admin access is currently lost: dialogs and displayed secrets close until it is reconfirmed. */
export function useAdminAccessLost() { return useAccess(useQueryClient()).lost; }
/** Refusals already recorded (each rejection is its own error object): the render-time fallback never counts one twice. */
const recordedRefusals = new WeakSet<object>();
/**
 * Records a refused admin read at once, where the request rejects: before any observer is notified, so a
 * write reply settling in the same tick (and writing its receipt over the failed query) already sees the
 * new access generation.
 * An ended session reaches the account ledger first: hiding the projections may unmount the refused query's
 * last observer, and TanStack then reverts the query without ever publishing the 401 the ledger listens for.
 */
function recordRefusal(client: QueryClient, api: ApiClient, accountKey: string, revocation: RevocationLedger | undefined, hash: string, error: unknown) {
  if (!isAdminDenial(error) || typeof error !== 'object' || error === null || recordedRefusals.has(error)) return;
  recordedRefusals.add(error);
  revocation?.observeError(error);
  const access = accessOf(client);
  if (isAccessDenial(error)) {
    access.refusals.set(hash, (access.refusals.get(hash) ?? 0) + 1);
    denyAdminAccess(client, api, accountKey);
    return;
  }
  access.seq += 1;
  access.denied.set(hash, access.seq);
  notify(access);
}
/** Wraps a GET so its start (not its arrival, and never a cache write) is what may authorise the projection. */
function authorizing<A extends unknown[], T>(client: QueryClient, api: ApiClient, accountKey: string, revocation: RevocationLedger | undefined, hash: string, fn: (...args: A) => Promise<T>) {
  return async (...args: A) => {
    const access = accessOf(client);
    access.seq += 1;
    const started = access.seq;
    let data: T;
    try { data = await fn(...args); } catch (failure) { recordRefusal(client, api, accountKey, revocation, hash, failure); throw failure; }
    if ((access.authorized.get(hash) ?? 0) < started) access.authorized.set(hash, started);
    access.refusals.delete(hash);
    readSucceeded(access, started);
    return data;
  };
}
function readSucceeded(access: Access, started: number) {
  // An admin read started after the refusal succeeded: access is back (e.g. MFA re-enabled).
  if (access.lost && started > access.gate) { access.lost = false; notify(access); }
}
/**
 * `authorizedAt` overrides the per-query authorisation (paged reads: the oldest start among the pages
 * actually shown).
 */
function useAuthorized<Q extends { data: unknown; isError: boolean; error: unknown; errorUpdatedAt: number }>(client: QueryClient, api: ApiClient, accountKey: string, revocation: RevocationLedger | undefined, hash: string, query: Q, authorizedAt?: number): Q {
  const access = useAccess(client);
  const { isError, error } = query;
  // Fallback for a refusal that did not pass through the request wrapper; one already recorded is skipped.
  useEffect(() => { if (isError) recordRefusal(client, api, accountKey, revocation, hash, error); }, [client, api, accountKey, revocation, hash, isError, error]);
  const refusedAt = Math.max(access.gate, access.denied.get(hash) ?? 0);
  const masked = refusedAt > 0 && (authorizedAt ?? access.authorized.get(hash) ?? 0) < refusedAt;
  return masked ? { ...query, data: undefined } : query;
}
function useAdminQuery<T>(parts: unknown[], fn: (api: ApiClient, signal: AbortSignal) => Promise<T>, enabled = true) {
  const { api, accountKey, revocation } = useAppData();
  const client = useQueryClient();
  const key = ['account', accountKey, ...adminKey(...parts)];
  const hash = JSON.stringify(key);
  const query = useQuery({ queryKey: key, queryFn: authorizing(client, api, accountKey, revocation, hash, ({ signal }: { signal: AbortSignal }) => fn(api, signal)), enabled });
  return useAuthorized(client, api, accountKey, revocation, hash, query);
}
export const useAdminUsers = (enabled = true) => useAdminQuery(['users'], (api, signal) => api.adminUsers(signal), enabled);
export const useAdminUserQuota = (userId: string | null) => useAdminQuery(['user-quota', userId], (api, signal) => api.adminUserQuota(userId ?? '', signal), userId !== null);
export const useAdminInvitations = () => useAdminQuery(['invitations'], (api, signal) => api.adminInvitations(signal));
export const useAdminUsage = (periodStart: string | null) => useAdminQuery(['usage', periodStart], (api, signal) => api.adminUsage(periodStart, signal));
export const useAdminHealth = () => useAdminQuery(['health'], (api, signal) => api.adminHealth(signal));
export const useAdminSwitches = () => useAdminQuery(['switches'], (api, signal) => api.adminSwitches(signal));
export function useAdminAudit() {
  const { api, accountKey, revocation } = useAppData();
  const client = useQueryClient();
  const key = ['account', accountKey, 'admin', 'audit'];
  const hash = JSON.stringify(key);
  const query = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    // Each page records its own start. A refetch that fails part-way keeps the earlier pages, which then
    // still carry their pre-refusal start and stay hidden.
    queryFn: async ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) => {
      const access = accessOf(client);
      access.seq += 1;
      const started = access.seq;
      let page: S['AuditRecordPage'];
      try { page = await api.adminAudit(pageParam, signal); } catch (failure) { recordRefusal(client, api, accountKey, revocation, hash, failure); throw failure; }
      pageStarted.set(page, started);
      // The refusal count is reset only once the whole (re-)read has succeeded (effect below): one good
      // page of a refetch whose next page is refused again must not restart the automatic re-read.
      readSucceeded(access, started);
      return page;
    },
    getNextPageParam: (last: S['AuditRecordPage']) => last.next_cursor,
    // Structural sharing would keep an older page object (and its older start) when a re-read is equal.
    structuralSharing: false,
  });
  const { isSuccess, dataUpdatedAt } = query;
  useEffect(() => { if (isSuccess) accessOf(client).refusals.delete(hash); }, [client, hash, isSuccess, dataUpdatedAt]);
  const pages = query.data?.pages ?? [];
  const authorizedAt = pages.length === 0 ? 0 : Math.min(...pages.map(page => pageStarted.get(page) ?? 0));
  return useAuthorized(client, api, accountKey, revocation, hash, query, authorizedAt);
}

/** The server refused an admin read itself (role, MFA, session): nothing of it, nor a secret shown beside it, may stay. */
export const isAdminDenial = (error: unknown) => isAuthoritativeDenial(error) || isUnauthenticated(error) || (error instanceof ApiClientError && error.code === 'MFA_REQUIRED');

export type AdminWriteStage = 'idle' | 'choose' | 'reauth' | 'sending' | 'unconfirmed' | 'failed';
type Pending<B> = { slot: string; body: B; key: string; token: string | null; expires: number; sent: boolean };
/**
 * Unconfirmed intents per account epoch (one QueryClient each), by operation and target. They outlive the
 * dialog: submitting the same body again later reuses the same Idempotency-Key, so a write whose reply was
 * lost is never applied twice (quota adjustments and invitations have no CAS to catch it).
 */
const unconfirmed = new WeakMap<QueryClient, Map<string, Pending<unknown>>>();
const intentsOf = (client: QueryClient) => { let map = unconfirmed.get(client); if (!map) { map = new Map(); unconfirmed.set(client, map); } return map; };

/**
 * One admin write intent: reason and body first, then a purpose-bound reauthentication, then the request.
 * The Idempotency-Key (and its proof, while valid) is kept until a definitive reply, so a lost reply is
 * recovered by sending the very same request again; a changed body is a new intent with a new key.
 */
export function useAdminWrite<B, R>(spec: {
  operationId: AdminOperationId;
  targetId: (body: B) => string | null;
  send: (api: ApiClient, body: B, key: string, token: string) => Promise<R>;
  /** Writes the confirmed reply into the affected projections before they are refetched (offline-safe). */
  apply?: (client: QueryClient, accountKey: string, result: R, body: B) => void;
  /** Runs when the request is dispatched, before its outcome is known (e.g. withdrawing a token it supersedes). */
  onDispatch?: (body: B) => void;
  onSuccess?: (result: R, body: B) => void;
}) {
  const { api, accountKey, adminReauth = unavailableAdminReauth } = useAppData();
  const client = useQueryClient();
  const [stage, setStage] = useState<AdminWriteStage>('idle');
  const [error, setError] = useState<unknown>(null);
  const pending = useRef<Pending<B> | null>(null);
  // An intent not yet dispatched belongs to this dialog: leaving it abandons a verification still in flight,
  // so it can never be sent later beside a new intent with another key.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; if (pending.current && !pending.current.sent) pending.current = null; }; }, []);
  const slotOf = (body: B) => `${spec.operationId}:${spec.targetId(body) ?? ''}:${canonicalJson(body)}`;
  const settle = (intent: Pending<B>) => { if (intentsOf(client).get(intent.slot) === intent) intentsOf(client).delete(intent.slot); if (pending.current === intent) pending.current = null; };
  // The reply may carry a one-time secret (an invitation token): it is handed to the page once and never
  // kept in the mutation cache. The mutation itself stays, so a 401 still retires the account session.
  const reply = useRef<{ value: R } | null>(null);
  // Only the operation name is the mutation's variable: body, key and proof stay in the intent ref, so the
  // proof never lands in the mutation cache.
  // networkMode 'always': a transport failure returns to the explicit retry flow; nothing is paused and
  // sent on reconnect after the administrator has left.
  const mutation = useMutation<null, unknown, AdminOperationId>({
    networkMode: 'always',
    retry: false,
    mutationFn: async () => {
      const intent = pending.current;
      if (!intent?.token) throw new Error('admin write without proof');
      reply.current = { value: await spec.send(api, intent.body, intent.key, intent.token) };
      return null;
    },
  });
  // Admin projections and this account's own quota view (a switch or an own-quota change shows there too).
  const refresh = () => Promise.all([
    client.invalidateQueries({ queryKey: ['account', accountKey, 'admin'] }),
    client.invalidateQueries({ queryKey: ['account', accountKey, 'quota'] }),
  ]);

  async function send() {
    const intent = pending.current;
    if (!mounted.current) return;
    if (!intent?.token) { setStage('reauth'); return; }
    // Registered before dispatch: a dialog opened while this request is in flight joins the same key.
    intentsOf(client).set(intent.slot, intent as Pending<unknown>);
    intent.sent = true;
    spec.onDispatch?.(intent.body);
    // The access generation this request was sent under: a reply arriving after a refusal (or after the
    // dialog went away) is applied to the cache as a receipt but never handed to the page, so a late
    // one-time token is dropped instead of being shown to whoever is in front of the screen now.
    const access = accessOf(client);
    const gate = access.gate;
    setStage('sending'); setError(null);
    try {
      await mutation.mutateAsync(spec.operationId);
      const result = reply.current;
      reply.current = null;
      // The confirmed state is shown even if the refetch below cannot reach the server.
      if (result) spec.apply?.(client, accountKey, result.value, intent.body);
      settle(intent);
      setStage('idle');
      if (result && mounted.current && access.gate === gate && !access.lost) spec.onSuccess?.(result.value, intent.body);
    } catch (failure) {
      // The write itself reports that admin access is gone (role, MFA, session): hide every admin
      // projection at once, before the refresh below, exactly as a refused read or reauthentication does.
      if (isAccessDenial(failure)) denyAdminAccess(client, api, accountKey);
      setError(failure);
      if (failure instanceof ApiClientError && failure.code === 'REAUTH_REQUIRED') {
        // Same key and body: only the proof is renewed.
        if (pending.current === intent) intent.token = null;
        setStage('reauth');
        return;
      }
      if (isDefinitiveRejection(failure)) { settle(intent); setStage('failed'); }
      // No definitive reply: the write may have been applied. Keep key and proof for a replay.
      else setStage('unconfirmed');
    } finally { void refresh(); }
  }

  return {
    stage, error, operationId: spec.operationId,
    pendingBody: () => pending.current?.body ?? null,
    /** Whether the current intent was already dispatched (its replay starts nothing new). */
    resuming: pending.current?.sent ?? false,
    /**
     * Starts an intent. One slot per operation, target and exact body: when an earlier identical request is
     * still unconfirmed, the administrator chooses between replaying it (never applied twice) and a new one.
     */
    start(body: B) {
      setError(null);
      const slot = slotOf(body);
      if (pending.current?.slot === slot) { pending.current.token = null; setStage('reauth'); return; }
      const earlier = intentsOf(client).get(slot) as Pending<B> | undefined;
      if (earlier) { pending.current = earlier; setStage('choose'); return; }
      pending.current = { slot, body, key: crypto.randomUUID(), token: null, expires: 0, sent: false };
      setStage('reauth');
    },
    /** After `choose`: replay the earlier request with its key, or submit a new one with a fresh key. */
    choose(replay: boolean) {
      const earlier = pending.current;
      if (!earlier) return;
      if (replay) earlier.token = null;
      else pending.current = { slot: earlier.slot, body: earlier.body, key: crypto.randomUUID(), token: null, expires: 0, sent: false };
      setStage('reauth');
    },
    async verify(password: string, code: string) {
      const intent = pending.current;
      if (!intent) return;
      setError(null);
      try {
        const proof = await adminReauth.issue({ operationId: spec.operationId, targetId: spec.targetId(intent.body), idempotencyKey: intent.key, body: intent.body }, password, code);
        if (!mounted.current || pending.current !== intent) return;
        intent.token = proof.token;
        intent.expires = Date.parse(proof.expires_at);
      } catch (failure) {
        if (failure instanceof AdminReauthError && failure.kind === 'recheck') {
          // Re-read the session: if it has ended, the 401 on this account query retires the account epoch
          // (revocation ledger) and nothing private stays on screen; otherwise it was a factor failure.
          try {
            await client.fetchQuery({ queryKey: ['account', accountKey, 'me'], queryFn: ({ signal }) => api.me(signal), staleTime: 0 });
            setError(new AdminReauthError('failed'));
          } catch (sessionFailure) { setError(sessionFailure); }
          return;
        }
        // A role or MFA refusal on reauthentication is an account-wide refusal like on any admin read.
        if (failure instanceof AdminReauthError && (failure.kind === 'mfa' || failure.kind === 'forbidden')) denyAdminAccess(client, api, accountKey);
        setError(failure);
        return;
      }
      await send();
    },
    /**
     * An explicit retry keeps the same key and body but always asks for fresh verification (HTTP 0.4.0
     * decision): a request that never reached the server is never sent on an earlier proof.
     */
    retry: () => { const intent = pending.current; if (!intent) return; intent.token = null; setError(null); setStage('reauth'); },
    /** Leaves the intent. An unconfirmed one is re-read from the server, never assumed to have failed. */
    cancel() { pending.current = null; setStage('idle'); setError(null); void refresh(); },
    /** Whether an earlier attempt of this operation with this body is still unconfirmed. */
    hasUnconfirmed: (body: B) => intentsOf(client).has(slotOf(body)),
  };
}
export type AdminWrite<B> = { stage: AdminWriteStage; error: unknown; operationId: AdminOperationId; resuming: boolean; pendingBody: () => B | null; start(body: B): void; choose(replay: boolean): void; verify(password: string, code: string): Promise<void>; retry(): void; cancel(): void; hasUnconfirmed(body: B): boolean };

const reauthMessages: Record<AdminReauthError['kind'], string> = {
  unavailable: '管理写操作暂不可用：没有确认当前管理员身份，请刷新页面。',
  disabled: '这项管理操作的服务端尚未开放，暂时不能执行。',
  invalid: '提交内容未通过校验，请检查理由和各项输入。验证码没有被使用。',
  failed: '密码或验证码不正确，请重新输入。',
  recheck: '验证没有完成，正在确认登录状态。',
  forbidden: '当前账号无权执行管理操作。',
  mfa: '管理员需要先启用双重验证。',
  network: '无法连接服务，验证没有完成。',
};
const adminMessages: Partial<Record<NonNullable<ApiClientError['code']>, string>> = {
  REAUTH_REQUIRED: '验证已失效，请重新输入密码和验证码。',
  MFA_REQUIRED: '管理员需要先启用双重验证，才能使用运营后台。',
  FORBIDDEN: '当前账号无权执行这项管理操作。',
  INVITATION_UNAVAILABLE: '这个邀请已被使用或撤销，不能执行该操作。',
  SECRET_ALREADY_ISSUED: '操作已经完成，但一次性令牌不会再次显示。请刷新列表，对该邀请执行“重新签发”获取新令牌。',
  SERVICE_DISABLED: '这项设置或操作暂未开放，没有任何改动。',
  REVISION_CONFLICT: '数据已被其他管理员更新。已重新读取最新状态，请核对后再操作。',
  GONE: '该账号正在注销，不能再修改。',
  CURSOR_EXPIRED: '分页位置已失效，请重新读取列表。',
};
export function describeAdminError(error: unknown, fallback: (error: unknown) => string): string {
  if (error instanceof AdminReauthError) return reauthMessages[error.kind];
  // A lost create reply: the server names the invitation it made (never its token), so the administrator can find it.
  if (error instanceof ApiClientError && error.code === 'SECRET_ALREADY_ISSUED' && error.conflictId)
    // The full ID: two invitations can share the short reference shown in the list.
    return `操作已经完成（邀请 ${error.conflictId}），但一次性令牌不会再次显示。请对该邀请执行“重新签发”获取新令牌。`;
  if (error instanceof ApiClientError && error.code && adminMessages[error.code]) return adminMessages[error.code]!;
  return fallback(error);
}
