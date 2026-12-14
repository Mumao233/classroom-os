import type { ApiClient } from '../../api/client';
import type { components } from '../../generated/openapi';

type S = components['schemas'];
type Note = S['ReviewDocument'];
type Revision = S['ReviewRevision'];
export type Destination = { id: string; course: string; title: string; name: string; created: string };
export type ImportIntent = { target: Destination; key: string };
export type Part = 'txt' | 'md' | 'annotation';

export class TransferError extends Error {}

/** No filename, URL, attachment, embedded image or front matter is interpreted as a note field. */
export async function readTextNote(file: File) {
  if (!/\.(?:txt|md|markdown)$/i.test(file.name)) throw new TransferError('请选择 .txt、.md 或 .markdown 文件。');
  // Four UTF-8 bytes per Unicode scalar and an optional leading byte order mark.
  if (file.size > 480_003) throw new TransferError('文件过大，请拆分成每篇不超过 12 万字的笔记。');
  const raw = await file.arrayBuffer();
  if (raw.byteLength !== file.size) throw new TransferError('文件读取不完整，请重新选择。');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); }
  catch { throw new TransferError('无法读取文件，请另存为 UTF-8 文本后重试。'); }
  if (!text.trim()) throw new TransferError('文件没有可导入的文字。');
  for (const char of text) {
    const code = char.charCodeAt(0);
    if ((code < 32 && ![9, 10, 13].includes(code)) || (code >= 127 && code <= 159)) {
      throw new TransferError('文件包含不可显示的控制字符，请检查是否为纯文本。');
    }
  }
  if ([...text].length > 120_000) throw new TransferError('每篇笔记最多 12 万字，请拆分后再导入。');
  return text;
}

export function destination(room: S['ClassSession'], course: S['Course']): Destination {
  if (room.deleted_at !== null || room.course_id !== course.id) throw new TransferError('课堂已不可用，请重新选择。');
  return { id: room.id, course: course.id, title: room.title, name: course.name, created: room.created_at };
}

export function sameTarget(a: Destination, b: Destination) {
  return a.id === b.id && a.course === b.course && a.title === b.title && a.name === b.name && a.created === b.created;
}

/** The session-bound client rechecks identity/CSRF on every call, including the final POST. */
export async function verifyTarget(api: Pick<ApiClient, 'classSession' | 'course'>, target: Destination, signal: AbortSignal) {
  const [room, course] = await Promise.all([api.classSession(target.id, signal), api.course(target.course, signal)]);
  if (signal.aborted || !sameTarget(target, destination(room, course))) {
    throw new TransferError('课堂或所属课程已变化，请刷新列表后重新核对。');
  }
}

export async function createNote(api: Pick<ApiClient, 'createPersonalNote'>, intent: ImportIntent, title: string, body: string) {
  const { key, target } = intent;
  const result = await api.createPersonalNote({ class_session_id: target.id, title, body_markdown: body, draft_id: key }, key);
  if (result?.kind !== 'note' || result.class_session_id !== target.id || !result.latest_personal_revision_id
    || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(result.id)) {
    throw new TransferError('导入结果不完整，请使用原请求重新核对。');
  }
  return result.id;
}

/** Read a single immutable personal version again. Never export from the list cache or an AI candidate. */
export async function noteFile(api: Pick<ApiClient, 'reviewDocument' | 'reviewRevision'>, classId: string,
  doc: Note, version: Revision, part: Part, signal: AbortSignal) {
  const invalid = () => new TransferError('原笔记或版本已变化，请刷新后重新选择。');
  if (doc.kind !== 'note' || doc.class_session_id !== classId || version.kind !== 'personal'
    || version.document_id !== doc.id || signal.aborted) throw invalid();
  const note = await api.reviewDocument(doc.id, signal);
  if (signal.aborted || note.id !== doc.id || note.kind !== 'note' || note.class_session_id !== classId
    || note.source_status === 'unavailable' || note.title !== doc.title) throw invalid();
  const current = await api.reviewRevision(version.id, signal);
  if (signal.aborted || current.id !== version.id || current.document_id !== doc.id || current.kind !== 'personal'
    || current.revision !== version.revision || !Number.isSafeInteger(current.revision) || current.revision < 1
    || current.body_markdown !== version.body_markdown || current.personal_note !== version.personal_note) throw invalid();
  const content = part === 'annotation' ? current.personal_note : current.body_markdown;
  if (typeof content !== 'string') throw invalid();
  // No note title, user identifier or file-supplied extension in the filesystem name.
  const name = (part === 'annotation' ? '笔记备注' : '课堂笔记') + '-版本' + current.revision + (part === 'md' ? '.md' : '.txt');
  return { name, blob: new Blob([content], { type: 'text/plain;charset=utf-8', endings: 'transparent' }) };
}
