import type { RecoveredText } from '../sync/historical-recovery';

/** Dispatching a download is not evidence that the user saved it. Callers require separate confirmation. */
export function downloadDrafts(items: RecoveredText[]) {
  const text = items.map(item => `# ${item.title}\n\n${item.text}\n`).join('\n---\n\n');
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `未提交内容-${new Date().toISOString().slice(0, 10)}.md`;
    link.click();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 60_000); }
}
