import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { downloadBlob } from '../../app/download';
import { formatDateTime } from '../../domain/dashboard';
import { titleProblem } from '../../domain/personal-note';
import { codePointLength } from '../../domain/text-limits';
import { isDefinitiveRejection, useClassroomShell, useDraft } from '../../features/classroom';
import { describeError, useAccountQuery, useAllClassSessions, useAllCourses, useAppData, useInvalidateAccount } from '../../features/data';
import { useRevocationVersion } from '../../features/operations';
import { useReviewLibrary } from '../../features/review';
import { Dialog } from '../../ui';
import { Loading, QueryError } from '../common';
import { createNote, destination, noteFile, readTextNote, sameTarget, TransferError, verifyTarget,
  type Destination, type ImportIntent, type Part } from './note-transfer';
import styles from '../pages.module.css';

const explain = (e: unknown) => e instanceof TransferError ? e.message : describeError(e);
const label = (room: Destination) => [room.name, room.title || '未命名课堂', formatDateTime(room.created), room.id.slice(-6)].join(' · ');
const SCOPE = 'settings/data';
const FIELD = 'note-import';
type Draft = { id: string; title: string; text: string; intent?: ImportIntent; busy?: boolean; error?: string; created?: string };
const empty = (id = ''): Draft => ({ id, title: '', text: '' });

/** Keep at most one import in this signed-in tab's draft inventory, including an unanswered POST.
 * A later visit cannot edit an ambiguous request, choose a different target for it or mint a fresh key. */
export function NoteTransfer() {
  const { api, online, revocation } = useAppData();
  const { drafts } = useClassroomShell();
  const [raw, write] = useDraft(SCOPE, FIELD);
  const draft = useMemo<Draft>(() => raw ? JSON.parse(raw) : empty(), [raw]);
  const textLength = useMemo(() => codePointLength(draft.text), [draft.text]);
  const titleError = titleProblem(draft.title);
  const save = (next: Draft) => {
    const snapshot = JSON.stringify(next);
    write(snapshot, next.text || next.title ? FIELD : undefined);
    return snapshot;
  };
  const invalidate = useInvalidateAccount();
  const courses = useAllCourses();
  const rooms = useAllClassSessions();
  const available = !courses.isError && !rooms.isError && courses.data && rooms.data;
  const choices = useMemo(() => {
    const byId = new Map(courses.data?.items.map(course => [course.id, course]));
    return rooms.data?.items.flatMap(room => {
      const course = byId.get(room.course_id);
      if (!course || room.deleted_at !== null) return [];
      const item = destination(room, course);
      return [{ item, option: <option key={item.id} value={item.id}>{label(item)}</option> }];
    }) ?? [];
  }, [courses.data, rooms.data]);
  // Labels depend on the list data. Eligibility can change independently.
  useRevocationVersion();
  const options = available ? choices.filter(({ item }) => !revocation?.isClassRevoked(item.id)) : [];
  const target = options.find(({ item }) => item.id === draft.id)?.item;
  const [reading, setReading] = useState(false);
  const [confirm, setConfirm] = useState<{ snapshot: string; target: Destination } | 'clear' | null>(null);
  const operation = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => operation.current?.abort(), []);
  const locked = reading || draft.busy || !!draft.intent;
  const matches = target && (!draft.intent || sameTarget(draft.intent.target, target));
  const ready = !!(online && !reading && !draft.busy && matches && !titleError && draft.title.trim() && draft.text);

  const read = async (file: File) => {
    if (locked || !online || !target || draft.text || drafts.get(SCOPE, FIELD) !== raw) return;
    operation.current?.abort();
    const controller = operation.current = new AbortController();
    // Reading a local file can outlive the selection or a cleared draft.
    const current = () => !controller.signal.aborted && drafts.get(SCOPE, FIELD) === raw
      && !revocation?.isClassRevoked(target.id);
    setReading(true);
    try {
      const text = await readTextNote(file);
      if (current()) save({ ...empty(draft.id), title: draft.title, text });
    } catch (error) {
      if (current()) save({ ...empty(draft.id), title: draft.title, error: explain(error) });
    } finally { if (!controller.signal.aborted) setReading(false); }
  };

  const commit = async () => {
    if (!confirm || confirm === 'clear' || !ready || !target || !sameTarget(confirm.target, target)
      || confirm.snapshot !== raw || drafts.get(SCOPE, FIELD) !== raw) return;
    setConfirm(null);
    const intent = draft.intent ?? { target, key: crypto.randomUUID() };
    const frozen = save({ ...draft, intent, busy: true, error: undefined });
    const current = () => drafts.get(SCOPE, FIELD) === frozen;
    const controller = operation.current = new AbortController();
    let sent = false;
    try {
      await verifyTarget(api, intent.target, controller.signal);
      if (controller.signal.aborted || revocation?.isClassRevoked(target.id) || !current()) {
        throw new TransferError('导入已中止，预览仍保留。');
      }
      sent = true;
      const created = await createNote(api, intent, draft.title.trim(), draft.text);
      if (current()) save({ ...empty(draft.id), created });
      void invalidate();
    } catch (error) {
      if (!current()) return;
      // After one uncertain attempt, even a refusal of its replay cannot disprove the first commit.
      const unclear = draft.intent || (sent && !isDefinitiveRejection(error));
      save({ ...draft, intent: unclear ? intent : undefined, busy: false,
        error: unclear ? '尚未确认是否已保存。可核对原课堂，或用原请求重试。刷新或退出会丢失重试记录。'
          : controller.signal.aborted ? '提交前已取消，预览仍保留。' : explain(error) });
      if (!sent && !controller.signal.aborted) void invalidate();
    }
  };

  return <>
    <section className={styles.panel} aria-labelledby="transfer-target">
      <h2 id="transfer-target">选择课堂</h2>
      <p className={styles.small}>每次处理一篇个人笔记。整包迁移暂未开放，本机录音请在原课堂下载。</p>
      {courses.isError || rooms.isError ? <QueryError error={courses.error || rooms.error} retry={() => void invalidate()}/>
        : !available ? <Loading label="正在读取课堂…"/> : !options.length ? <Link to="/classrooms">先创建一节课堂</Link> :
          <div className={styles.field}>
            <label htmlFor="transfer-classroom">导入或导出的课堂</label>
            <select id="transfer-classroom" disabled={locked} value={target?.id ?? ''}
              onChange={event => save({ ...draft, id: event.target.value, error: undefined, created: undefined })}>
              <option value="">请选择课堂</option>
              {options.map(({ option }) => option)}
            </select>
          </div>}
    </section>

    <section className={styles.panel} aria-labelledby="import-heading">
      <h2 id="import-heading">导入笔记</h2>
      <p className={styles.small}>选择 UTF-8 编码的 TXT 或 Markdown 文件，最多 12 万字。先在本机预览，确认后保存为新笔记，原有笔记不变。</p>
      <div className={styles.form}>
        {!draft.text && <div className={styles.field}>
          <label htmlFor="note-file">本地文件</label>
          <input id="note-file" type="file" accept=".txt,.md,.markdown" disabled={locked || !target || !online}
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void read(file);
            }}/>
        </div>}
        {reading && <p role="status">正在读取本地文件…</p>}
        {draft.text && <>
          <div className={styles.field}>
            <label htmlFor="import-title">新笔记标题</label>
            <input id="import-title" value={draft.title} aria-invalid={!!titleError} disabled={locked} autoComplete="off"
              onChange={event => save({ ...draft, title: event.target.value, error: undefined })}/>
            {titleError && <span role="alert" className={styles.error}>{titleError}</span>}
          </div>
          <div className={styles.field}>
            <strong>原文预览 · {textLength} 字</strong>
            <pre className={styles.banner} data-testid="note-preview" tabIndex={0}
              style={{ display: 'block', whiteSpace: 'pre-wrap', maxHeight: '16rem', minWidth: 0, margin: 0, overflow: 'auto' }}>{draft.text}</pre>
          </div>
          <div className={styles.row}>
            <button type="button" className={styles.button} disabled={!ready} onClick={() => target && setConfirm({ target, snapshot: raw })}>
              {draft.busy ? '正在提交…' : draft.intent ? '核对原请求' : '核对导入'}
            </button>
            <button type="button" className={styles.buttonSecondary} disabled={draft.busy} onClick={() => setConfirm('clear')}>
              {draft.intent ? '结束核对' : '清除预览'}
            </button>
          </div>
        </>}
        {draft.error && <p role="alert" className={styles.error}>{draft.error}</p>}
        {draft.created && <p role="status">已保存为新笔记。<Link to={'/review/items/' + draft.created}>打开新笔记</Link></p>}
      </div>
      {confirm && confirm !== 'clear' && <Dialog open title="确认导入笔记" onOpenChange={open => { if (!open) setConfirm(null); }}
        description="只将标题和正文保存到指定课堂。文件名、附件和录音不会上传。">
        <p className={styles.wrap}>课堂 {label(confirm.target)}</p>
        <p className={styles.wrap}>标题 {draft.title.trim()}（{textLength} 字）</p>
        {(!target || !sameTarget(confirm.target, target)) && <p role="alert">课堂已变化，请取消后重新核对。</p>}
        <div className={styles.row}>
          <button type="button" className={styles.buttonSecondary} onClick={() => setConfirm(null)}>取消</button>
          <button type="button" className={styles.button} disabled={!ready || !target || confirm.snapshot !== raw || !sameTarget(confirm.target, target)}
            onClick={() => void commit()}>{draft.intent ? '使用原请求重试' : '确认导入为新笔记'}</button>
        </div>
      </Dialog>}
      {confirm === 'clear' && <Dialog open title={draft.intent ? '结束这次核对？' : '清除导入预览？'}
        description={draft.intent ? '请先检查原课堂。清除后无法再用原请求重试，再次导入可能生成重复笔记。已保存的笔记不受影响。'
          : '将清除本页暂存的标题和原文，本机文件不受影响。'} onOpenChange={open => { if (!open) setConfirm(null); }}>
        <div className={styles.row}>
          <button type="button" className={styles.buttonSecondary} onClick={() => setConfirm(null)}>取消</button>
          <button type="button" className={styles.buttonDanger} onClick={() => { save(empty(draft.id)); setConfirm(null); }}>
            {draft.intent ? '已核对，清除重试记录' : '确认清除'}
          </button>
        </div>
      </Dialog>}
    </section>
    {target && <NoteExport key={target.id} classId={target.id}/>}
  </>;
}

const NoteExport = memo(function NoteExport({ classId }: { classId: string }) {
  const list = useReviewLibrary({ class_session_id: classId, kind: 'note' });
  const [id, setId] = useState('');
  const notes = list.data?.items.filter(item => item.kind === 'note' && item.class_session_id === classId && item.source_status !== 'unavailable') ?? [];
  const note = notes.find(item => item.id === id);
  return <section className={styles.panel} aria-labelledby="download-heading">
    <h2 id="download-heading">导出笔记</h2>
    <p className={styles.small}>下载所选版本的正文原文，备注可单独下载。文件为未加密的 UTF-8 文本，请妥善保管。</p>
    {list.isError ? <QueryError error={list.error} retry={() => void list.refetch()}/> : list.isPending ? <Loading label="正在读取笔记…"/>
      : !notes.length ? <p className={styles.muted}>本课堂还没有可导出的个人笔记。</p> :
        <div className={styles.form}>
          <div className={styles.field}>
            <label htmlFor="export-note">个人笔记</label>
            <select id="export-note" value={note?.id ?? ''} onChange={event => setId(event.target.value)}>
              <option value="">请选择笔记</option>
              {notes.map(item => <option key={item.id} value={item.id}>{item.title || '未命名'} · {formatDateTime(item.created_at)} · {item.id.slice(-6)}</option>)}
            </select>
          </div>
          {note && <VersionExport key={note.id} note={note}/>}
        </div>}
  </section>;
});

function VersionExport({ note }: { note: Parameters<typeof noteFile>[2] }) {
  const { api, online, revocation } = useAppData();
  const list = useAccountQuery(['review-revisions', note.id], (client, signal) => client.reviewRevisions(note.id, signal));
  const [versionId, setVersionId] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  const release = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => { controller.current?.abort(); release.current?.(); }, [versionId, online, list.isError, note.title]);
  if (list.isPending) return <Loading label="正在读取版本…"/>;
  if (list.isError) return <QueryError error={list.error} retry={() => void list.refetch()}/>;
  const versions = list.data.items.filter(entry => entry.kind === 'personal' && entry.document_id === note.id);
  const version = versions.find(entry => entry.id === versionId);
  const download = async (part: Part) => {
    if (!online || !version || busy) return;
    const request = controller.current = new AbortController();
    setError(''); setStatus(''); setBusy(true);
    try {
      const { name, blob } = await noteFile(api, note.class_session_id, note, version, part, request.signal);
      if (request.signal.aborted || revocation?.isClassRevoked(note.class_session_id)) return;
      release.current?.();
      release.current = downloadBlob(blob, name);
      setStatus('已请求下载，请在设备上核对文件。');
    } catch (caught) { if (!request.signal.aborted) setError(explain(caught)); }
    finally { if (controller.current === request) setBusy(false); }
  };
  return <>
    <div className={styles.field}>
      <label htmlFor="export-revision">保存版本</label>
      <select id="export-revision" disabled={busy} value={version?.id ?? ''}
        onChange={event => { setVersionId(event.target.value); setError(''); setStatus(''); }}>
        <option value="">请选择版本</option>
        {versions.map(entry => <option key={entry.id} value={entry.id}>第 {entry.revision} 版 · {formatDateTime(entry.created_at)}</option>)}
      </select>
    </div>
    <div className={styles.row}>
      <button type="button" className={styles.button} disabled={!online || !version || busy} onClick={() => void download('md')}>下载 Markdown</button>
      <button type="button" className={styles.buttonSecondary} disabled={!online || !version || busy} onClick={() => void download('txt')}>下载 TXT</button>
      {version?.personal_note && <button type="button" className={styles.buttonSecondary} disabled={!online || busy} onClick={() => void download('annotation')}>下载备注</button>}
    </div>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {status && <p role="status">{status}</p>}
  </>;
}
