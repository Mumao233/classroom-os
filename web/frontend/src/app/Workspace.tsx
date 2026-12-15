import { Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { BrowserRouter, Link, Route, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import type { components } from '../generated/openapi';
import type { AuthClient } from '../api/auth-client';
import { createApiClient } from '../api/client';
import { AppDataProvider, useAppData, useMe, type AppData } from '../features/data';
import { createHttpAdminReauth } from '../features/admin';
import { createRevocationLedger } from '../features/revocation';
import { forgetFeedbackContexts } from '../features/feedback/context';
import { ShellSearchPalette } from '../pages/search/ShellSearchPalette';
import { createConnectivity } from './connectivity';
import { stopCapture, useClassroomShell } from '../features/classroom';
import { CaptureBar } from './CaptureBar';
import { DialogCapture } from '../ui';
import { Wordmark } from '../ui/Wordmark';
import { registerExitPage } from './exit-page';
import { hasClassDraft } from '../cache/classroom-drafts';
import { shareDraftChanges } from '../features/classroom-sync';
import { watchOfflineRevocations } from './offline-revocation';
import { ExitWorkspace } from './ExitReview';
import { OFFLINE_ENABLED, OfflineNotice, OfflinePanel } from './OfflinePanel';
import { LeftoverNotice, RecoveryPanel } from './RecoveryPanel';
import { useRecordingAuthorization } from './RecordingAuthorization';
import { RecordingPanel } from './RecordingPanel';
import { checkRecordingSpace } from '../cache/recording-pool';
import type { OfflineSyncRuntime } from '../sync/runtime';
import { captureInput } from './capture-source';
import { createEventStream } from './event-stream';
import { createLiveClassroom } from './live-classroom';
import { createViewerClassroomShell } from './viewer-classroom';
import { ALPHA_BETA, OWNER_ONLY, hasOfflineStorage } from './access';
import { createLocalRecordingRoom, LocalRecordingHost } from '../capture/LocalRecordingPanel';
import { OwnerLearning } from './OwnerLearning';
import { ShellHeader, ShellMobileNav, ShellRoutes, SkipLink, navigation, useAppearance, useSearchPalette } from './shell';
import styles from './Shell.module.css';

type Session = components['schemas']['SessionContext'];
const UNFINISHED = new Set<components['schemas']['Task']['state']>(['queued', 'running', 'cancel_requested']);
const TASK_POLL_MS = 3000;
const TASK_LISTS = ['tasks', 'export-tasks'];
export type WorkspaceHost = {
  client: AuthClient;
  session: Session;
  /** Counts confirmations that this tab still holds the same session; each one refreshes what is on screen. */
  verified: number;
  /** The account and security page, owned by the sign-in host (its forms talk to the auth client). */
  security: ReactNode;
  /** Leaving the security page: typed passwords and codes must not stay in memory. */
  onLeaveSecurity: () => void;
  /** Ask the server which session the cookie belongs to now (another tab may have changed it). */
  onVerify: () => void;
  /** The server said this session is over. */
  onSessionEnded: () => void;
};
export const ACCOUNT_PATH = '/account/security';

/** The signed-in application. Everything below is owned by one session: a different one remounts it all. */
export default function Workspace(host: WorkspaceHost) {
  return <SessionWorkspace key={`${host.session.user.id}:${host.session.session_id}`} {...host} />;
}

function SessionWorkspace(host: WorkspaceHost) {
  // No refetch on focus: the cookie may belong to another account by then. The host verifies the session
  // first and then raises `verified`, which refreshes the visible pages.
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false, refetchOnReconnect: false, networkMode: 'always' }, mutations: { networkMode: 'always' } } }));
  useEffect(() => () => { void queryClient.cancelQueries(); queryClient.clear(); }, [queryClient]);
  return <QueryClientProvider client={queryClient}><BrowserRouter><Content {...host} /></BrowserRouter></QueryClientProvider>;
}

function Content(host: WorkspaceHost) {
  const { client, session, verified, security } = host;
  const queryClient = useQueryClient();
  const hostRef = useRef(host);
  hostRef.current = host;
  // False from the moment the auth client drops or replaces this session, before any re-render, so a late
  // answer can never enter this account's cache.
  const live = useRef(true);
  useEffect(() => {
    const unsubscribe = client.subscribeSession(current => { live.current = current?.session_id === session.session_id; });
    // Unmounted (another account, or this session ended): its late answers must not reach the next session.
    return () => { unsubscribe(); live.current = false; };
  }, [client, session.session_id]);

  const [connectivity] = useState(() => createConnectivity());
  const online = useSyncExternalStore(connectivity.subscribe, connectivity.online);
  // Every request of this session, the uploads of a capture included.
  const [transport] = useState(() => async (input: RequestInfo | URL, init?: RequestInit) => {
    // A replaced or ended session sends nothing more: the browser would attach the next session's cookie, and a
    // capture upload reads its CSRF token from the shared auth client.
    if (!live.current) throw new TypeError('The signed-in session has changed.');
    if (ALPHA_BETA) {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.origin !== location.origin || !url.pathname.startsWith('/api/web/v1/') || !client.holds(session)
        || !client.csrf || client.csrf !== session.csrf_token) throw new TypeError('Session boundary changed.');
      const headers = new Headers(init?.headers);
      if (url.pathname !== '/api/web/v1/meta') headers.set('X-CSRF-Token', session.csrf_token);
      init = { ...init, headers, redirect: 'error' };
    }
    const response = await connectivity.transport(input, init);
    // A refused write may mean that the cookie and the CSRF token no longer belong together.
    if (response.status === 403 && init?.method && init.method !== 'GET' && live.current) hostRef.current.onVerify();
    // The session is over, whoever asked. A refused reauthentication may also be a wrong password.
    if (response.status === 401 && live.current) {
      if (String(input).endsWith('/auth/reauth')) hostRef.current.onVerify(); else hostRef.current.onSessionEnded();
    }
    return response;
  });
  const api = useMemo(() => createApiClient({ epoch: 1, isCurrent: () => live.current }, { csrfToken: () => live.current ? client.csrf || null : null, transport }), [client, transport]);
  const accountKey = `${session.user.id}:${session.session_id}`;
  const apiRef = useRef(api);
  apiRef.current = api;
  // A capture request may be the first to learn that its class was deleted. The refusal of the class itself is what
  // the revocation ledger acts on, in every page that shows something of it.
  const [readClass] = useState(() => async (classId: string) => {
    const queryKey = ['account', accountKey, 'class-session', classId];
    await queryClient.cancelQueries({ queryKey, exact: true });
    return queryClient.fetchQuery({ queryKey, queryFn: ({ signal }) => apiRef.current.classSession(classId, signal), staleTime: 0 }).then(() => true, () => false);
  });
  const recording = useRecordingAuthorization(client, session);
  const [classroom] = useState(() => ALPHA_BETA ? createLocalRecordingRoom(createViewerClassroomShell(session.device_id))
    : captureInput ? createLiveClassroom({ deviceId: session.device_id, identity: client,
    api: () => apiRef.current, transport, openSource: captureInput.open, readClass, notice: captureInput.notice,
    recording: OFFLINE_ENABLED ? recording.authorize : undefined }) : createViewerClassroomShell(session.device_id));
  useEffect(() => () => { classroom.drafts.clear(); classroom.close(); }, [classroom]);
  useSyncExternalStore(classroom.subscribe, classroom.version, classroom.version);
  const [revocation] = useState(() => createRevocationLedger({ client: queryClient, accountKey, api, hooks: {
    boundClassId: () => classroom.capture.bound()?.classId ?? null,
    onClassRevoked: classId => {
      classroom.drafts.clearClass(classId);
      classroom.revoke(classId);
    },
    // The class may have been deleted, but that is not confirmed: end the capture the normal way.
    onCaptureSuspended: classId => {
      const bound = classroom.capture.bound();
      if (!bound?.active || bound.classId !== classId) return;
      void stopCapture(apiRef.current, classroom, classId, () => crypto.randomUUID()).catch(() => undefined)
        .then(() => queryClient.invalidateQueries({ queryKey: ['account', accountKey] }));
    },
    onUnauthenticated: () => hostRef.current.onSessionEnded(),
  } }));
  useEffect(() => revocation.install(), [revocation]);
  // A confirmed revocation also drops lists that may name revoked content: the dashboard's notifications, and the
  // exports, of which the server hides every one with a source that is gone.
  useEffect(() => revocation.subscribe(() => queueMicrotask(() => {
    for (const kind of ['notifications', 'export-tasks']) void queryClient.resetQueries({ queryKey: ['account', accountKey, kind] });
  })), [revocation, queryClient, accountKey]);
  // Private feedback context (an excerpt) never outlives the session that captured it.
  useEffect(() => () => forgetFeedbackContexts(), []);
  const seen = useRef(verified);
  const [noticeToken, setNoticeToken] = useState(0);
  useEffect(() => {
    if (seen.current === verified) return;
    seen.current = verified;
    setNoticeToken(value => value + 1);
    void queryClient.invalidateQueries({ queryKey: ['account', accountKey] });
  }, [verified, queryClient, accountKey]);
  // Several changes usually arrive together; what is on screen is read again once.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshSoon = useCallback(() => {
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => { void queryClient.invalidateQueries({ queryKey: ['account', accountKey] }); }, 300);
  }, [queryClient, accountKey]);
  useEffect(() => () => clearTimeout(refreshTimer.current), []);
  const [events] = useState(() => createEventStream({
    ticket: () => apiRef.current.eventsTicket().catch(error => { revocation.observeError(error); throw error; }),
    onGap: refreshSoon,
    onEvent: event => {
      if (event.type === 'task.changed') refreshSoon();
      else if (event.type === 'notification.created') { setNoticeToken(value => value + 1); void queryClient.invalidateQueries({ queryKey: ['account', accountKey, 'notifications'] }); }
      else if (!revocation.isClassRevoked(event.data.class_session_id)) classroom.applyTranscript(event);
    },
  }));
  useEffect(() => {
    if (!online) return;
    if (ALPHA_BETA) {
      // This private runtime serves authenticated HTTP, without a WS proxy.
      const timer = setInterval(() => {
        if (document.hidden || !live.current) return;
        setNoticeToken(value => value + 1);
        void queryClient.invalidateQueries({ queryKey: ['account', accountKey, 'notifications'] }, { cancelRefetch: false });
      }, 60_000);
      return () => clearInterval(timer);
    }
    // A local sign-out withdraws the session before sending its HTTP request.
    // Stop delivery now, including any pending ticket, without waiting for a render.
    let stop: (() => void) | undefined;
    const unsubscribe = client.subscribeSession(current => {
      if (current?.session_id === session.session_id) stop ??= events.start();
      else { stop?.(); stop = undefined; }
    });
    return () => { unsubscribe(); stop?.(); };
  }, [client, session.session_id, events, online, accountKey, queryClient]);
  // The event stream only announces transcription tasks. Others are read again while a page shows one that is unfinished.
  useEffect(() => {
    if (!online) return;
    let working = new Set<string>();
    const timer = setInterval(() => {
      const shown = TASK_LISTS.flatMap(kind => queryClient.getQueryCache().findAll({ queryKey: ['account', accountKey, kind], type: 'active' }))
        .flatMap(query => (query.state.data as components['schemas']['TaskPage'] | undefined)?.items ?? []);
      const next = new Set(shown.filter(task => UNFINISHED.has(task.state)).map(task => task.id));
      if (shown.some(task => working.has(task.id) && !next.has(task.id))) refreshSoon();
      // A slow read is left to finish: starting it again every time would never show its result.
      else if (next.size) for (const kind of TASK_LISTS) void queryClient.invalidateQueries({ queryKey: ['account', accountKey, kind] }, { cancelRefetch: false });
      working = next;
    }, TASK_POLL_MS);
    return () => clearInterval(timer);
  }, [online, queryClient, accountKey, refreshSoon]);

  const bound = classroom.capture.bound();
  const localWork = bound !== null && !bound.active && (classroom.capture.pendingChunks(bound.classId) > 0 || classroom.capture.transcription?.waiting(bound.classId) === true);
  const hadLocalWork = useRef(false);
  useEffect(() => { if (hadLocalWork.current && !localWork) refreshSoon(); hadLocalWork.current = localWork; }, [localWork, refreshSoon]);
  const unsafe = classroom.unsafeToLeave();
  const hasEdits = () => ALPHA_BETA && classroom.drafts.pendingEdits() > 0;
  const edited = useSyncExternalStore(classroom.drafts.subscribe, hasEdits);
  // Closing the page ends capture and loses audio the server has not confirmed.
  useEffect(() => {
    if (!unsafe && !edited) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsafe, edited]);
  // Reads that failed while the service was away are not repeated by themselves. The session is checked first.
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) hostRef.current.onVerify();
    wasOnline.current = online;
  }, [online]);
  // INT-7: one offline runtime per session, kept while the user moves between pages.
  const [offline, setOffline] = useState<OfflineSyncRuntime | null>(null);
  const [recordingRevision, setRecordingRevision] = useState(0);
  // In Alpha, only the server can confirm that historical draft keys are available.
  // Do not recreate the current draft runtime when this answer changes.
  const meta = useQuery({ queryKey: ['account', accountKey, 'meta'], queryFn: ({ signal }) => api.meta(signal),
    enabled: ALPHA_BETA && hasOfflineStorage() && online });
  const localDraftRecovery = ALPHA_BETA && !meta.isError && meta.data?.features?.trusted_cache === true
    && meta.data.features.cache_recovery === true;
  const reportPending = useRef(false);
  reportPending.current = !ALPHA_BETA || localDraftRecovery;
  useEffect(() => registerExitPage(session.session_id, classroom, OFFLINE_ENABLED || ALPHA_BETA, offline), [session.session_id, classroom, offline]);
  useEffect(() => {
    if (!OFFLINE_ENABLED || (ALPHA_BETA && !hasOfflineStorage())) return;
    // Signed draft outbox budget (05-SECURITY-OFFLINE, TBD-03/06): 20,000,000 bytes and 2,000 operations. Recording stays off here.
    const runtime = client.createOfflineSync({ enabled: true, reportPending: () => reportPending.current, limits: { draftBytes: 20_000_000, draftOperations: 2_000, recordingBytes: 1_000_000_000 } });
    const stop = watchOfflineRevocations(revocation, runtime, session.user.id);
    setOffline(runtime);
    return () => { stop(); setOffline(current => current === runtime ? null : current); runtime.close(); };
  }, [client, revocation, session.user.id]);
  // INT-7: the service coming back (seen by this workspace's own requests, with or without a browser 'online' event)
  // closes every offline window, as reconnecting does. A repeated notice is harmless.
  const wasReachable = useRef(online);
  useEffect(() => {
    if (online && !wasReachable.current) offline?.reconnected();
    wasReachable.current = online;
  }, [online, offline]);
  const adminReauth = useMemo(() => createHttpAdminReauth(api, () =>
    session.user.role === 'admin' && session.user.mfa_enabled ? session.user.id : null),
  [api, session.user.role, session.user.mfa_enabled, session.user.id]);

  const draftStatus = useMemo(() => ({
    channel: 'classroom-os:draft-status:' + JSON.stringify([session.user.id, session.device_id]),
    read: (id: string) => hasClassDraft(session.user.id, session.device_id, id),
  }), [session.user.id, session.device_id]);
  useEffect(() => offline ? shareDraftChanges(draftStatus, offline) : undefined, [draftStatus, offline]);

  const appData: AppData = {
    api, accountKey, online, now: () => Date.now(),
    capture: { active: bound?.active === true, classSessionId: bound?.active ? bound.classId : null, title: null },
    localRisk: null, dataSourceLabel: null, accountPath: ACCOUNT_PATH,
    classroom, revocation, adminReauth, offline, draftStatus,
    checkRecordingSpace: offline && captureInput ? () => checkRecordingSpace(session.user.id) : undefined,
  };
  // Keep the session, WSS, revocation and exit lifecycle above. Never mount the
  // normal router, shortcuts or editing surfaces in the private deployment.
  if (OWNER_ONLY) return <AppDataProvider value={appData}>
    <div className={`${styles.app} ${styles.owner}`}>
      <header className={styles.header}>
        <div className={styles.ownerBrand}><Wordmark/></div>
        <ExitWorkspace.Provider value={{ runtime: null, online }}>{security}</ExitWorkspace.Provider>
      </header>
      <PageBoundary path="/"><OwnerLearning session={session} onVerify={host.onVerify}/></PageBoundary>
    </div>
  </AppDataProvider>;
  const application = <>
    {recording.dialog}
    {recording.warning && bound?.active && <p role="status" className={styles.panel}>{recording.warning}</p>}
    <Frame session={session} localActive={ALPHA_BETA && classroom.exitAudio().active} security={<SecurityPage unsafe={unsafe} onLeave={() => hostRef.current.onLeaveSecurity()}>
      <ExitWorkspace.Provider value={{ runtime: offline, online, localDraftRecovery }}>{security}</ExitWorkspace.Provider>
      {ALPHA_BETA && !offline && !hasOfflineStorage() && <p role="status">当前浏览器不支持安全离线存储，请联网使用。</p>}
      {offline && <OfflinePanel runtime={offline} online={online}/>}
      {offline && !ALPHA_BETA && <RecordingPanel client={client} session={session} transport={transport} onChange={() => setRecordingRevision(v => v + 1)}/>}
      {offline && (!ALPHA_BETA || localDraftRecovery) && <RecoveryPanel client={client} session={session} offline={offline}
        online={online} recordingRevision={recordingRevision} localDraftsOnly={ALPHA_BETA} onApplied={refreshSoon}/>}
    </SecurityPage>} noticeToken={noticeToken} onVerify={() => hostRef.current.onVerify()} offline={offline} localDraftRecovery={localDraftRecovery} />
  </>;
  return <AppDataProvider value={appData}>
    {ALPHA_BETA ? <LocalRecordingHost room={classroom} client={client} session={session} locked={security === null}
      sessionEvents={{
        verify: () => { if (live.current) hostRef.current.onVerify(); },
        ended: () => { if (live.current) hostRef.current.onSessionEnded(); },
      }}>
      {application}
    </LocalRecordingHost> : application}
  </AppDataProvider>;
}

function Frame({ session, security, noticeToken, onVerify, offline, localActive, localDraftRecovery }: { session: Session; security: ReactNode; noticeToken: number; onVerify: () => void; offline: OfflineSyncRuntime | null; localActive: boolean; localDraftRecovery: boolean }) {
  const appearance = useAppearance();
  const me = useMe();
  // The server answers for whoever the cookie names: a different user means this tab shows the wrong account.
  const foreign = me.data !== undefined && me.data.id !== session.user.id;
  // Search results are private to one account: neither the palette nor its shortcut outlives a foreign answer.
  const palette = useSearchPalette(!foreign);
  useEffect(() => { if (foreign) onVerify(); }, [foreign, onVerify]);
  // A queued offline write the server applied (sent from any page) makes the account's server data stale.
  const client = useQueryClient();
  const { accountKey, api, revocation } = useAppData();
  useEffect(() => {
    if (!offline) return;
    const stale = () => { void client.invalidateQueries({ queryKey: ['account', accountKey] }); };
    offline.addEventListener('applied', stale);
    return () => offline.removeEventListener('applied', stale);
  }, [offline, client, accountKey]);
  const { pathname } = useLocation();
  const nav = navigation(me.data ? me.data.role === 'admin' && !me.isError : session.user.role === 'admin');
  const shell = useClassroomShell();
  const bound = shell.capture.bound();
  // Never navigate out of an open form on a lost reply. The processing page can retry the
  // original stop, with its original key, when the user chooses to leave the form.
  const [unconfirmed, setUnconfirmed] = useState<{ epoch: string; key?: string } | null>(null);
  const stop = !foreign && localActive ? () => shell.capture.stopLocal() : !foreign && bound?.active ? () => {
    const current = shell.capture.bound();
    if (!current?.active || current.classId !== bound.classId || current.captureEpochId !== bound.captureEpochId
      || current.fenceToken !== bound.fenceToken || revocation?.isClassRevoked(current.classId)) return;
    const failed = () => {
      if (shell.capture.bound()?.captureEpochId === current.captureEpochId) {
        setUnconfirmed({ epoch: current.captureEpochId, key: shell.pendingStops.get(current.classId)?.key });
      }
    };
    void stopCapture(api, shell, current.classId, () => crypto.randomUUID())
      .then(result => { if (!result.confirmed) failed(); }, failed)
      .finally(() => void client.invalidateQueries({ queryKey: ['account', accountKey] }));
  } : undefined;
  const warning = !foreign && bound && !bound.active && !bound.classroomRevoked && !revocation?.isClassRevoked(bound.classId)
    && unconfirmed?.epoch === bound.captureEpochId && (!unconfirmed.key || shell.pendingStops.get(bound.classId)?.key === unconfirmed.key)
    ? { text: '本页已停止采集，服务端尚未确认。', to: `/classrooms/${bound.classId}/${unconfirmed.key ? 'processing' : 'live'}`,
      label: unconfirmed.key ? '前往课后处理核对' : '返回课堂核对' } : null;
  const liveTarget = bound?.active ? `/classrooms/${bound.classId}/live` : '/classrooms';
  const name = (me.data?.nickname ?? session.user.nickname) || session.user.email;
  const studio = ALPHA_BETA && !foreign && /^\/classrooms\/[^/]+\/live\/?$/.test(pathname);
  return <div className={ALPHA_BETA ? `${styles.app} ${styles.invited}` : styles.app} style={studio ? { paddingBottom: 0 } : undefined}>
    <SkipLink/>
    {!studio && <ShellHeader nav={nav} liveTarget={liveTarget} account={{ to: ACCOUNT_PATH, label: '账号与安全', initial: [...name][0]?.toUpperCase() ?? '·' }}/>}
    {foreign ? <main id="main-content" className={styles.page}><p role="status">正在核对当前账号…</p></main>
      : <DialogCapture.Provider value={{ stop, warning: warning ? `${warning.text}请先保存当前工作，关闭对话框后${warning.label}。` : undefined }}>
        <PageBoundary path={pathname}><ShellRoutes appearance={appearance} noticeToken={noticeToken} extra={<Route path={ACCOUNT_PATH} element={security}/>}/></PageBoundary>
      </DialogCapture.Provider>}
    {warning && <p className={styles.panel} role="alert">{warning.text}<Link to={warning.to}>{warning.label}</Link></p>}
    {offline && !foreign && <OfflineNotice runtime={offline} accountPath={ACCOUNT_PATH} className={styles.panel}/>}
    {offline && !foreign && (!ALPHA_BETA || localDraftRecovery) && <LeftoverNotice session={session} accountPath={ACCOUNT_PATH} className={styles.panel} localDraftsOnly={ALPHA_BETA}/>}
    {bound?.active && !foreign && <CaptureBar bound={bound}/>}
    {!foreign && <ShellSearchPalette open={palette.open} onClose={palette.close} onStopCapture={stop}/>}
    {!studio && <ShellMobileNav nav={nav} liveTarget={liveTarget}/>}
  </div>;
}

/** One page that cannot render an answer must not take the navigation, or the way to sign out, with it. */
class PageBoundary extends Component<{ path: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  // Leaving the failed page shows the next one; pages that work are never remounted by navigation.
  componentDidUpdate(previous: { path: string }) { if (this.state.failed && previous.path !== this.props.path) this.setState({ failed: false }); }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main id="main-content" className={styles.page}><section className={styles.panel} role="alert"><h1>这个页面暂时无法显示</h1><p>服务返回了无法识别的内容。你的资料没有被修改。</p>
      <button type="button" className={styles.primaryButton} onClick={() => this.setState({ failed: false })}>重试</button></section></main>;
  }
}

function SecurityPage({ children, unsafe, onLeave }: { children: ReactNode; unsafe: boolean; onLeave: () => void }) {
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => () => leave.current(), []);
  // On a phone the navigation has no place for the settings.
  return <><nav className={styles.accountNav} aria-label="账号"><Link to="/settings/profile">个人设置</Link></nav>{unsafe && <p className={styles.panel} role="alert">{ALPHA_BETA ? '录音只暂存在当前页面，请先回到原课堂下载，退出后无法恢复。' : '课堂仍在采集，或还有录音没有上传、没有提交转写。现在退出登录会丢下这些内容，请先结束课堂，等课后处理页显示可以离开。'}</p>}{children}</>;
}
