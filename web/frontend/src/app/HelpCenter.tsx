import { useEffect, useState } from 'react';
import type { HelpContent } from '../api/alpha-cloud';
import { readSmallJson } from '../api/client';
import { Button, Dialog } from '../ui';
import defaults from './default-help.json';
import styles from '../pages/pages.module.css';
import local from './HelpCenter.module.css';

export function HelpButton() {
  const [open, setOpen] = useState(false);
  return <>
    <Button variant="ghost" aria-haspopup="dialog" onClick={() => setOpen(true)}>帮助中心</Button>
    {open && <Dialog open onOpenChange={setOpen} title="帮助中心" description="课间使用指南与常见问题">
      <HelpCenter/>
      <Button variant="secondary" onClick={() => setOpen(false)}>返回</Button>
    </Dialog>}
  </>;
}

export function validHelp(value: HelpContent) {
  const readable = (v: string, max: number) =>
    typeof v === 'string' && v.trim() && [...v].length <= max && !/[\p{C}\p{Z}]/u.test(v.replace(/[ \n\u3000]/gu, ''));
  return (['guide', 'faq'] as const).every(key => {
    const entries = value?.[key];
    return Array.isArray(entries) && entries.length > 0 && entries.length <= 16 && entries.every(entry =>
      readable(entry?.title, 60) && readable(entry.body, 1500));
  }) && new TextEncoder().encode(JSON.stringify(value)).length <= 47000;
}

export function HelpCenter() {
  const [content, setContent] = useState<HelpContent | 'offline' | null>(null);
  useEffect(() => {
    const pending = new AbortController();
    let active = true;
    const timeout = setTimeout(() => pending.abort(), 8000);
    void fetch('/api/web/v1/alpha-registration/help', {
      credentials: 'omit', cache: 'no-store', redirect: 'error', signal: pending.signal,
    }).then(async response => {
      if (response.status !== 200) throw new Error();
      const data = await readSmallJson(response, pending.signal) as { content: HelpContent | null };
      if (data.content !== null && !validHelp(data.content)) throw new Error();
      if (active) setContent(data.content ?? defaults);
    }).catch(() => { if (active) setContent('offline'); }).finally(() => clearTimeout(timeout));
    return () => { active = false; clearTimeout(timeout); pending.abort(); };
  }, []);
  if (!content) return <p role="status">正在读取帮助内容…</p>;
  return <>
    {content === 'offline' && <p className={styles.hint} role="status">未能读取最新版，以下为随应用提供的使用说明。</p>}
    <HelpReader content={content === 'offline' ? defaults : content}/>
  </>;
}

// Administrator-provided copy is always plain text, including in previews.
export function HelpReader({ content }: { content: HelpContent }) {
  const [section, setSection] = useState<'guide' | 'faq'>('guide');
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const entries = content[section].filter(item => (item.title + ' ' + item.body).toLowerCase().includes(term));
  return <div className={styles.stack} data-testid="help-reader">
    <div className={styles.segmented} role="group" aria-label="选择帮助内容">
      {(['guide', 'faq'] as const).map(key => <button type="button" key={key}
        aria-pressed={section === key} onClick={() => { setQuery(''); setSection(key); }}>
        {key === 'guide' ? '使用指南' : '常见问题'}
      </button>)}
    </div>
    <label className={styles.field}>
      <span className={styles.srOnly}>搜索帮助</span>
      <input type="search" placeholder={section === 'guide' ? '搜索操作步骤' : '搜索常见问题'}
        value={query} onChange={event => setQuery(event.target.value)} maxLength={120}/>
    </label>
    {entries.length === 0 ? <p role="status">没有找到相关内容，换个关键词试试。</p>
      : <div key={section + term} className={local.entries}>
        {entries.map((item, i) => <details key={i} open={!!term || (i === 0 && section === 'guide')}>
          <summary>{item.title}</summary><p>{item.body}</p>
        </details>)}
      </div>}
  </div>;
}
