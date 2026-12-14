import { Link, useParams } from 'react-router';
import { formatDateTime } from '../domain/dashboard';
import { formatYuan, TASK_LABEL, TASK_STATE_LABEL } from '../domain/classroom';
import { useAccountQuery } from '../features/data';
import { Empty, Loading, PageHeading, QueryError } from './common';
import shell from '../app/Shell.module.css';
import styles from './pages.module.css';

/** Private deployment: list only server-recorded tasks. A local recording
 * creates no server task and has no server completion or billing state. */
export function TaskHistory() {
  const { classId } = useParams();
  const tasks = useAccountQuery(['tasks', classId ?? 'all'], (api, signal) =>
    classId ? api.tasks(classId, signal) : api.allTasks(signal));
  return <main id="main-content" className={shell.page}>
    <PageHeading title={classId ? '课后处理' : '任务记录'} focusKey={classId ?? 'tasks'}
      actions={classId ? <Link className={styles.buttonSecondary} to={`/classrooms/${classId}/review`}>课堂笔记</Link> :
        <Link className={styles.buttonSecondary} to="/dashboard">返回首页</Link>}/>
    <section className={styles.panel}>
      {tasks.isError ? <QueryError error={tasks.error} retry={() => void tasks.refetch()}/> :
        tasks.isPending ? <Loading label="正在读取任务…"/> :
          !tasks.data.items.length ? <Empty title="暂无处理任务" description="本机录音不会上传，也不会产生云端任务。"/> :
          <ul className={styles.list}>{tasks.data.items.map(task => <li className={styles.listItem} key={task.id}>
            <div><strong>{TASK_LABEL[task.kind]}</strong><p>{formatDateTime(task.updated_at)} · {TASK_STATE_LABEL[task.state]}</p>
              {task.settled_cost_microyuan !== null && <p>已结算 {formatYuan(task.settled_cost_microyuan)}</p>}
            </div>
            {task.class_session_id && <Link to={`/classrooms/${task.class_session_id}/record`}>课堂记录</Link>}
          </li>)}</ul>}
    </section>
  </main>;
}
