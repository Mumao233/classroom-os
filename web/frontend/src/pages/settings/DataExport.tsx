import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { downloadBlob } from '../../app/download';
import { ApiClientError } from '../../api/client';
import type { components } from '../../generated/openapi';
import { describeError, readableCache, useAccountQuery, useAllClassSessions, useAllCourses, useAppData, useInvalidateAccount, useMe } from '../../features/data';
import { isDefinitiveRejection } from '../../features/classroom';
import { useRevocationVersion } from '../../features/operations';
import { TASK_STATE_LABEL } from '../../domain/classroom';
import { formatDateTime } from '../../domain/dashboard';
import { Loading, QueryError } from '../common';
import styles from '../pages.module.css';

type S = components['schemas'];
type Scope = S['ExportRequest']['scope'];
const FORMAT: Record<S['ExportRequest']['format'], string> = { zip: 'ZIP（包含图片）', markdown: 'Markdown 文本', json: 'JSON 数据' };

/** Subtitles, review notes and slides of one class, one course or everything, made by the server. */
export function DataExport() {
  const { api, online, revocation } = useAppData();
  const invalidate = useInvalidateAccount();
  const me = useMe();
  // Every course and class can be chosen, however many there are.
  const courses = useAllCourses();
  const classes = useAllClassSessions();
  const tasks = useAccountQuery(['export-tasks'], (client, signal) => client.allTasks(signal));
  const revoked = useRevocationVersion();
  const [scope, setScope] = useState<Scope>('class_session');
  const [chosen, setChosen] = useState<Record<Scope, string>>({ account: '', course: '', class_session: '' });
  const [format, setFormat] = useState<S['ExportRequest']['format']>('zip');
  const [partial, setPartial] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The same request keeps its key until a definitive answer, so a lost reply never makes a second file.
  const pending = useRef<{ key: string; body: string } | null>(null);
  const submitting = useRef(false);

  const catalog = readableCache(courses);
  const rooms = readableCache(classes);
  const options = useMemo(() => scope === 'course' ? (catalog?.items ?? []).map(item => ({ id: item.id, label: item.name }))
    : scope === 'class_session' ? (rooms?.items ?? []).filter(item => item.deleted_at === null)
      .map(item => ({ id: item.id, label: `${item.title || '未命名课堂'} · ${(item.started_at ?? item.created_at).slice(0, 10)}` })) : [],
  [catalog, rooms, scope]);
  const selected = chosen[scope] ? options.find(item => item.id === chosen[scope]) : options[0];
  // The initial selection is a real choice too. A background refresh must
  // never silently substitute the new first item for the one shown before.
  if (!chosen[scope] && selected?.id) setChosen({ ...chosen, [scope]: selected.id });
  const scopeId = scope === 'account' ? readableCache(me)?.id ?? '' : selected?.id ?? '';
  const targets = scope === 'course' ? courses : classes;
  const ready = online && !busy && !!scopeId && !(scope === 'account' ? me.isError : targets.isError)
    && !(scope === 'class_session' && revocation?.isClassRevoked(scopeId));
  const submit = async () => {
    if (!ready || submitting.current || (scope === 'class_session' && revocation?.isClassRevoked(scopeId))) return;
    const body: S['ExportRequest'] = { scope, scope_id: scopeId, format, include_audio: false, allow_missing: partial, confirmed_audio_privacy: false };
    const text = JSON.stringify(body);
    if (pending.current?.body !== text) pending.current = { key: crypto.randomUUID(), body: text };
    submitting.current = true;
    setBusy(true); setError(null); setNotice(null);
    try {
      const task = await api.createExport(body, pending.current.key);
      if (task?.kind !== 'export' || typeof task.id !== 'string' || !task.id) throw new ApiClientError('invalid_response');
      pending.current = null;
      setNotice('已开始生成，完成后可以在下方下载。');
      void invalidate();
    }
    catch (caught) { if (isDefinitiveRejection(caught)) pending.current = null; setError(caught); }
    finally { submitting.current = false; setBusy(false); }
  };
  const [loading, setLoading] = useState<{ asset: string; percent: number } | null>(null);
  const reading = useRef<AbortController | null>(null);
  const release = useRef<(() => void) | null>(null);
  const taskList = readableCache(tasks);
  const exports = useMemo(() => taskList?.items.filter(task => task.kind === 'export') ?? [], [taskList]);
  const allowed = tasks.isSuccess && (!loading || exports.some(task => task.state === 'succeeded' && task.result_id === loading.asset));
  useLayoutEffect(() => () => {
    reading.current?.abort();
    release.current?.();
  }, [online, allowed, revoked]);
  const download = async (assetId: string) => {
    if (!online || !tasks.isSuccess || reading.current) return;
    const own = reading.current = new AbortController();
    setError(null); setLoading({ asset: assetId, percent: 0 });
    try {
      const { blob, name } = await api.exportFile(assetId, own.signal, (received, total) => setLoading({ asset: assetId, percent: Math.floor(received / total * 100) }));
      if (own.signal.aborted) return;
      release.current?.();
      release.current = downloadBlob(blob, name);
    } catch (caught) { if (!own.signal.aborted) setError(caught); }
    finally { if (reading.current === own) { reading.current = null; setLoading(null); } }
  };
  return <section className={styles.panel} aria-labelledby="export-title" data-testid="data-export">
    <h2 id="export-title">导出学习资料</h2>
    <p className={`${styles.small} ${styles.muted}`}>导出文件包含字幕和复习笔记，ZIP 另含课件图片。不包含录音、课堂标记和 AI 问答。文件由服务器生成，保留一段时间后自动删除。</p>
    <div className={styles.form}>
      <div className={styles.field}><label htmlFor="export-scope">范围</label><select id="export-scope" value={scope} onChange={event => setScope(event.target.value as Scope)}>
        <option value="class_session">一节课堂</option><option value="course">一门课程</option><option value="account">全部资料</option></select></div>
      {scope !== 'account' && <div className={styles.field}><label htmlFor="export-target">{scope === 'course' ? '课程' : '课堂'}</label>
        <select id="export-target" value={scopeId} disabled={options.length === 0} onChange={event => setChosen({ ...chosen, [scope]: event.target.value })}>
          {!selected && <option value="" disabled>{targets.isPending ? '正在读取…' : targets.isError ? '暂时无法读取' : options.length ? '原选择已不可用，请重新选择' : '没有可导出的内容'}</option>}
          {options.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select></div>}
      <div className={styles.field}><label htmlFor="export-format">格式</label><select id="export-format" value={format} onChange={event => setFormat(event.target.value as S['ExportRequest']['format'])}>{Object.entries(FORMAT).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
      <label className={styles.row}><input type="checkbox" checked={partial} onChange={event => setPartial(event.target.checked)} /><span>部分内容已不可用时，仍导出其余内容</span></label>
      <div className={styles.row}><button type="button" className={styles.button} disabled={!ready} onClick={() => void submit()}>{busy ? '正在提交…' : '生成导出文件'}</button></div>
      {notice && <p role="status" className={styles.small}>{notice}</p>}
      {error !== null && <p role="alert" className={styles.error}>{describeError(error)}</p>}
    </div>
    <h3>导出记录</h3>
    {tasks.isPending ? <Loading label="正在读取导出记录…" /> : tasks.isError ? <QueryError error={tasks.error} retry={() => void tasks.refetch()} />
      : exports.length === 0 ? <p className={styles.muted}>还没有导出。</p>
        : <ul className={styles.list}>{exports.map(task => <li key={task.id} className={styles.listItem} data-state={task.state}>
          <div><strong>{TASK_STATE_LABEL[task.state]}</strong><p>{formatDateTime(task.created_at)}</p></div>
          {task.state === 'succeeded' && task.result_id && <button type="button" className={styles.buttonSecondary} disabled={!online || loading !== null} onClick={() => void download(task.result_id!)}>{loading?.asset === task.result_id ? `正在下载 ${loading.percent}%` : '下载'}</button>}
        </li>)}</ul>}
  </section>;
}
