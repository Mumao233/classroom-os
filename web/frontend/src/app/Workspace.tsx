import { Component, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { BrowserRouter, Link, Route, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import type { components } from '../generated/openapi';
import type { AuthClient } from '../api/auth-client';
import { createApiClient } from '../api/client';
import { AppDataProvider, useMe, type AppData } from '../features/data';
import { createHttpAdminReauth } from '../features/admin';
import { createRevocationLedger } from '../features/revocation';
import { forgetFeedbackContexts } from '../features/feedback/context';
import { ShellSearchPalette } from '../pages/search/ShellSearchPalette';
import { createConnectivity } from './connectivity';
import { createViewerClassroomShell } from './viewer-classroom';
import { ShellHeader, ShellMobileNav, ShellRoutes, SkipLink, navigation, useAppearance, useSearchPalette } from './shell';
import styles from './Shell.module.css';

type Session = components['schemas']['SessionContext'];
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
  useEffect(() => client.subscribeSession(current => { live.current = current?.session_id === session.session_id; }), [client, session.session_id]);

  const [connectivity] = useState(() => createConnectivity());
  const online = useSyncExternalStore(connectivity.subscribe, connectivity.online);
  const api = useMemo(() => createApiClient({ epoch: 1, isCurrent: () => live.current }, {
    csrfToken: () => client.csrf || null,
    transport: async (input, init) => {
      const response = await connectivity.transport(input, init);
      // A refused write may mean that the cookie and the CSRF token no longer belong together.
      if (response.status === 403 && init?.method && init.method !== 'GET') hostRef.current.onVerify();
      // The session is over, whoever asked. A refused reauthentication may also be a wrong password.
      if (response.status === 401 && live.current) {
        if (String(input).endsWith('/auth/reauth')) hostRef.current.onVerify(); else hostRef.current.onSessionEnded();
      }
      return response;
    },
  }), [client, connectivity]);
  const accountKey = `${session.user.id}:${session.session_id}`;
  const [classroom] = useState(() => createViewerClassroomShell(session.device_id));
  const [revocation] = useState(() => createRevocationLedger({ client: queryClient, accountKey, api, hooks: { onUnauthenticated: () => hostRef.current.onSessionEnded() } }));
  useEffect(() => revocation.install(), [revocation]);
  // A confirmed revocation also drops the dashboard's notification snapshot, which may name revoked content.
  useEffect(() => revocation.subscribe(() => queueMicrotask(() => { void queryClient.resetQueries({ queryKey: ['account', accountKey, 'notifications'] }); })), [revocation, queryClient, accountKey]);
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
  // Reads that failed while the service was away are not repeated by themselves. The session is checked first.
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) hostRef.current.onVerify();
    wasOnline.current = online;
  }, [online]);
  const adminReauth = useMemo(() => createHttpAdminReauth(api, () => session.user.role === 'admin' ? session.user.id : null), [api, session.user.role, session.user.id]);

  const appData: AppData = {
    api, accountKey, online, now: () => Date.now(),
    capture: { active: false, classSessionId: null, title: null },
    localRisk: null, dataSourceLabel: null, accountPath: ACCOUNT_PATH,
    classroom, revocation, adminReauth,
  };
  return <AppDataProvider value={appData}><Frame session={session} security={<SecurityPage onLeave={() => hostRef.current.onLeaveSecurity()}>{security}</SecurityPage>} noticeToken={noticeToken} onVerify={() => hostRef.current.onVerify()} /></AppDataProvider>;
}

function Frame({ session, security, noticeToken, onVerify }: { session: Session; security: ReactNode; noticeToken: number; onVerify: () => void }) {
  const appearance = useAppearance();
  const palette = useSearchPalette(true);
  const me = useMe();
  // The server answers for whoever the cookie names: a different user means this tab shows the wrong account.
  const foreign = me.data !== undefined && me.data.id !== session.user.id;
  useEffect(() => { if (foreign) onVerify(); }, [foreign, onVerify]);
  const { pathname } = useLocation();
  const nav = navigation(me.data ? me.data.role === 'admin' && !me.isError : session.user.role === 'admin');
  const name = (me.data?.nickname ?? session.user.nickname) || session.user.email;
  return <div className={styles.app}>
    <SkipLink/>
    <ShellHeader nav={nav} liveTarget="/classrooms" account={{ to: ACCOUNT_PATH, label: '账号与安全', initial: [...name][0]?.toUpperCase() ?? '·' }}/>
    {foreign ? <main id="main-content" className={styles.page}><p role="status">正在核对当前账号…</p></main>
      : <PageBoundary path={pathname}><ShellRoutes appearance={appearance} noticeToken={noticeToken} extra={<Route path={ACCOUNT_PATH} element={security}/>}/></PageBoundary>}
    <ShellSearchPalette open={palette.open} onClose={palette.close}/>
    <ShellMobileNav nav={nav} liveTarget="/classrooms"/>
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

function SecurityPage({ children, onLeave }: { children: ReactNode; onLeave: () => void }) {
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => () => leave.current(), []);
  // On a phone the navigation has no place for the settings.
  return <><nav className={styles.accountNav} aria-label="账号"><Link to="/settings/profile">个人设置</Link></nav>{children}</>;
}
