import type { components } from '../generated/openapi';
import { languageLabels } from '../domain/courses';

type Scope = { epoch: number; isCurrent: (epoch: number) => boolean };
type S = components['schemas'];
type ErrorBody = S['Error'];
const PREFIX = '/api/web/v1';

/** Errors from transport, HTTP responses and invalidated account scopes share one boundary. */
const index = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && (value as number) >= minimum;
/** Sequence intervals: non-negative safe integers with first <= last (an inverted interval is malformed, not empty). */
const seqRanges = (value: unknown) => Array.isArray(value) && value.every(range => typeof range === 'object' && range !== null
  && index((range as { first_seq?: unknown }).first_seq) && index((range as { last_seq?: unknown }).last_seq) && (range as { first_seq: number }).first_seq <= (range as { last_seq: number }).last_seq);
/** Shape check of one AudioManifest before it can count as evidence (a malformed member fails the read). */
function isAudioManifest(value: unknown): value is S['AudioManifest'] {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.class_session_id === 'string' && typeof item.capture_epoch_id === 'string' && typeof item.sealed === 'boolean'
    && (item.expected_last_seq === null || index(item.expected_last_seq)) && seqRanges(item.durable_ranges) && seqRanges(item.missing_ranges)
    && Array.isArray(item.unknown_provider_ranges) && item.unknown_provider_ranges.every(range => typeof range === 'object' && range !== null && index((range as { start_sample?: unknown }).start_sample) && index((range as { end_sample?: unknown }).end_sample, 1) && (range as { start_sample: number }).start_sample < (range as { end_sample: number }).end_sample)
    && (item.audio_expires_at === null || typeof item.audio_expires_at === 'string');
}

export class ApiClientError extends Error {
  constructor(readonly kind: 'stale' | 'network' | 'http' | 'invalid_response', readonly status?: number, readonly detail?: ErrorBody) {
    super(`API request failed: ${kind}`);
    this.name = 'ApiClientError';
  }
  /** The approved error code, only when the body has the Error envelope shape. */
  get code(): ErrorBody['error']['code'] | undefined {
    const value = this.detail as unknown;
    if (typeof value !== 'object' || value === null || !('error' in value)) return undefined;
    const error = (value as { error: unknown }).error;
    return typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: ErrorBody['error']['code'] }).code : undefined;
  }
  get currentRevision(): number | null {
    if (!this.code) return null;
    const revision = (this.detail as ErrorBody).error.current_revision;
    return typeof revision === 'number' ? revision : null;
  }
  /** The resource an error refers to (e.g. the invitation an already-issued create made), when the server names one. */
  get conflictId(): string | null {
    if (!this.code) return null;
    const id = (this.detail as ErrorBody).error.conflict_id;
    return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : null;
  }
}

export type ApiOptions = {
  transport?: typeof fetch;
  /** Same-origin CSRF token supplied by the authenticated session context; never persisted here. */
  csrfToken?: () => string | null;
  /** Fresh idempotency key per user intent. Injectable for deterministic tests. */
  newKey?: () => string;
};

type Query = Record<string, string | number | boolean | null | undefined>;
/** Library filters of GET /review-documents (all optional, combined with AND by the server). */
export type ReviewLibraryQuery = { semester_id?: string; course_id?: string; class_session_id?: string; kind?: 'summary' | 'card' | 'note'; understood?: boolean };
const withQuery = (path: string, query: Query = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  const text = params.toString();
  return `${PREFIX}${path}${text ? `?${text}` : ''}`;
};
const segment = (value: string) => encodeURIComponent(value);
/** One range of an export download. The server allows 16 MB; a smaller one fits its 60 s budget on a slow line. */
const EXPORT_RANGE = 4_000_000;
const EXPORT_LIMIT = 500_000_000; // PORTABLE_V21.archive_bytes (TBD-06).
const EXPORT_NAME: Record<string, string> = { 'application/zip': 'classroom-export.zip', 'application/json': 'classroom-export.json', 'text/markdown': 'classroom-export.md' };

/** Bound the decoded bytes, including when Content-Length is absent. Cancelling
 * the reader also wakes an outstanding read if a transport ignores abort. */
async function readChunks(response: Response, limit: number, signal: AbortSignal, accept: (bytes: Uint8Array, offset: number) => void) {
  if (!response.body) throw new ApiClientError('invalid_response');
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  let offset = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return offset;
      if (offset + value.length > limit) throw new ApiClientError('invalid_response');
      accept(value, offset);
      offset += value.length;
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** For small control responses only. Large study documents have separate limits. */
export async function readSmallJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  await readChunks(response, 131_072, signal, bytes => { text += decoder.decode(bytes, { stream: true }); });
  return JSON.parse(text + decoder.decode());
}

async function readExportRange(response: Response, first: number, last: number, length: number, type: string, signal: AbortSignal) {
  const mime = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() ?? '';
  const declared = response.headers.get('Content-Length');
  if (response.status !== 206 || response.headers.get('Content-Range') !== `bytes ${first}-${last}/${length}`
    || !Object.hasOwn(EXPORT_NAME, mime) || (type && type !== mime)
    || (declared !== null && !response.headers.has('Content-Encoding') && declared !== String(last - first + 1))) {
    void response.body?.cancel().catch(() => undefined);
    throw new ApiClientError('invalid_response');
  }
  const part = new Uint8Array(last - first + 1);
  const size = await readChunks(response, part.length, signal, (bytes, offset) => part.set(bytes, offset));
  if (size !== part.length) throw new ApiClientError('invalid_response');
  return { part, mime };
}

function waitForRetry(delay: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, delay);
    function stop() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', stop, { once: true });
  });
}

/** A request belongs to the account epoch captured by its caller, including during body parsing. */
export function createApiClient(scope: Scope, transportOrOptions: typeof fetch | ApiOptions = fetch) {
  const options: ApiOptions = typeof transportOrOptions === 'function' ? { transport: transportOrOptions } : transportOrOptions;
  const transport = options.transport ?? fetch;
  const newKey = options.newKey ?? (() => crypto.randomUUID());
  const assertCurrent = (signal?: AbortSignal, unread?: Response) => {
    const current = scope.isCurrent(scope.epoch);
    if (!current || signal?.aborted) void unread?.body?.cancel().catch(() => undefined);
    if (!current) throw new ApiClientError('stale');
    signal?.throwIfAborted();
  };

  async function request<T>(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, signal?: AbortSignal, key?: string, reauth?: string, ticket?: { headers: Record<string, string>; received: (headers: Headers) => void }): Promise<T> {
    assertCurrent(signal);
    let response: Response;
    try {
      if (method === 'GET') {
        response = await transport(url, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
      } else {
        const headers: Record<string, string> = { 'Content-Type': 'application/json', 'Idempotency-Key': key ?? newKey(), ...ticket?.headers };
        const csrf = options.csrfToken?.();
        if (csrf) headers['X-CSRF-Token'] = csrf;
        // Purpose-bound proof for a sensitive write; held in memory by the caller only, never persisted.
        if (reauth) headers['X-Reauth-Token'] = reauth;
        // A write never follows a redirect: its body (factors, a proof, a write) must not reach another endpoint.
        response = await transport(url, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, headers, body: JSON.stringify(body ?? {}) });
      }
    } catch (error) {
      assertCurrent();
      if (signal?.aborted) throw error;
      throw new ApiClientError('network');
    }
    assertCurrent(signal, response);
    let parsed: unknown;
    try { parsed = ticket && signal ? await readSmallJson(response, signal) : await response.json(); } catch {
      assertCurrent(signal);
      throw new ApiClientError(response.ok ? 'invalid_response' : 'http', response.status);
    }
    assertCurrent(signal);
    if (!response.ok) throw new ApiClientError('http', response.status, parsed as ErrorBody);
    ticket?.received(response.headers);
    return parsed as T;
  }
  /**
   * An export file is served in ranges only. Every range is checked against the length, version and SHA-256 the
   * server issued with the first ticket; a ticket lasts 60 s, so a later range may need a new one for that version.
   */
  async function exportFile(assetId: string, signal: AbortSignal, onProgress: (received: number, total: number) => void): Promise<{ blob: Blob; name: string }> {
    if (typeof assetId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(assetId)) throw new ApiClientError('invalid_response');
    const download = `${PREFIX}/media/${segment(assetId)}/content?ticket=`;
    let expected: { version: string; sha256: string; length: number } | null = null;
    const issue = async () => {
      signal.throwIfAborted();
      let issued: Headers | null = null;
      const access: S['MediaAccess'] = await request('POST', `${PREFIX}/media/${segment(assetId)}/access`, {}, signal, undefined, undefined,
        { headers: expected ? { 'X-Asset-Version': expected.version } : {}, received: headers => { issued = headers; } });
      const headers = issued as Headers | null;
      const size = headers?.get('X-Archive-Length') ?? '';
      const next = { version: headers?.get('X-Asset-Version') ?? '', sha256: headers?.get('X-Archive-SHA256') ?? '', length: Number(size) };
      if (access?.requires_session !== true || typeof access.download_path !== 'string'
        || !access.download_path.startsWith(download) || access.download_path.length > 500
        || !/^[a-zA-Z0-9_-]+$/.test(access.download_path.slice(download.length))
        || !next.version || !/^[0-9a-f]{64}$/.test(next.sha256) || !/^[1-9]\d{0,8}$/.test(size) || next.length > EXPORT_LIMIT
        || (expected && (next.version !== expected.version || next.sha256 !== expected.sha256 || next.length !== expected.length))) throw new ApiClientError('invalid_response');
      expected = next;
      return { path: access.download_path, ...next };
    };
    let ticket = await issue();
    const { length, sha256 } = ticket;
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let type = '';
    for (let first = 0; first < length;) {
      const last = Math.min(length, first + EXPORT_RANGE) - 1;
      // Reading a range again changes nothing on the server, so a lost or refused one is tried twice more.
      for (let attempt = 1; ; attempt++) {
        assertCurrent(signal);
        try {
          const response = await transport(ticket.path, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal, headers: { Range: `bytes=${first}-${last}` } });
          assertCurrent(signal, response);
          if (!response.ok) {
            const detail = await readSmallJson(response, signal).catch(() => undefined) as ErrorBody | undefined;
            throw new ApiClientError('http', response.status, detail);
          }
          const { part, mime } = await readExportRange(response, first, last, length, type, signal);
          assertCurrent(signal);
          type = mime;
          parts.push(part);
          break;
        } catch (caught) {
          assertCurrent(signal);
          const error = caught instanceof ApiClientError ? caught : new ApiClientError('network');
          const again = error.kind === 'network' || error.status === 403 || error.status === 503;
          if (!again || attempt === 3) throw error;
          if (error.status === 403) ticket = await issue();
          else await waitForRetry(attempt * 500, signal);
        }
      }
      first = last + 1;
      onProgress(first, length);
    }
    assertCurrent(signal);
    // A one-range file is already contiguous. Large downloads are assembled
    // only after all ranges arrived, never on the strength of a length header.
    const content = parts.length === 1 ? parts[0] : new Uint8Array(length);
    if (parts.length > 1) parts.forEach((part, i) => content.set(part, i * EXPORT_RANGE));
    parts.length = 0;
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', content));
    assertCurrent(signal);
    if ([...digest].map(value => value.toString(16).padStart(2, '0')).join('') !== sha256) throw new ApiClientError('invalid_response');
    return { blob: new Blob([content], { type }), name: EXPORT_NAME[type] };
  }
  /** Raw bytes to a server-issued same-origin upload path (media content). */
  async function putBytes<T>(upload: S['MediaUpload'], bytes: Uint8Array<ArrayBuffer>, digest: string, key: string, signal?: AbortSignal): Promise<T> {
    assertCurrent(signal);
    const url = upload?.upload_path;
    if (typeof upload?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(upload.id)
      || url !== `${PREFIX}/media/uploads/${segment(upload.id)}/content`) throw new ApiClientError('invalid_response');
    let response: Response;
    // The contract accepts only octet-stream bytes here; the image type travels in the upload descriptor.
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'Content-Digest': `sha-256=:${digest}:`, 'Idempotency-Key': key };
    const csrf = options.csrfToken?.();
    if (csrf) headers['X-CSRF-Token'] = csrf;
    try { response = await transport(url, { method: 'PUT', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers, body: bytes, signal }); }
    catch { assertCurrent(signal); throw new ApiClientError('network'); }
    assertCurrent(signal, response);
    let parsed: unknown;
    try { parsed = await readSmallJson(response, signal ?? new AbortController().signal); } catch {
      assertCurrent(signal);
      throw new ApiClientError(response.ok ? 'invalid_response' : 'http', response.status);
    }
    assertCurrent(signal);
    if (!response.ok) throw new ApiClientError('http', response.status, parsed as ErrorBody);
    return parsed as T;
  }
  const get = <T>(path: string, query?: Query, signal?: AbortSignal) => request<T>('GET', withQuery(path, query), undefined, signal);
  /** Every page of a cursor list, at the contract's maximum page size of 100. */
  async function allPages<T>(path: string, signal?: AbortSignal, filter: Query = {}, valid?: (item: unknown) => boolean): Promise<{ items: T[]; next_cursor: null }> {
    const items: T[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let pages = 0; pages < 1000; pages++) {
      signal?.throwIfAborted();
      const page: { items?: unknown; next_cursor?: unknown } = await get(path, cursor ? { ...filter, limit: 100, cursor } : { ...filter, limit: 100 }, signal);
      signal?.throwIfAborted();
      // A malformed page never ends a traversal as "complete": only an explicit null cursor does.
      if (!Array.isArray(page?.items) || page.items.length > 100 || (valid && !page.items.every(valid))) throw new ApiClientError('invalid_response');
      items.push(...page.items as T[]);
      if (page.next_cursor === null) return { items, next_cursor: null };
      if (typeof page.next_cursor !== 'string' || !page.next_cursor || page.next_cursor.length > 512
        || seen.has(page.next_cursor)) throw new ApiClientError('invalid_response');
      seen.add(page.next_cursor);
      cursor = page.next_cursor;
    }
    throw new ApiClientError('invalid_response');
  }
  const post = <T>(path: string, body: unknown, key?: string, signal?: AbortSignal) => request<T>('POST', withQuery(path), body, signal, key);
  const patch = <T>(path: string, body: unknown, key?: string, signal?: AbortSignal) => request<T>('PATCH', withQuery(path), body, signal, key);
  // listQuestions supports both a classroom and the authenticated account.
  // Pages are oldest first, so the first page alone can miss recent questions.
  const questions = (classId: string | undefined, signal?: AbortSignal) =>
    allPages<S['Question']>('/questions', signal, { class_session_id: classId }, item => {
      const room = (item as S['Question'] | null)?.class_session_id;
      return typeof room === 'string' && !!room && (classId === undefined || room === classId);
    });
  /** PR-11b admin writes: always an explicit Idempotency-Key and the reauthentication proof bound to it. */
  const adminWrite = <T>(method: 'POST' | 'PATCH', path: string, body: unknown, key: string, reauth: string) => request<T>(method, withQuery(path), body, undefined, key, reauth);

  return {
    /** HTTP 0.4.0: purpose-bound reauthentication (its own Idempotency-Key; the proof is returned once). */
    reauthenticate: (body: S['ReauthRequest'], key: string) => post<S['ReauthResult']>('/auth/reauth', body, key),
    // PR-11b operations console: metadata projections only (no study content, no impersonation route).
    adminUsers: (signal?: AbortSignal) => allPages<S['User']>('/admin/users', signal),
    adminUserQuota: (userId: string, signal?: AbortSignal) => get<S['QuotaView']>(`/admin/users/${segment(userId)}/quota`, undefined, signal),
    adminUpdateUser: (userId: string, body: S['AdminUserPatch'], key: string, reauth: string) => adminWrite<S['User']>('PATCH', `/admin/users/${segment(userId)}`, body, key, reauth),
    adminInvitations: (signal?: AbortSignal) => allPages<S['Invitation']>('/admin/invitations', signal),
    adminCreateInvitation: (body: S['InvitationCreate'], key: string, reauth: string) => adminWrite<S['InvitationCreated']>('POST', '/admin/invitations', body, key, reauth),
    adminRevokeInvitation: (invitationId: string, body: S['InvitationAction'], key: string, reauth: string) => adminWrite<S['Invitation']>('POST', `/admin/invitations/${segment(invitationId)}/revoke`, body, key, reauth),
    adminReissueInvitation: (invitationId: string, body: S['InvitationAction'], key: string, reauth: string) => adminWrite<S['InvitationCreated']>('POST', `/admin/invitations/${segment(invitationId)}/reissue`, body, key, reauth),
    adminAdjustQuota: (body: S['QuotaAdjustment'], key: string, reauth: string) => adminWrite<S['QuotaView']>('POST', '/admin/quota-adjustments', body, key, reauth),
    adminUsage: (periodStart: string | null, signal?: AbortSignal) => get<S['AdminUsage']>('/admin/usage', { period_start: periodStart }, signal),
    adminHealth: (signal?: AbortSignal) => get<S['AdminHealth']>('/admin/health', undefined, signal),
    adminSwitches: (signal?: AbortSignal) => get<S['AdminSwitches']>('/admin/switches', undefined, signal),
    adminUpdateSwitches: (body: S['AdminSwitchesPatch'], key: string, reauth: string) => adminWrite<S['AdminSwitches']>('PATCH', '/admin/switches', body, key, reauth),
    adminAudit: (cursor: string | null, signal?: AbortSignal) => get<S['AuditRecordPage']>('/admin/audit', { limit: 50, cursor }, signal),

    /** Retained PR-09a entry: unfiltered first page. */
    getCourses: (signal?: AbortSignal) => request<S['CoursePage']>('GET', `${PREFIX}/courses`, undefined, signal),
    meta: (signal?: AbortSignal) => get<S['Meta']>('/meta', undefined, signal),
    me: (signal?: AbortSignal) => get<S['User']>('/me', undefined, signal),
    updateProfile: (body: S['ProfilePatch']) => patch<S['User']>('/me', body),
    preferences: (signal?: AbortSignal) => get<S['Preferences']>('/me/preferences', undefined, signal),
    updatePreferences: (body: S['PreferencesPatch']) => patch<S['Preferences']>('/me/preferences', body),
    quota: (signal?: AbortSignal) => get<S['QuotaView']>('/me/quota', undefined, signal),
    sessions: (signal?: AbortSignal) => get<S['DeviceSessionPage']>('/me/sessions', { limit: 100 }, signal),
    revokeSession: (id: string) => post<S['Acknowledged']>(`/me/sessions/${segment(id)}/revoke`, {}),
    devices: (signal?: AbortSignal) => get<S['TrustedDevicePage']>('/me/devices', { limit: 100 }, signal),
    revokeDevice: (id: string) => post<S['Acknowledged']>(`/me/devices/${segment(id)}/revoke`, {}),

    semesters: (signal?: AbortSignal) => allPages<S['Semester']>('/semesters', signal),
    semester: (id: string, signal?: AbortSignal) => get<S['Semester']>(`/semesters/${segment(id)}`, undefined, signal),
    createSemester: (body: S['SemesterCreate'], key?: string) => post<S['Semester']>('/semesters', body, key),
    updateSemester: (id: string, body: S['SemesterPatch']) => patch<S['Semester']>(`/semesters/${segment(id)}`, body),
    semesterDeletionPreview: (id: string) => get<S['DeletionPreview']>(`/semesters/${segment(id)}/deletion-preview`),
    deleteSemester: (id: string, body: S['DeleteScopeRequest']) => post<S['Deletion']>(`/semesters/${segment(id)}/delete`, body),

    courses: (query: { semester_id?: string; archived?: boolean; q?: string; sort?: 'recent' | 'name' }, signal?: AbortSignal) => allPages<S['Course']>('/courses', signal, query),
    course: (id: string, signal?: AbortSignal) => get<S['Course']>(`/courses/${segment(id)}`, undefined, signal),
    createCourse: (body: S['CourseCreate'], key?: string) => post<S['Course']>('/courses', body, key),
    updateCourse: (id: string, body: S['CoursePatch']) => patch<S['Course']>(`/courses/${segment(id)}`, body),
    courseDeletionPreview: (id: string) => get<S['DeletionPreview']>(`/courses/${segment(id)}/deletion-preview`),
    deleteCourse: (id: string, body: S['DeleteScopeRequest']) => post<S['Deletion']>(`/courses/${segment(id)}/delete`, body),
    // The classroom, editor and conflict comparison use only the current
    // version. listCourseMaterials orders revisions newest first.
    materials: async (courseId: string, signal?: AbortSignal) => {
      const page = await get<S['CourseMaterialPage']>(`/courses/${segment(courseId)}/materials`, { limit: 1 }, signal);
      if (!Array.isArray(page?.items) || page.items.length > 1 || page.items.some(item => item?.course_id !== courseId
        || !index(item.revision, 1) || typeof item.syllabus !== 'string'
        || typeof item.language !== 'string' || !Object.hasOwn(languageLabels, item.language)
        || !Array.isArray(item.glossary) || item.glossary.length > 2000
        || item.glossary.some(row => typeof row?.term !== 'string' || !row.term.trim() || typeof row.meaning !== 'string'
          || typeof row.language !== 'string' || !Object.hasOwn(languageLabels, row.language)))) {
        throw new ApiClientError('invalid_response');
      }
      return page;
    },
    writeMaterial: (courseId: string, body: S['CourseMaterialWrite']) => post<S['CourseMaterial']>(`/courses/${segment(courseId)}/materials`, body),

    classSessions: (query: { course_id?: string }, signal?: AbortSignal) => get<S['ClassSessionPage']>('/class-sessions', { ...query, limit: 100 }, signal),
    /** Every classroom, or those of a course, read to the last page (a cascade deletion lists what it removes first). */
    allClassSessions: (query: { course_id?: string }, signal?: AbortSignal) => allPages<S['ClassSession']>('/class-sessions', signal, query),
    /** Every course, or those of a semester, archived ones included, read to the last page. */
    allCourses: async (query: { semester_id?: string }, signal?: AbortSignal) => {
      // Both outcomes first: an expired session wins over a sibling's transport failure.
      const results = await Promise.allSettled([allPages<S['Course']>('/courses', signal, { ...query, archived: false }), allPages<S['Course']>('/courses', signal, { ...query, archived: true })]);
      const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
      if (failures.length) throw failures.find(error => error instanceof ApiClientError && error.kind === 'http' && error.status === 401) ?? failures[0];
      const [active, archived] = results.map(result => (result as PromiseFulfilledResult<{ items: S['Course'][] }>).value);
      return { items: [...active!.items, ...archived!.items], next_cursor: null };
    },
    updateClassSession: (id: string, body: S['ClassSessionPatch']) => patch<S['ClassSession']>(`/class-sessions/${segment(id)}`, body),
    reviewDocuments: (query: { course_id?: string; kind?: 'summary' | 'card' | 'note'; understood?: boolean }, signal?: AbortSignal) => get<S['ReviewDocumentPage']>('/review-documents', { ...query, limit: 100 }, signal),
    questions: (classSessionId: string, signal?: AbortSignal) => questions(classSessionId, signal),
    allQuestions: (signal?: AbortSignal) => questions(undefined, signal),
    notifications: (signal?: AbortSignal) => get<S['NotificationPage']>('/notifications', { limit: 50 }, signal),

    // PR-11c search, notification centre and feedback. Keyword search only: never a model call.
    search: (query: { q: string; cursor?: string; limit?: number; course_id?: string; class_session_id?: string }, signal?: AbortSignal) =>
      get<S['SearchResultPage']>('/search', query, signal),
    notificationPage: (cursor: string | null, signal?: AbortSignal) => get<S['NotificationPage']>('/notifications', { limit: 30, cursor }, signal),
    /** Marks read only; resolution comes from the underlying state, never from this call. */
    readNotification: (id: string, key: string, signal?: AbortSignal) =>
      request<S['Notification']>('POST', withQuery(`/notifications/${segment(id)}/read`), { read: true } satisfies S['NotificationRead'], signal, key),
    /** An excerpt is sent only with explicit confirmation; the server rejects it otherwise. */
    submitFeedback: (body: S['Feedback'], key: string, signal?: AbortSignal) =>
      request<S['Acknowledged']>('POST', withQuery('/feedback'), body, signal, key),

    // PR-10a classroom, capture and processing. Owner always comes from the server session.
    classSession: (id: string, signal?: AbortSignal) => get<S['ClassSession']>(`/class-sessions/${segment(id)}`, undefined, signal),
    createClassSession: (body: S['ClassSessionCreate'], key?: string) => post<S['ClassSession']>('/class-sessions', body, key),
    acquireCapture: (id: string, body: S['CaptureAcquire'], key?: string) => post<S['CaptureLease']>(`/class-sessions/${segment(id)}/capture/acquire`, body, key),
    createAsrStream: (id: string, body: S['AsrStreamCreate'], key: string) => post<S['AsrStream']>(`/class-sessions/${segment(id)}/asr-streams`, body, key),
    asrStream: (streamId: string, signal?: AbortSignal) => get<S['AsrStream']>(`/asr-streams/${segment(streamId)}`, undefined, signal),
    /** Single use: every connection of the account's event stream asks for a new one. */
    eventsTicket: () => post<S['WsTicket']>('/ws-tickets', { channel: 'events', class_session_id: null, capture_epoch_id: null, fence_token: null } satisfies S['WsTicketRequest']),
    captureCommand: (id: string, action: 'pause' | 'resume', body: S['CaptureCommand'], key?: string) => post<S['CaptureLease']>(`/class-sessions/${segment(id)}/capture/${action}`, body, key),
    authorizeRecovery: (id: string, body: S['RecoveryAuthorization'], key: string) => post<S['RecoveryAuthorizationResult']>(`/class-sessions/${segment(id)}/capture/recovery-authorize`, body, key),
    stopCapture: (id: string, body: S['CaptureStop'], key?: string) => post<S['AudioManifest']>(`/class-sessions/${segment(id)}/capture/stop`, body, key),
    checkRecordingExport: (id: string, captureEpochId: string, signal?: AbortSignal) =>
      get<S['RecordingExportCheck']>(`/class-sessions/${segment(id)}/capture/recording-export`, { capture_epoch_id: captureEpochId }, signal),
    /** One capture epoch's manifest (0.3.0: the epoch is required). Without a known epoch, use audioManifests. */
    audioManifest: (id: string, captureEpochId: string, signal?: AbortSignal) => get<S['AudioManifest']>(`/class-sessions/${segment(id)}/audio-manifest`, { capture_epoch_id: captureEpochId }, signal),
    /**
     * Every capture epoch of the classroom (retired ones included), read to the last page. An expired
     * cursor discards the traversal and starts again from the first page.
     */
    audioManifests: async (id: string, signal?: AbortSignal) => {
      const path = `/class-sessions/${segment(id)}/audio-manifests`;
      for (let attempt = 0; ; attempt++) {
        try { return await allPages<S['AudioManifest']>(path, signal, {}, isAudioManifest); }
        catch (error) { if (attempt < 2 && error instanceof ApiClientError && error.code === 'CURSOR_EXPIRED') continue; throw error; }
      }
    },
    transcriptVersions: (id: string, signal?: AbortSignal) => allPages<S['TranscriptVersion']>(`/class-sessions/${segment(id)}/transcript-versions`, signal),
    transcriptSegments: (versionId: string, signal?: AbortSignal) => allPages<S['TranscriptSegment']>(`/transcript-versions/${segment(versionId)}/segments`, signal),
    marks: (id: string, signal?: AbortSignal) => allPages<S['Mark']>(`/class-sessions/${segment(id)}/marks`, signal),
    createMark: (id: string, body: S['MarkCreate'], key?: string) => post<S['Mark']>(`/class-sessions/${segment(id)}/marks`, body, key),
    updateMark: (id: string, body: S['MarkPatch'], key: string) => patch<S['Mark']>(`/marks/${segment(id)}`, body, key),
    slides: (id: string, signal?: AbortSignal) => allPages<S['Slide']>(`/class-sessions/${segment(id)}/slides`, signal, {},
      item => (item as S['Slide'] | null)?.class_session_id === id),
    createMediaUpload: (body: S['MediaUploadCreate'], key?: string, signal?: AbortSignal) => post<S['MediaUpload']>('/media/uploads', body, key, signal),
    putMediaContent: (upload: S['MediaUpload'], bytes: Uint8Array<ArrayBuffer>, digestBase64: string, key: string, signal?: AbortSignal) => putBytes<S['MediaUpload']>(upload, bytes, digestBase64, key, signal),
    completeMediaUpload: (uploadId: string, body: S['MediaVerify'], key?: string, signal?: AbortSignal) => post<S['MediaAsset']>(`/media/uploads/${segment(uploadId)}/complete`, body, key, signal),
    createSlide: (id: string, body: S['SlideCreate'], key?: string, signal?: AbortSignal) => post<S['Slide']>(`/class-sessions/${segment(id)}/slides`, body, key, signal),
    updateSlide: (slideId: string, body: S['SlidePatch'], key: string, signal?: AbortSignal) => patch<S['Slide']>(`/slides/${segment(slideId)}`, body, key, signal),
    createPlan: (id: string, body: S['GenerationPlanRequest'], key?: string) => post<S['GenerationPlan']>(`/class-sessions/${segment(id)}/generation-plans`, body, key),
    plan: (planId: string, signal?: AbortSignal) => get<S['GenerationPlan']>(`/generation-plans/${segment(planId)}`, undefined, signal),
    executePlan: (planId: string, body: S['ExecutePlan'], key?: string) => post<S['Task']>(`/generation-plans/${segment(planId)}/execute`, body, key),
    tasks: (classSessionId: string, signal?: AbortSignal) => allPages<S['Task']>('/tasks', signal, { class_session_id: classSessionId }),
    allTasks: (signal?: AbortSignal) => allPages<S['Task']>('/tasks', signal),
    createExport: (body: S['ExportRequest'], key: string) => post<S['Task']>('/exports', body, key),
    exportFile,
    task: (taskId: string, signal?: AbortSignal) => get<S['Task']>(`/tasks/${segment(taskId)}`, undefined, signal),
    reconcileTask: (taskId: string, key?: string) => post<S['TaskReconcile']>(`/tasks/${segment(taskId)}/reconcile`, {}, key),
    cancelTask: (taskId: string, key?: string) => post<S['Task']>(`/tasks/${segment(taskId)}/cancel`, {}, key),

    // PR-10b review, sources and adoption. Every write carries base_revision (CAS) and a stable key.
    reviewLibrary: (query: ReviewLibraryQuery, signal?: AbortSignal) => allPages<S['ReviewDocument']>('/review-documents', signal, query),
    reviewDocument: (id: string, signal?: AbortSignal) => get<S['ReviewDocument']>(`/review-documents/${segment(id)}`, undefined, signal),
    updateReviewDocument: (id: string, body: S['ReviewDocumentPatch'], key?: string) => patch<S['ReviewDocument']>(`/review-documents/${segment(id)}`, body, key),
    reviewRevisions: (id: string, signal?: AbortSignal) => allPages<S['ReviewRevision']>(`/review-documents/${segment(id)}/revisions`, signal),
    reviewRevision: (revisionId: string, signal?: AbortSignal) => get<S['ReviewRevision']>(`/review-revisions/${segment(revisionId)}`, undefined, signal),
    writePersonalRevision: (id: string, body: S['PersonalRevisionWrite'], key: string) => post<S['ReviewRevision']>(`/review-documents/${segment(id)}/personal-revisions`, body, key),
    adoptReviewRevision: (id: string, body: S['AdoptRequest'], key: string) => post<S['ReviewDocument']>(`/review-documents/${segment(id)}/adopt`, body, key),
    createPersonalNote: (body: S['ReviewDocumentCreate'], key: string) => post<S['ReviewDocument']>('/review-documents', body, key),
    question: (questionId: string, signal?: AbortSignal) => get<S['Question']>(`/questions/${segment(questionId)}`, undefined, signal),
    updateQuestion: (questionId: string, body: S['QuestionPatch'], key?: string) => patch<S['Question']>(`/questions/${segment(questionId)}`, body, key),
    sourceSnapshot: (snapshotId: string, signal?: AbortSignal) => get<S['SourceSnapshot']>(`/source-snapshots/${segment(snapshotId)}`, undefined, signal),
    retryTask: (taskId: string, body: S['RetryTask'], key: string) => post<S['Task']>(`/tasks/${segment(taskId)}/retry`, body, key),
    adoptTranscript: (classSessionId: string, body: S['AdoptTranscriptRequest'], key: string) => post<S['ClassSession']>(`/class-sessions/${segment(classSessionId)}/adopt-transcript`, body, key),
  };
}
export type ApiClient = ReturnType<typeof createApiClient>;
