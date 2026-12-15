import type { components } from '../generated/openapi';
import { exceedsLimit, invalidText } from './text-limits';

export function titleProblem(title: string) {
  if (exceedsLimit(title, 200)) return '标题最多 200 字，请缩短后再保存。';
  return invalidText(title) ? '请移除标题中的无效字符。' : '';
}

export function bodyProblem(body: string) {
  if (exceedsLimit(body, 120_000)) return '内容最多 12 万字，请拆分后再保存。';
  return invalidText(body) ? '请移除内容中的无效字符。' : '';
}

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** A draft may be cleared only after a receipt for a personal note in this classroom. */
export function createdNoteId(result: components['schemas']['ReviewDocument'], classId: string) {
  if (result?.kind !== 'note' || result.class_session_id !== classId || typeof result.id !== 'string'
    || !uuid.test(result.id) || typeof result.latest_personal_revision_id !== 'string' || !uuid.test(result.latest_personal_revision_id)) return null;
  return result.id;
}
