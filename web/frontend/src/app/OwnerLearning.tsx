import { useEffect } from 'react';
import { IconBooks, IconCards, IconChalkboard } from '@tabler/icons-react';
import { formatDate, recentSessions } from '../domain/dashboard';
import { kindLabel } from '../domain/review';
import { useClassSessions, useCourses, useMe, useReviewDocuments } from '../features/data';
import { Badge, Empty, Loading, PageHeading, QueryError } from '../pages/common';
import styles from '../pages/pages.module.css';
import shell from './Shell.module.css';
import type { WorkspaceHost } from './Workspace';

/** Only request lists after /me confirms the session's administrator. */
export function OwnerLearning({ session, onVerify }: Pick<WorkspaceHost, 'session' | 'onVerify'>) {
  const me = useMe();
  const mismatch = me.data !== undefined && me.data.id !== session.user.id;
  useEffect(() => { if (mismatch) onVerify(); }, [mismatch, onVerify]);
  return <main id="main-content" className={shell.page} data-testid="owner-learning">
    <PageHeading title="我的学习" eyebrow="仅本人预览 · 只读" detail="可查看课程、近期课堂和复习资料列表。录音和编辑尚未开放。"/>
    {me.isError ? <QueryError error={me.error} retry={() => void me.refetch()}/>
      : !me.data || mismatch ? <Loading label="正在核对当前账号…"/>
      : session.user.role !== 'admin' || !session.user.mfa_enabled || me.data.role !== 'admin' || !me.data.mfa_enabled
        ? <p role="alert">无法确认管理员身份，请退出后重新登录。</p>
        : <LearningLists/>}
  </main>;
}

function LearningLists() {
  const current = useCourses();
  const archived = useCourses({ archived: true });
  const sessions = useClassSessions();
  const documents = useReviewDocuments();
  const queries = [current, archived, sessions, documents];
  const failed = queries.find(query => query.isError);
  if (failed) return <QueryError error={failed.error} retry={() => queries.forEach(query => void query.refetch())}/>;
  if (!current.data || !archived.data || !sessions.data || !documents.data) return <Loading label="正在读取学习记录…"/>;
  const courses = [...current.data.items, ...archived.data.items];
  const recent = recentSessions(sessions.data.items, courses);
  return <div className={styles.stack}>
    <section className={styles.panel}>
      <div className={styles.sectionHead}><h2><IconBooks size={18} aria-hidden="true"/>课程</h2></div>
      {courses.length ? <ul className={styles.list}>{courses.map(course => <li key={course.id} className={styles.listItem}>
        <div><strong>{course.name}</strong><p>{course.class_session_count} 节课堂</p></div>{course.archived && <Badge>已归档</Badge>}
      </li>)}</ul> : <Empty title="还没有课程记录" description="这个账号目前没有课程。预览期间不能新建课程。"/>}
    </section>
    <div className={styles.lowerGrid}>
      <section className={styles.panel}>
        <div className={styles.sectionHead}><h2><IconChalkboard size={18} aria-hidden="true"/>最近课堂</h2></div>
        {recent.length ? <ul className={styles.list}>{recent.map(item => <li key={item.id} className={styles.listItem}>
          <div><strong>{item.title || '未命名课堂'}</strong><p>{formatDate(item.started_at ?? item.created_at)}</p></div>
        </li>)}</ul> : <p className={styles.muted}>暂无课堂记录</p>}
      </section>
      <section className={styles.panel}>
        <div className={styles.sectionHead}><h2><IconCards size={18} aria-hidden="true"/>复习资料</h2></div>
        {documents.data.items.length ? <ul className={styles.list}>{documents.data.items.map(item => <li key={item.id} className={styles.listItem}>
          <div><strong>{item.title || '未命名资料'}</strong><p>{kindLabel[item.kind]}</p></div>
        </li>)}</ul> : <p className={styles.muted}>暂无复习资料</p>}
      </section>
    </div>
    {queries.some(query => query.data?.next_cursor) && <p className={styles.muted}>当前预览仅显示各列表的第一页。</p>}
  </div>;
}
