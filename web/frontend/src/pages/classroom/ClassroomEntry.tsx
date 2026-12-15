import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import type { components } from '../../generated/openapi';
import { ApiClientError } from '../../api/client';
import { exceedsLimit, invalidText } from '../../domain/text-limits';
import { describeError, readableCache, useAppData, useClassSessions, useCourses, useInvalidateAccount } from '../../features/data';
import { isDefinitiveRejection, useClassroomShell } from '../../features/classroom';
import { DataSourceNote } from '../common';
import styles from './classroom.module.css';

type S = components['schemas'];

function destination(session: S['ClassSession']): { to: string; label: string } {
  if (import.meta.env.MODE === 'alpha') return { to: `/classrooms/${session.id}/live`, label: '进入课堂' };
  if (session.capture_ended_at !== null) return { to: `/classrooms/${session.id}/processing`, label: '课后处理' };
  return { to: `/classrooms/${session.id}/live`, label: session.started_at ? '返回课堂' : '继续准备' };
}

/**
 * /classrooms: an active capture always wins (UX-02); otherwise the user creates a classroom
 * explicitly. Creating a classroom never opens the microphone or starts charging.
 */
export function ClassroomEntry() {
  const app = useAppData();
  const shell = useClassroomShell();
  const navigate = useNavigate();
  const invalidate = useInvalidateAccount();
  const [params] = useSearchParams();
  const courses = useCourses({ archived: false });
  const sessions = useClassSessions();
  const [courseId, setCourseId] = useState(params.get('course') ?? '');
  const [title, setTitle] = useState('');
  const [language, setLanguage] = useState<S['ClassSession']['language']>('auto');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const intent = useRef<{ key: string; body: string } | null>(null);
  const pending = useRef<AbortController | null>(null);
  // A sent write may still succeed, but cannot redirect a later visit.
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const catalog = readableCache(courses);
  const rooms = readableCache(sessions);
  const available = useMemo(() => catalog?.items.filter(item => item.archived === false) ?? [], [catalog]);
  const courseName = useMemo(() => new Map(available.map(item => [item.id, item.name])), [available]);
  const recent = useMemo(() => (rooms?.items ?? []).filter(item => item.deleted_at === null)
    .sort((a, b) => (b.started_at ?? b.created_at).localeCompare(a.started_at ?? a.created_at) || b.id.localeCompare(a.id)).slice(0, 8), [rooms]);
  const bound = shell.capture.bound();
  if (bound?.active) return <Navigate to={`/classrooms/${bound.classId}/live`} replace />;

  // Keep the first displayed choice across a refetch. A disappeared or
  // archived selection requires a deliberate replacement, even for deep links.
  if (!courseId && available[0]?.id) setCourseId(available[0].id);
  const selected = courseName.has(courseId) ? courseId : '';
  const trimmed = title.trim();
  const titleError = exceedsLimit(trimmed, 200) ? '课堂标题最多 200 字，请缩短后再创建。'
    : invalidText(trimmed) ? '请移除标题中的无效字符。' : '';
  const ready = app.online && courses.isSuccess && !!selected && !!trimmed && !titleError && !busy;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || pending.current || shell.capture.bound()?.active) return;
    const request = pending.current = new AbortController();
    setBusy(true); setError('');
    try {
      // The operation key belongs to one request body: an identical retry reuses it, a changed one gets a new key.
      const body = { course_id: selected, title: trimmed, language };
      const serialized = JSON.stringify(body);
      if (intent.current?.body !== serialized) intent.current = { key: crypto.randomUUID(), body: serialized };
      const created = await app.api.createClassSession(body, intent.current.key);
      if (typeof created?.id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(created.id)
        || created.course_id !== selected || created.title !== trimmed || created.deleted_at !== null) {
        throw new ApiClientError('invalid_response');
      }
      intent.current = null;
      void invalidate();
      if (!request.signal.aborted && !app.revocation?.isClassRevoked(created.id) && !shell.capture.bound()?.active) {
        navigate(`/classrooms/${created.id}/live`);
      }
    } catch (caught) {
      if (!request.signal.aborted) {
        const uncertain = !isDefinitiveRejection(caught) && !(caught instanceof ApiClientError && caught.kind === 'stale');
        setError(uncertain ? '课堂创建结果尚未确认。请先核对最近课堂，原样重试会沿用本次请求。' : describeError(caught));
        if (uncertain) void sessions.refetch();
      }
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  };

  return <main id="main-content" className={styles.page}>
    <header className={styles.header}><div><p className={styles.eyebrow}>CLASSROOM</p><h1 ref={heading} tabIndex={-1}>课堂</h1><p className={styles.muted}>{import.meta.env.MODE === 'alpha' ? '新建课堂后可以直接写笔记。只有你主动确认并允许使用麦克风后，才会开始本机录音。' : '新建课堂后进入课前准备；只有点击「开始采集」才会开始。'}</p></div></header>
    <DataSourceNote />
    <div className={styles.processingGrid}>
      <section className={styles.panel} aria-labelledby="new-class">
        <h2 id="new-class">新建课堂</h2>
        {courses.isError && <p className={styles.error} role="alert">{describeError(courses.error)} <button type="button" className={styles.buttonGhost} onClick={() => void courses.refetch()}>重新读取课程</button></p>}
        {courses.isPending ? <p role="status" className={styles.muted}>正在读取课程…</p> : available.length === 0 ? !courses.isError && <p>还没有可用的课程。<Link to="/courses/new">先创建一门课程</Link></p>
          : <form className={styles.stack} onSubmit={event => void submit(event)} noValidate>
            <fieldset disabled={busy || !app.online || courses.isError} style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: '.75rem' }}>
              <div className={styles.field}><label htmlFor="class-course">课程</label>
                <select id="class-course" value={selected} onChange={event => setCourseId(event.target.value)}>
                  {!selected && <option value="" disabled>原课程已不可用，请重新选择</option>}
                  {available.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </div>
              <div className={styles.field}><label htmlFor="class-title">课堂标题</label>
                <input id="class-title" value={title} onChange={event => setTitle(event.target.value)} aria-invalid={!!titleError} aria-describedby="class-title-hint" />
                <span id="class-title-hint" role={titleError ? 'alert' : undefined} className={titleError ? styles.error : styles.hint}>{titleError || '例如「第 6 讲 · 特征值」。必填。'}</span></div>
              <div className={styles.field}><label htmlFor="class-language">语言</label><select id="class-language" value={language} onChange={event => setLanguage(event.target.value as S['ClassSession']['language'])}>
                <option value="auto">自动识别</option><option value="zh">中文</option><option value="en">英文</option><option value="mixed">中英混合</option></select></div>
            </fieldset>
            {!app.online && <p className={styles.toneWarning}>离线时不能新建课堂。</p>}
            {error && <p className={styles.error} role="alert">{error}</p>}
            <div className={styles.row}><button type="submit" className={styles.button} disabled={!ready}>{busy ? '正在创建…' : import.meta.env.MODE === 'alpha' ? '创建并进入课堂' : '创建并进入准备'}</button></div>
          </form>}
      </section>
      <section className={styles.panel} aria-labelledby="recent-classes">
        <h2 id="recent-classes">最近课堂</h2>
        {sessions.isError ? <p className={styles.error} role="alert">{describeError(sessions.error)}</p>
          : sessions.isPending ? <p role="status" className={styles.muted}>正在读取最近课堂…</p>
          : recent.length === 0 ? <p className={`${styles.small} ${styles.muted}`}>还没有课堂。</p>
          : <ul className={styles.list}>{recent.map(item => { const target = destination(item); return <li key={item.id} className={styles.listItem}><div><strong>{item.title || '未命名课堂'}</strong><p className={`${styles.small} ${styles.muted}`}>{courseName.get(item.course_id) ?? '课程'} · {(item.started_at ?? item.created_at).slice(0, 10)}</p></div><Link className={styles.buttonGhost} to={target.to}>{target.label}</Link></li>; })}</ul>}
      </section>
    </div>
  </main>;
}
