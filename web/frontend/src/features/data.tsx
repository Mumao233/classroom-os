import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiClientError, type ApiClient } from '../api/client';
import type { CaptureView, LocalRisk } from '../domain/dashboard';
import type { DraftStatusPort } from './classroom-sync';
import type { ClassroomShell } from './classroom';
import type { RevocationLedger } from './revocation';
import type { AdminReauthPort } from './admin';
import type { OfflineSyncRuntime } from '../sync/runtime';

/**
 * Everything a page needs from the authenticated account shell. Pages never import fetch,
 * MSW or runtime internals directly; the shell supplies this per account epoch.
 */
export type AppData = {
  api: ApiClient;
  /** Account + epoch; the first segments of every private query key. */
  accountKey: string;
  online: boolean;
  now: () => number;
  capture: CaptureView;
  localRisk: LocalRisk;
  /** Shown verbatim so mock data can never be mistaken for real records. */
  dataSourceLabel: string | null;
  /** Route of the account and security page; absent where sign-in is simulated. */
  accountPath?: string;
  /** Mock-only quick start (simulated classroom; no microphone, no charge). */
  onQuickStart?: () => void;
  /** Mock-only projection of a revoked classroom from scripted events (PR-09a scenario). */
  classroomRevoked?: boolean;
  /** PR-10a classroom shell (capture port, drafts, layout memory); absent where not provided. */
  classroom?: ClassroomShell;
  /** Account-shell revocation ledger: deletion receipts revoke cached content at once (REVOCATION-DESIGN.md). */
  revocation?: RevocationLedger;
  /** INT-7: this session's offline runtime (learning cache and draft queue); absent where offline use is off. */
  offline?: OfflineSyncRuntime | null;
  /** Signed-in pages check the current partition for outstanding edits, even while the keys are locked. */
  draftStatus?: DraftStatusPort;
  /** Session-bound check before acquiring an optional persistent capture. */
  checkRecordingSpace?: () => Promise<void>;
  /** PR-11b: purpose-bound reauthentication for admin writes; absent means admin writes are unavailable. */
  adminReauth?: AdminReauthPort;
  /**
   * Connectivity itself, also while a stale projection makes the page read-only (`online` false). Only the
   * replay of an already dispatched request (same key and body) may use it: it starts nothing new.
   */
  transportOnline?: boolean;
};

const Context = createContext<AppData | null>(null);
export function AppDataProvider({ value, children }: { value: AppData; children: ReactNode }) { return <Context.Provider value={value}>{children}</Context.Provider>; }
export function useAppData() {
  const value = useContext(Context);
  if (!value) throw new Error('AppDataProvider missing');
  return value;
}

export const isTransportFailure = (error: unknown) => error instanceof ApiClientError && error.kind === 'network';
/**
 * Cached data a page may still show: only while its latest failure (if any) was the transport. Any
 * other failure (denial, expired session, unreadable reply) shows no private content.
 */
export function readableCache<T>(query: { data: T | undefined; isError: boolean; error: unknown }): T | undefined {
  return query.data !== undefined && (!query.isError || isTransportFailure(query.error)) ? query.data : undefined;
}
/** While a page shows a cached fallback after a failed refresh, every server write below it is disabled like offline. */
export function ReadOnlyWhile({ stale, children }: { stale: boolean; children: ReactNode }) {
  const app = useAppData();
  // Always the same provider element: switching read-only on or off must not remount (and reset) drafts below.
  return <Context.Provider value={stale ? { ...app, online: false, transportOnline: app.transportOnline ?? app.online } : app}>{children}</Context.Provider>;
}

export function useAccountQuery<T>(parts: readonly unknown[], fn: (api: ApiClient, signal: AbortSignal) => Promise<T>, enabled = true) {
  const { api, accountKey } = useAppData();
  return useQuery({ queryKey: ['account', accountKey, ...parts], queryFn: ({ signal }) => fn(api, signal), enabled });
}
/** After any successful write, every private projection of this account is re-read from the server. */
export function useInvalidateAccount() {
  const client = useQueryClient();
  const { accountKey } = useAppData();
  return () => client.invalidateQueries({ queryKey: ['account', accountKey] });
}

export const useMe = () => useAccountQuery(['me'], (api, signal) => api.me(signal));
export const useSemesters = () => useAccountQuery(['semesters'], (api, signal) => api.semesters(signal));
export const useCourses = (query: { semester_id?: string; archived?: boolean; q?: string; sort?: 'recent' | 'name' } = {}, enabled = true) =>
  useAccountQuery(['courses', query], (api, signal) => api.courses(query, signal), enabled);
export const useCourse = (id: string, enabled = true) => useAccountQuery(['course', id], (api, signal) => api.course(id, signal), enabled);
// Course tabs and the classroom switcher need the entire course. The home
// page and recent-classroom preview keep a bounded account-level first page.
export const useClassSessions = (courseId?: string) => useAccountQuery(['class-sessions', courseId ?? null], (api, signal) =>
  courseId ? api.allClassSessions({ course_id: courseId }, signal) : api.classSessions({}, signal));
export const useAllClassSessions = () => useAccountQuery(['class-sessions', 'all'], (api, signal) => api.allClassSessions({}, signal));
export const useAllCourses = () => useAccountQuery(['courses', 'all'], (api, signal) => api.allCourses({}, signal));
export const useMaterials = (courseId: string) => useAccountQuery(['materials', courseId], (api, signal) => api.materials(courseId, signal));
export const useReviewDocuments = (query: { course_id?: string; kind?: 'summary' | 'card' | 'note'; understood?: boolean } = {}) =>
  useAccountQuery(['review-documents', query], (api, signal) => api.reviewDocuments(query, signal));
export const useNotifications = () => useAccountQuery(['notifications'], (api, signal) => api.notifications(signal));
export const usePreferences = () => useAccountQuery(['preferences'], (api, signal) => api.preferences(signal));
export const useQuota = () => useAccountQuery(['quota'], (api, signal) => api.quota(signal));
export const useDeviceSessions = () => useAccountQuery(['device-sessions'], (api, signal) => api.sessions(signal));
export const useDevices = () => useAccountQuery(['devices'], (api, signal) => api.devices(signal));
export const useMeta = () => useAccountQuery(['meta'], (api, signal) => api.meta(signal));

/** The dashboard and review hub share a paginated account read. Restrict the
 * projection to the currently readable classrooms, including after a refresh. */
export function useQuestionLibrary(sessionIds: readonly string[]) {
  const enabled = sessionIds.length > 0;
  const query = useAccountQuery(['question-library'], (api, signal) => api.allQuestions(signal), enabled);
  const data = readableCache(query);
  const items = useMemo(() => {
    const visible = new Set(sessionIds);
    return data?.items.filter(item => visible.has(item.class_session_id)) ?? [];
  }, [data, sessionIds]);
  return { items, pending: enabled && query.isPending, error: enabled && query.isError };
}

/** A course overview reads only its five recent classrooms. */
export function useQuestionsFor(sessionIds: readonly string[]) {
  const { api, accountKey } = useAppData();
  const ids = [...new Set(sessionIds)];
  const results = useQueries({ queries: ids.map(id => ({ queryKey: ['account', accountKey, 'questions', id], queryFn: ({ signal }: { signal: AbortSignal }) => api.questions(id, signal) })) });
  return { items: results.flatMap(result => readableCache(result)?.items ?? []), pending: results.some(result => result.isPending), error: results.some(result => result.isError) };
}

const messages: Partial<Record<NonNullable<ApiClientError['code']>, string>> = {
  REVISION_CONFLICT: '内容已在其他设备或页面更新。你的输入仍保留，请核对最新版本后再提交。',
  VALIDATION_FAILED: '提交内容未通过服务端校验，请检查各字段。',
  NOT_FOUND: '内容不存在或已被删除。',
  GONE: '内容已被删除。',
  FORBIDDEN: '当前账号无权执行此操作。',
  UNAUTHENTICATED: '会话已失效，请重新登录。',
  PLAN_EXPIRED: '确认已过期，请重新查看影响范围。',
  IDEMPOTENCY_MISMATCH: '同一次操作的内容发生变化，请重新提交。',
  RATE_LIMITED: '操作过于频繁，请稍后再试。',
  RESULT_UNKNOWN: '提交结果暂不确定，可能已经生效。请刷新核对后再决定是否重试。',
  SERVICE_DISABLED: '这项服务暂未开放。',
  SOURCE_CHANGED: '来源内容在准备后已更新。可以重新准备，或明确选择按准备时的原版本发送。',
  SOURCE_UNAVAILABLE: '所需的来源内容暂不可用。',
  CONSENT_REQUIRED: '采集授权说明已更新。请重新阅读并确认后再开始。',
  STALE_FENCE: '这次采集已经失效，可能已超时，或已在其他设备上继续。请重新开始。',
  LEASE_CONFLICT: '已有课堂正在采集，或采集状态已变化。同一时间只能采集一节课堂。',
  INCOMPATIBLE_CLIENT: '客户端版本与服务不兼容，请刷新页面。',
};
export function describeError(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.kind === 'network') return '无法连接服务。已加载的内容保持只读，联网后再操作。';
    if (error.kind === 'stale') return '账号已切换，旧请求结果已丢弃。';
    if (error.kind === 'invalid_response') return '服务返回了无法识别的结果，请刷新后重试。';
    return (error.code && messages[error.code]) ?? '服务暂时不可用，请稍后重试。';
  }
  return '服务暂时不可用，请稍后重试。';
}
export const isConflict = (error: unknown) => error instanceof ApiClientError && error.code === 'REVISION_CONFLICT';
