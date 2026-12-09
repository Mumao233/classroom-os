import { useState } from 'react';
import type { components } from '../generated/openapi';
import { describeError } from '../features/data';
import { useSourceSnapshot } from '../features/review';
import { formatClock } from '../domain/classroom';
import styles from './Citations.module.css';

type Item = components['schemas']['SourceSnapshot']['items'][number];
const position = (item: Item) => item.start_ms === null ? '无时间位置' : formatClock(item.start_ms);

/** Source labels of one generated text. A label opens what was frozen under it when the text was generated. */
export function Citations({ snapshotId, aliases, label = '来源' }: { snapshotId: string | null; aliases: readonly string[]; label?: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const snapshot = useSourceSnapshot(open !== null ? snapshotId : null);
  if (!aliases.length) return null;
  const item = snapshot.data?.items.find(entry => entry.alias === open);
  return <div className={styles.citations} data-testid="citations">
    <span>{label}：</span>
    {aliases.map(alias => <button key={alias} type="button" className={styles.tag} aria-expanded={open === alias} disabled={snapshotId === null}
      aria-label={`${label} ${alias}`} onClick={() => setOpen(open === alias ? null : alias)}>{alias}</button>)}
    {open !== null && <div className={styles.source} data-testid="citation-source">
      {snapshot.isPending ? <p role="status">正在读取来源…</p>
        : snapshot.isError ? <p role="alert">{describeError(snapshot.error)}</p>
          : !item ? <p>这个版本没有保存 {open} 对应的内容。</p>
            : item.kind === 'slide_version' ? <p>{open} · 课件图片 · {position(item)}</p>
              : <><p>{open} · {position(item)}</p><blockquote>{item.excerpt}</blockquote></>}
    </div>}
  </div>;
}
