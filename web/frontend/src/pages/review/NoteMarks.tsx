import { useState } from 'react';
import { Link } from 'react-router';
import { ApiClientError } from '../../api/client';
import type { components } from '../../generated/openapi';
import type { Doc, Revision } from '../../domain/review';
import { isDefinitiveRejection, textDigest, useClassroomShell, useDraft } from '../../features/classroom';
import { describeError, isConflict, useAppData, useInvalidateAccount } from '../../features/data';
import pages from '../pages.module.css';
import styles from './review.module.css';

type Mark = components['schemas']['Mark'];
type Intent<T> = {
  value: T;
  base: number;
  key: string;
  state: 'editing' | 'sending' | 'retry' | 'conflict';
};

// The shell owns this in-memory store for exactly one account session. Writing
// the edit group also registers unfinished changes with the existing exit guard.
// A retry is immutable even when navigation remounts this component.
function usePageEdit<T>(room: string, field: string, base: number, send: (intent: Intent<T>) => Promise<unknown>) {
  const { online } = useAppData();
  const { drafts } = useClassroomShell();
  const [raw, write] = useDraft(room, field);
  const invalidate = useInvalidateAccount();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const draft = raw ? JSON.parse(raw) as Intent<T> : null;
  const sending = draft?.state === 'sending';
  const retry = draft?.state === 'retry';
  const conflict = draft && !retry && !sending && (draft.state === 'conflict' || draft.base !== base);
  const current = () => drafts.get(room, field) === raw;
  const put = (next: Intent<T>) => write(JSON.stringify(next), field);
  const edit = (value: T) => {
    if (!online || sending || retry || !current()) return;
    setError(''); setSaved(false);
    put(draft ? { ...draft, value } : { value, key: crypto.randomUUID(), base, state: 'editing' });
  };
  const discard = () => {
    if (sending || !current()) return;
    write(''); setOpen(false); setError(''); setSaved(false);
  };
  const save = async () => {
    if (!draft || !online || sending || conflict || !current()) return;
    const sent = JSON.stringify({ ...draft, state: 'sending' });
    write(sent, field);
    setError('');
    try {
      await send(draft);
    } catch (reason) {
      if (drafts.get(room, field) !== sent) return;
      if (isDefinitiveRejection(reason)) {
        put({ ...draft, key: crypto.randomUUID(), state: isConflict(reason) ? 'conflict' : 'editing' });
        void invalidate();
      } else put({ ...draft, state: 'retry' });
      setError(describeError(reason));
      return;
    }
    // No stale response may clear newer text or recreate a signed-out draft.
    if (drafts.get(room, field) === sent) {
      write(''); setOpen(false); setSaved(true);
      void invalidate();
    }
  };
  const actions = (label: string, valid = true) => <>
    {conflict && <div role="alert" className={pages.warning}>
      内容已更新，草稿仍保留。请核对当前内容后再决定是否继续。
      {base !== draft.base ? <button type="button" className={pages.buttonSecondary} disabled={!online}
        onClick={() => {
          if (current()) { put({ ...draft, base, key: crypto.randomUUID(), state: 'editing' }); setError(''); }
        }}>基于最新版本继续编辑</button>
        : <button type="button" className={pages.buttonSecondary} disabled={!online} onClick={() => void invalidate()}>重新读取</button>}
    </div>}
    {retry && <p role="alert" className={pages.warning}>提交结果尚未确认。重试会核对原来的请求，放弃草稿不会撤销已提交的内容。</p>}
    {error && !conflict && !retry && <p role="alert" className={pages.error}>{error}</p>}
    {draft && !sending && !retry && <p role="status" className={pages.small}>修改只保留在当前页面。{online ? '请在刷新或退出前保存。' : '请联网后保存。'}</p>}
    <div className={pages.row}>
      <button type="button" className={pages.button} onClick={() => void save()}
        disabled={!draft || !valid || !!conflict || !online || sending}>{sending ? '正在保存…' : retry ? '重试原请求' : label}</button>
      <button type="button" className={pages.buttonGhost} disabled={sending} onClick={discard}>{draft ? '放弃草稿' : '取消'}</button>
    </div>
  </>;
  return { draft, edit, actions, discard, sending, saved, online, locked: !online || retry || sending,
    visible: open || !!draft, start: () => { setSaved(false); setOpen(true); } };
}

export function NoteTitle({ doc }: { doc: Doc }) {
  const { api } = useAppData();
  const editor = usePageEdit<string>(doc.class_session_id, 'note-title:' + doc.id, doc.revision, async ({ value, base, key }) => {
    const result = await api.updateReviewDocument(doc.id, { base_revision: base, title: value }, key);
    if (result.id !== doc.id || result.class_session_id !== doc.class_session_id || result.kind !== 'note' ||
      !(result.revision > base)) throw new ApiClientError('invalid_response');
  });
  const title = editor.draft?.value ?? doc.title;
  return editor.visible ? <div className={styles.noteEdit}>
    <label className={pages.field}>笔记标题<input aria-label="笔记标题" value={title} maxLength={200} disabled={editor.locked}
      onChange={event => editor.edit(event.target.value)} /></label>
    {editor.actions('保存标题', !!title.trim())}
  </div> : <div className={pages.row}>
    <button type="button" className={pages.buttonGhost} disabled={!editor.online} onClick={editor.start}>修改标题</button>
    {editor.saved && <span role="status" className={pages.small}>标题已保存</span>}
  </div>;
}

type MarkDraft = { kind: Mark['kind']; note: string; revisionId: string };
const names = { important: '重点', unclear: '没懂' };

export function RevisionMark({ doc, revision, revisions, select }: {
  doc: Doc; revision: Revision; revisions: Revision[]; select: (id: string) => void;
}) {
  const { api } = useAppData();
  const editor = usePageEdit<MarkDraft>(doc.class_session_id, 'note-mark:' + doc.id, 0, async ({ value, key }) => {
    if (revision.document_id !== doc.id || revision.id !== value.revisionId) throw new Error('Revision changed');
    const digest = await textDigest(revision.body_markdown);
    const mark = await api.createMark(doc.class_session_id, { kind: value.kind, note: value.note,
      anchor: { kind: 'review_revision', document_id: doc.id, revision_id: revision.id,
        content_sha256: digest } }, key);
    if (!mark.id || mark.class_session_id !== doc.class_session_id || mark.kind !== value.kind ||
      mark.anchor.kind !== 'review_revision' || mark.anchor.document_id !== doc.id ||
      mark.anchor.revision_id !== revision.id || mark.anchor.content_sha256 !== digest) throw new ApiClientError('invalid_response');
  });
  const draft = editor.draft?.value;
  if (draft && draft.revisionId !== revision.id) {
    const available = revisions.some(item => item.id === draft.revisionId && item.document_id === doc.id);
    return <div className={pages.row}>
      <span role="status">{editor.sending ? '正在提交另一版本的标记。' : '另一版本有未保存的标记，切换版本不会改变标记位置。'}</span>
      {available ? <button type="button" className={pages.buttonSecondary} onClick={() => select(draft.revisionId)}>返回标记所在版本</button> :
        <button type="button" className={pages.buttonGhost} disabled={editor.sending} onClick={editor.discard}>放弃不可访问版本的标记草稿</button>}
    </div>;
  }
  return <section className={styles.noteEdit} aria-label="版本标记">
    <div className={pages.row}>
      <strong>标记当前版本</strong>
      {(['important', 'unclear'] as const).map(kind => <button type="button" key={kind}
        className={draft?.kind === kind ? pages.button : pages.buttonSecondary} aria-pressed={draft?.kind === kind}
        disabled={editor.locked} onClick={() => editor.edit({ kind, note: draft?.note ?? '', revisionId: revision.id })}>{names[kind]}</button>)}
      <Link to={`/classrooms/${doc.class_session_id}/record`}>查看课堂标记</Link>
      {editor.saved && <span role="status" className={pages.small}>标记已保存</span>}
    </div>
    {draft && <>
      <label className={pages.field}>标记备注（可选）<textarea value={draft.note} maxLength={2000}
        disabled={editor.locked} onChange={event => editor.edit({ ...draft, note: event.target.value })} /></label>
      {editor.actions('保存标记')}
    </>}
  </section>;
}

export function ClassroomMark({ mark }: { mark: Mark }) {
  const { api } = useAppData();
  // A rebase must not overwrite an untouched field from the latest version.
  const editor = usePageEdit<Omit<components['schemas']['MarkPatch'], 'base_revision'>>(mark.class_session_id,
    'mark-edit:' + mark.id, mark.revision, async ({ value, base, key }) => {
      const result = await api.updateMark(mark.id, { base_revision: base, ...value }, key);
      if (result.id !== mark.id || result.class_session_id !== mark.class_session_id ||
        !(result.revision > base)) throw new ApiClientError('invalid_response');
    });
  const { anchor } = mark;
  if (anchor.kind !== 'review_revision') return null;
  const value = editor.draft?.value ?? {};
  return <div className={styles.noteEdit}>
    <div className={pages.row}>
      <strong>{names[mark.kind]}</strong><span className={pages.small}>{mark.understood ? '已理解' : '尚未理解'}</span>
      <Link to={`/review/items/${anchor.document_id}?revision=${anchor.revision_id}&mark=${mark.id}`}
        state={{ from: `/classrooms/${mark.class_session_id}/record` }}>查看标记版本</Link>
      {!editor.visible && <button type="button" className={pages.buttonGhost} disabled={!editor.online}
        onClick={editor.start}>编辑标记</button>}
      {editor.saved && <span role="status" className={pages.small}>标记已更新</span>}
    </div>
    {mark.note && <div className={pages.wrap}>{mark.note}</div>}
    {editor.visible && <>
      <label className={pages.field}>标记备注<textarea aria-label="标记备注" maxLength={2000} value={value.note ?? mark.note} disabled={editor.locked}
        onChange={event => editor.edit({ ...value, note: event.target.value })} /></label>
      <label className={pages.row}><input type="checkbox" checked={value.understood ?? mark.understood} disabled={editor.locked}
        onChange={event => editor.edit({ ...value, understood: event.target.checked })} />已理解此标记</label>
      {editor.actions('保存修改')}
    </>}
  </div>;
}
