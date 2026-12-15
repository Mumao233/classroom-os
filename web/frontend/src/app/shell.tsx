import { useCallback, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { NavLink, Navigate, Route, Routes, useParams } from 'react-router';
import { IconBell, IconBook2, IconBooks, IconCards, IconChalkboard, IconHeadphones, IconLayoutDashboard, IconMessageReport, IconSearch, IconSettings, IconShieldCheck } from '@tabler/icons-react';
import { Dashboard } from '../pages/Dashboard';
import { TaskHistory } from '../pages/TaskHistory';
import { Placeholder } from '../pages/Placeholder';
import { CourseList } from '../pages/courses/CourseList';
import { CourseFormPage, SemesterFormPage } from '../pages/courses/CourseForms';
import { CourseDetail } from '../pages/courses/CourseDetail';
import { Settings, type Effects, type Theme } from '../pages/settings/Settings';
import { ClassroomEntry } from '../pages/classroom/ClassroomEntry';
import { ClassroomLive } from '../pages/classroom/ClassroomLive';
import { ClassroomProcessing } from '../pages/classroom/ClassroomProcessing';
import { ClassroomRecord } from '../pages/classroom/ClassroomRecord';
import { ReviewHub } from '../pages/review/ReviewHub';
import { ReviewReader } from '../pages/review/ReviewReader';
import { ClassReview } from '../pages/review/ClassReview';
import { SearchRoute } from '../pages/search/SearchRoute';
import { NotificationsRoute } from '../pages/notifications/NotificationsRoute';
import { FeedbackPage } from '../pages/feedback/FeedbackPage';
import { ALPHA_BETA } from './access';
import { Wordmark } from '../ui/Wordmark';
import styles from './Shell.module.css';

/**
 * Account shell shared by the production workspace and the development preview: navigation, page
 * routes, appearance and the search shortcut. Everything account-specific arrives through AppData.
 */
const baseNav = [
  { to: '/dashboard', text: '首页', Icon: IconLayoutDashboard, DesktopIcon: IconLayoutDashboard },
  { to: '/courses', text: '课程', Icon: IconBook2, DesktopIcon: IconBooks },
  { to: '/classrooms', text: '课堂', Icon: IconHeadphones, DesktopIcon: IconChalkboard },
  { to: '/review', text: '复习', Icon: IconCards, DesktopIcon: IconCards },
  { to: '/settings/appearance', text: '设置', Icon: IconSettings, DesktopIcon: IconSettings },
];
/** Shown only when the server says the signed-in user is an administrator (AUTH-07, FE-13). */
const adminNav = { to: '/admin/users', text: '运营', Icon: IconShieldCheck, DesktopIcon: IconShieldCheck };
export type NavItem = (typeof baseNav)[number];
export const navigation = (admin: boolean): NavItem[] => admin ? [...baseNav, adminNav] : baseNav;

export type Appearance = { theme: Theme; setTheme: (value: Theme) => void; effects: Effects; setEffects: (value: Effects) => void; resolved: 'day' | 'night' };
/** A browser may refuse storage, or have none left: the choice then lasts as long as the page. */
const remembered = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const remember = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* optional */ } };
/** Theme and effects are device settings without private content, applied to the document at once. */
export function useAppearance(): Appearance {
  const [theme, setTheme] = useState<Theme>(() => { const stored = remembered('aurora-theme'); return stored === 'day' || stored === 'night' ? stored : 'system'; });
  const [effects, setEffects] = useState<Effects>(() => remembered('aurora-effects') === 'reduced' ? 'reduced' : 'normal');
  const [systemNight, setSystemNight] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => { const media = matchMedia('(prefers-color-scheme: dark)'); const update = () => setSystemNight(media.matches); media.addEventListener('change', update); return () => media.removeEventListener('change', update); }, []);
  const resolved = theme === 'system' ? (systemNight ? 'night' : 'day') : theme;
  useEffect(() => { document.documentElement.dataset.theme = resolved; remember('aurora-theme', theme); }, [theme, resolved]);
  useEffect(() => { document.documentElement.dataset.effects = effects; remember('aurora-effects', effects); }, [effects]);
  return { theme, setTheme, effects, setEffects, resolved };
}

/** Ctrl/⌘K opens the keyword search palette from anywhere in a signed-in account (PR-11c). */
export function useSearchPalette(signedIn: boolean) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!signedIn) return;
    const listen = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, [signedIn]);
  const close = useCallback(() => setOpen(false), []);
  return { open, close };
}

export const SkipLink = () => <a className={styles.skipLink} href="#main-content">跳至主要内容</a>;

export function ShellHeader({ nav, liveTarget, account }: { nav: NavItem[]; liveTarget: string; account: { to: string; label: string; initial: string } }) {
  return <header className={styles.header}><NavLink to="/dashboard" className={styles.brand} data-testid="brand" aria-label="Classroom OS 首页">
    {ALPHA_BETA && <Wordmark/>}
    <span className={styles.brandMark} aria-hidden="true"/>
  </NavLink>
    <nav className={styles.desktopNav} data-testid="desktop-nav" aria-label="主导航">{nav.map(({to,text,DesktopIcon}) => <NavLink key={to} to={to === '/classrooms' ? liveTarget : to} aria-label={text} title={text} className={({isActive}: {isActive: boolean}) => `${styles.navItem} ${isActive ? styles.navActive : ''}`}><DesktopIcon size={18}/>{ALPHA_BETA && <span className={styles.navLabel}>{text}</span>}</NavLink>)}</nav>
    <div className={styles.headerActions} data-testid="header-actions"><LinkWithIcon to="/search" label="搜索"><IconSearch size={20}/></LinkWithIcon><LinkWithIcon to="/notifications" label="通知"><IconBell size={20}/></LinkWithIcon><LinkWithIcon to="/feedback" label="问题反馈"><IconMessageReport size={20}/></LinkWithIcon><NavLink className={styles.avatar} aria-label={account.label} to={account.to}>{account.initial}</NavLink></div>
  </header>;
}

export function ShellMobileNav({ nav, liveTarget }: { nav: NavItem[]; liveTarget: string }) {
  return <nav className={styles.mobileNav} data-testid="mobile-nav" aria-label="移动主导航"><span className={styles.mobileIndicator} data-testid="mobile-indicator" aria-hidden="true"/>{nav.slice(0,4).map(({to,text,Icon}) => <NavLink key={to} to={to === '/classrooms' ? liveTarget : to} className={({isActive}: {isActive: boolean}) => `${styles.mobileItem} ${isActive ? styles.mobileActive : ''}`}><Icon size={23}/><span>{text}</span></NavLink>)}</nav>;
}

/** Every signed-in page. `extra` adds the routes of one host only (preview catalogue, real account page). */
export function ShellRoutes({ appearance, noticeToken, reviewNotice, extra }: { appearance: Appearance; noticeToken: number; reviewNotice?: ReactNode; extra?: ReactNode }) {
  const { theme, setTheme, effects, setEffects } = appearance;
  return <Routes>
    <Route path="/" element={<Navigate to="/dashboard" replace/>}/>
    <Route path="/dashboard" element={<Dashboard/>}/>
    {extra}
    <Route path="/settings" element={<Navigate to="/settings/appearance" replace/>}/>
    <Route path="/settings/:section" element={<Settings theme={theme} setTheme={setTheme} effects={effects} setEffects={setEffects}/>}/>
    <Route path="/courses" element={<CourseList/>}/>
    <Route path="/courses/new" element={<CourseFormPage/>}/>
    <Route path="/courses/:courseId/edit" element={<CourseFormPage/>}/>
    <Route path="/courses/:courseId" element={<CourseRedirect/>}/>
    <Route path="/courses/:courseId/:tab" element={<CourseDetail/>}/>
    <Route path="/semesters/new" element={<SemesterFormPage/>}/>
    <Route path="/semesters/:semesterId/edit" element={<SemesterFormPage/>}/>
    <Route path="/classrooms" element={<ClassroomEntry/>}/>
    <Route path="/classrooms/:classId" element={<ClassroomRedirect/>}/>
    <Route path="/classrooms/:classId/live" element={<PerClassroom page={ClassroomLive}/>}/>
    <Route path="/classrooms/:classId/processing" element={<PerClassroom page={ALPHA_BETA ? TaskHistory : ClassroomProcessing}/>}/>
    <Route path="/classrooms/:classId/record" element={<PerClassroom page={ClassroomRecord}/>}/>
    <Route path="/classrooms/:classId/review" element={<PerClassroom page={ClassReview}/>}/>
    <Route path="/review/items/:documentId" element={<PerDocument/>}/>
    <Route path="/review/*" element={<ReviewHub notice={reviewNotice}/>}/>
    <Route path="/admin" element={<Navigate to="/admin/users" replace/>}/>
    <Route path="/admin/users" element={<AdminScreen section="users"/>}/>
    <Route path="/admin/invites" element={<AdminScreen section="invites"/>}/>
    <Route path="/admin/usage" element={<AdminScreen section="usage"/>}/>
    <Route path="/admin/runtime" element={<AdminScreen section="runtime"/>}/>
    {ALPHA_BETA && <Route path="/admin/api" element={<AdminScreen section="api"/>}/>}
    {ALPHA_BETA && <Route path="/admin/site" element={<AdminScreen section="site"/>}/>}
    <Route path="/tasks" element={ALPHA_BETA ? <TaskHistory/> : <Placeholder title="待处理" detail="查看需要关注的任务。"/>}/>
    <Route path="/notifications" element={<NotificationsRoute refreshToken={noticeToken}/>}/>
    <Route path="/search" element={<SearchRoute/>}/>
    <Route path="/feedback" element={<FeedbackPage/>}/>
    <Route path="*" element={<Placeholder title="页面不可用" detail="该页面不存在或尚未开放。"/>}/>
  </Routes>;
}

type AdminScreens = typeof import('../pages/admin/screens').screens;

/** Load only on an operations route. Retry just the module, never reload a
 * workspace with unsaved notes or a local recording. */
function AdminScreen({ section }: { section: keyof AdminScreens }) {
  const [screens, setScreens] = useState<AdminScreens | null | 'failed'>(null);
  useEffect(() => {
    if (screens !== null) return;
    let active = true;
    void import('../pages/admin/screens').then(
      module => { if (active) setScreens(module.screens); },
      () => { if (active) setScreens('failed'); },
    );
    return () => { active = false; };
  }, [screens]);
  if (screens === 'failed') return <main id="main-content" className={styles.page}>
    <p role="alert">运营后台加载失败，请检查网络后重试。</p>
    <button type="button" className={styles.primaryButton} onClick={() => setScreens(null)}>重新加载后台</button>
  </main>;
  const Page = screens?.[section];
  return Page ? <Page/> : <main id="main-content" className={styles.page}><p role="status">正在加载运营后台…</p></main>;
}

function CourseRedirect() { const { courseId } = useParams(); return <Navigate to={`/courses/${courseId}/overview`} replace />; }
function ClassroomRedirect() { const { classId } = useParams(); return <Navigate to={`/classrooms/${classId}/live`} replace />; }
/** Remount a classroom page per classroom: prepared plans, dialogs and notices never carry over. */
function PerClassroom({ page: Page }: { page: ComponentType }) { const { classId } = useParams(); return <Page key={classId} />; }
/** Each review document mounts its own reader (selection, drafts and scroll restore never leak across documents). */
function PerDocument() { const { documentId } = useParams(); return <ReviewReader key={documentId} />; }
function LinkWithIcon({to,label,children}: {to:string; label:string; children:ReactNode}) { return <NavLink className={styles.headerIcon} to={to} aria-label={label}>{children}</NavLink>; }
