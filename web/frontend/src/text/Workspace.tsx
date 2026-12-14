import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { IconBook2, IconCheck, IconFileText, IconNotebook, IconPlus, IconRefresh } from '@tabler/icons-react';
import { AuthError } from '../api/auth-client';
import { Button, Input } from '../ui';
import type { Group, Notebook, Page, Selection, Session } from './api';
import s from './text.module.css';

type Props = {
  book: Notebook;
  session: Session;
  close: () => void;
  dirty: RefObject<boolean>;
  writing: RefObject<boolean>;
  locked: boolean;
  onEdit: () => void;
};
const fields = {
  semester: { name: '学期', label: '学期名称', max: 100, placeholder: '例如 2026 秋季' },
  course: { name: '课程', label: '课程名称', max: 160, placeholder: '例如 微观经济学' },
  lesson: { name: '课堂', label: '课堂标题', max: 200, placeholder: '例如 第 1 讲 · 供给与需求' },
};
type Action = { kind: 'read' | 'create' | 'save'; request: () => Promise<Page> };

export function Workspace({ book, session, close, dirty, writing, locked, onEdit }: Props) {
  const [page, setPage] = useState<Page>();
  const [group, setGroup] = useState<Group>();
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<Action['kind']>();
  const [pending, setPending] = useState<Action>();
  const [conflict, setConflict] = useState(false);
  const [offline, setOffline] = useState(false);
  const version = useRef(0);
  const invalidate = useCallback(() => { version.current++; }, []);
  const modified = title !== (page?.note?.title ?? '') || body !== (page?.content?.body_markdown ?? '');
  const blocked = locked || !!pending || !!busy;

  const show = useCallback((next: Page) => {
    setPage(next);
    setTitle(next.note?.title ?? '');
    setBody(next.content?.body_markdown ?? '');
    setGroup(undefined);
    setName('');
    setError('');
    setPending(undefined);
    setConflict(false);
    setOffline(false);
    dirty.current = false;
  }, [dirty]);

  const run = useCallback(async (action: Action, replay = false) => {
    if (writing.current) return;
    const attempt = ++version.current;
    writing.current = action.kind !== 'read';
    setBusy(action.kind);
    setError('');
    try {
      const next = await action.request();
      if (attempt === version.current) show(next);
    } catch (cause) {
      if (attempt !== version.current) return;
      const status = cause instanceof AuthError ? cause.status : 0;
      if ((cause instanceof AuthError && ['STALE_ACCOUNT', 'AUTH_CONTEXT_EXPIRED'].includes(cause.code))
          || status === 401 || status === 403) { close(); return; }
      if (action.kind === 'save' && status === 409 && cause instanceof AuthError && cause.code === 'REVISION_CONFLICT') {
        setPending(undefined);
        setConflict(true);
        setError('这篇笔记已有新版本。本页仍保留你的修改，可以另存一篇，或重新读取最新版本。');
      } else if (action.kind !== 'read' && (replay || !status || status >= 500
          || (cause instanceof AuthError && cause.code === 'RESULT_UNKNOWN'))) {
        // Retry the identical operation with its original idempotency key.
        // Rejection of a later attempt (e.g. an ingress 429) cannot rule out
        // a committed first request. Keep its original key and draft.
        setPending(action);
        setError(status === 429 ? '请求过于频繁，原提交尚未确认。请稍后再核对。'
          : '还没确认保存结果。恢复连接后可核对原提交，避免重复创建。');
      } else {
        setPending(undefined);
        setError(status === 422 ? '请检查输入内容和长度。' : status === 429 ? '操作过于频繁，请稍后再试。'
          : status === 404 || status === 410 ? '记录已不可用，请刷新目录。' : '读取或提交失败，请稍后重试。');
      }
    } finally {
      if (attempt === version.current) { setBusy(undefined); writing.current = false; }
    }
  }, [close, show, writing]);

  useEffect(() => {
    void run({ kind: 'read', request: () => book.load() });
    return () => { invalidate(); writing.current = false; };
  }, [book, run, writing, invalidate]);

  function leave() {
    if (blocked || writing.current) return false;
    if (dirty.current && !window.confirm('笔记还没保存，确定放弃这次修改吗？')) return false;
    onEdit();
    return true;
  }

  function refresh() {
    if (leave()) void run({ kind: 'read', request: () => book.load() });
  }

  function edit(nextTitle: string, nextBody: string, input: Event) {
    setTitle(nextTitle);
    setBody(nextBody);
    dirty.current = nextTitle !== (page?.note?.title ?? '') || nextBody !== (page?.content?.body_markdown ?? '');
    onEdit();
    const attempt = version.current;
    void book.onInput(session, input).then(checked => {
      if (checked && attempt === version.current) setOffline(false);
    }, cause => {
      if (attempt !== version.current) return;
      if (cause instanceof AuthError && (cause.status === 401 || cause.status === 403 || cause.code === 'STALE_ACCOUNT')) close();
      else setOffline(true);
    });
  }

  async function save(copy = false) {
    if (!page || blocked || !modified || !title.trim() || !body.trim() || (conflict && !copy)) return;
    const target = copy ? { ...page, note: undefined, content: undefined } : page;
    const heading = copy ? title.trim().slice(0, 195) + '（副本）' : title.trim();
    const key = crypto.randomUUID();
    const draft = crypto.randomUUID();
    onEdit();
    await run({ kind: 'save', request: () => book.save(target, heading, body, key, draft) });
  }

  const warning = error && <div className={s.alert} role="alert">
    <span>{error}</span>
    {pending && <Button variant="secondary" disabled={locked || !!busy} onClick={() => void run(pending, true)}>核对原提交</Button>}
    {conflict && <>
      <Button disabled={blocked || !body.trim()} onClick={() => void save(true)}>另存为副本</Button>
      <Button disabled={blocked} variant="secondary" onClick={refresh}>读取最新版本</Button>
    </>}
  </div>;

  if (!page) return <main className={s.center}>{busy ? <p role="status">正在读取课程…</p>
    : <div>{warning}<Button onClick={refresh} disabled={locked}>重新读取</Button></div>}</main>;

  const { semester, course, lesson, note, catalog } = page;
  const courses = catalog.courses.filter(item => item.semester_id === semester?.id);
  const lessons = catalog.lessons.filter(item => item.course_id === course?.id);
  const notes = catalog.notes.filter(item => item.class_session_id === lesson?.id);
  const select = (id: Selection) => {
    if (leave()) void run({ kind: 'read', request: () => book.open(catalog, id) });
  };

  function add(kind: Group) {
    const field = fields[kind];
    if (kind !== group) return <Button className={s.add} variant="ghost" disabled={blocked || !!group}
      onClick={() => {
        if (!page || !leave()) return;
        show(page);
        setGroup(kind);
      }}><IconPlus aria-hidden size={18} />新建{field.name}</Button>;
    return <form className={s.addForm} onSubmit={event => {
      event.preventDefault();
      if (!page || blocked || !name.trim()) return;
      const key = crypto.randomUUID();
      void run({ kind: 'create', request: () => book.create(page, kind, name.trim(), key) });
    }}>
      <Input autoFocus label={field.label} value={name} onChange={event => setName(event.target.value)}
        disabled={blocked} maxLength={field.max} required autoComplete="off" placeholder={field.placeholder} />
      <div className={s.actions}>
        <Button type="submit" disabled={blocked || !name.trim()}>创建</Button>
        <Button disabled={blocked} variant="ghost" onClick={() => { setName(''); setGroup(undefined); setError(''); }}>取消</Button>
      </div>
    </form>;
  }

  return <main className={s.workspace} aria-busy={!!busy}>
    {warning}
    <nav className={s.sidebar} aria-label="我的课程">
      <div className={s.row}>
        <h2>我的课程</h2>
        <Button variant="ghost" aria-label="刷新目录" disabled={blocked || !!group} onClick={refresh}><IconRefresh aria-hidden size={19} /></Button>
      </div>
      {semester && <select aria-label="选择学期" disabled={blocked || !!group} value={semester.id}
        onChange={event => select({ semester: event.target.value })}>
        {catalog.semesters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>}
      {add('semester')}
      {semester && <div className={s.section}>
        <h3>课程</h3>
        {courses.map(item => <button className={s.entry} key={item.id} aria-current={item.id === course?.id} disabled={blocked || !!group}
          onClick={() => select({ semester: semester.id, course: item.id })}>
          <IconBook2 size={18} aria-hidden /><span>{item.name}</span>
        </button>)}
        {add('course')}
      </div>}
      {course && <div className={s.section}>
        <h3>课堂</h3>
        {lessons.map(item => <button className={s.entry} key={item.id} aria-current={item.id === lesson?.id} disabled={blocked || !!group}
          onClick={() => select({ semester: semester?.id, course: course.id, lesson: item.id })}>
          <IconNotebook size={18} aria-hidden /><span>{item.title}</span>
        </button>)}
        {add('lesson')}
      </div>}
    </nav>
    {!lesson ? <section className={s.empty}>
      <IconNotebook size={58} stroke={1.35} aria-hidden />
      <h1>{!semester ? '开始整理第一学期' : !course ? '把课程加到这个学期' : '新建课堂，写下第一篇笔记'}</h1>
      <p>{!semester ? '先新建学期，再按课程和课堂整理笔记。' : !course ? '新建课程后，可以为每次上课单独记录笔记。' : '课堂标题可以用日期、讲次或今天的主题。'}</p>
    </section> : <section className={s.editor}>
      <span className={s.trail}>{semester?.name} / {course?.name}</span>
      <h1>{lesson.title}</h1>
      <div className={s.row}>
        {notes.length ? <select aria-label="选择笔记" disabled={blocked || !!group} value={note?.id ?? ''}
          onChange={event => select({ semester: semester?.id, course: course?.id, lesson: lesson.id, note: event.target.value })}>
          {!note && <option value="">新笔记</option>}
          {notes.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select> : <span className={s.trail}>本堂课的第一篇笔记</span>}
        <Button disabled={blocked || !!group || !note} variant="ghost" onClick={() => {
          if (leave()) show({ ...page, note: undefined, content: undefined });
        }}><IconPlus aria-hidden size={18} />新建笔记</Button>
      </div>
      <form className={s.note} onSubmit={event => { event.preventDefault(); void save(); }}
        onKeyDown={event => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault();
            if (!group) void save();
          }
        }}>
        <input aria-label="笔记标题" placeholder="笔记标题" type="text" value={title} maxLength={200} autoComplete="off"
          readOnly={!!note || blocked || !!group} required onChange={event => edit(event.target.value, body, event.nativeEvent)} />
        <textarea aria-label="笔记正文" placeholder="写下课堂重点、例题或待解的问题…" value={body} maxLength={120000}
          readOnly={blocked || !!group} autoComplete="off" spellCheck={false} required onChange={event => edit(title, event.target.value, event.nativeEvent)} />
        {modified && <p className={s.reminder} role="status">
          {offline && '暂时无法确认登录状态。'}
          {session.user.role === 'admin' && '管理员闲置 15 分钟或登录满 8 小时会退出。'}
          请及时保存（Ctrl / ⌘ + S），退出或切换账号会清除未保存的内容。
        </p>}
        <div className={s.row}>
          <div className={s.status} role="status">
            {!modified && (note ? <IconCheck aria-hidden size={17} /> : <IconFileText aria-hidden size={17} />)}
            <span>{busy === 'save' ? '正在保存…' : modified ? '有未保存的修改' : note ? '已保存' : '尚未保存'}</span>
            <span>{body.length.toLocaleString('zh-CN')} 字符</span>
          </div>
          <div className={s.actions}>
            {modified && <Button variant="ghost" disabled={blocked} onClick={() => { if (leave()) show(page); }}>取消修改</Button>}
            <Button type="submit" disabled={blocked || !!group || !modified || !title.trim() || !body.trim() || conflict}>保存笔记</Button>
          </div>
        </div>
      </form>
    </section>}
  </main>;
}
