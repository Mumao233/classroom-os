import type { RecoveredText } from '../sync/historical-recovery';
import { downloadBlob } from './download';

/** Dispatching a download is not evidence that the user saved it. Callers require separate confirmation. */
export function downloadDrafts(items: RecoveredText[]) {
  const text = items.map(item => `# ${item.title}\n\n${item.text}\n`).join('\n---\n\n');
  downloadBlob(new Blob([text], { type: 'text/markdown;charset=utf-8' }), `未提交内容-${new Date().toISOString().slice(0, 10)}.md`);
}
