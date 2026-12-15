import { useLayoutEffect, useMemo, useRef } from 'react';
import { IconArrowUp, IconBook2, IconClock, IconMessage2, IconPaperclip, IconX } from '@tabler/icons-react';
import type { CloudAnswer } from '../api/alpha-cloud';
import { cloudTextLength, contextLimit, questionLimit } from '../domain/cloud-text';
import { MathText } from '../ui/MathText';
import { passageTime, recentRange, type Passage, type Quote } from './studio-segments';
import s from './Studio.module.css';

export type Turn = CloudAnswer & { question: string; target: string; sources: Passage[] };
type Props = {
  current: Passage | undefined; times: number[]; elapsed: number; attach: (passage: Passage) => void;
  show: (passage: Passage) => void; visible: boolean; question: string; edit: (value: string) => void;
  quote: Quote; change: (text: string) => void; expanded: boolean; expand: (open: boolean) => void;
  turns: Turn[]; target: string; busy: boolean; problem?: string; review: () => void;
};

export function StudioChat({
  current, times, elapsed, attach, show, visible, question, edit, quote, change, expanded, expand,
  turns, target, busy, problem, review,
}: Props) {
  const body = useRef<HTMLDivElement>(null);
  const last = useRef<HTMLElement>(null);
  const questionSize = useMemo(() => cloudTextLength(question), [question]);
  const contextSize = useMemo(() => cloudTextLength(quote.text), [quote.text]);
  const invalidQuestion = questionSize === null || questionSize > questionLimit;
  const invalidContext = contextSize === null || contextSize > contextLimit;
  const issue = questionSize === null || contextSize === null ? '请移除问题或补充材料中的无效字符。'
    : invalidQuestion ? '问题最多 ' + questionLimit + ' 字，请缩短后再核对。'
    : invalidContext ? '补充材料最多 ' + contextLimit + ' 字，请缩短后再核对。' : '';
  useLayoutEffect(() => {
    const container = body.current;
    if (!container) return;
    if (target) container.scrollTop = container.scrollHeight;
    else if (last.current) {
      container.scrollTop += last.current.getBoundingClientRect().top - container.getBoundingClientRect().top;
    }
  }, [visible, turns, target]);
  const choices = [
    { label: '近 30 秒', range: recentRange(times, elapsed, 30) },
    { label: '近 2 分钟', range: recentRange(times, elapsed, 120) },
    { label: '当前意群', range: current },
  ];
  return <section className={s.chat} aria-label="AI 问答">
    <header className={s.heading}><h2><IconMessage2 aria-hidden/>随堂问答</h2></header>
    <div className={s.scroll} ref={body} tabIndex={0} role="region" aria-label="本页问答">
      <p className={s.prompt}>刚才没听懂？</p>
      <div className={s.choices} role="group" aria-label="选取已定稿的字幕作为补充材料">
        {choices.map(({ label, range }) => <button type="button" key={label} disabled={!range || busy}
          aria-pressed={!!range && quote.sources.some(source => source.first === range.first && source.last === range.last)}
          title={range ? '附加原文 ' + passageTime(times, range) : '该范围没有已定稿的字幕'}
          onClick={() => { if (range) attach(range); }}>{label}</button>)}
      </div>
      {!turns.length && !target && <p className={s.hint}>
        只发送本次问题和你选中的文字。不会自动附带课堂内容、录音或历史问答。
      </p>}
      {turns.map((turn, i) => <article key={i} ref={i === turns.length - 1 ? last : undefined} className={s.turn}>
        <p className={s.bubble}><MathText text={turn.question}/></p>
        <strong><IconBook2 aria-hidden/>课间 AI</strong>
        {turn.reasoning_content && <details className={s.reasoning}>
          <summary>思考过程</summary>
          <div dir="auto"><MathText text={turn.reasoning_content}/></div>
        </details>}
        <div className={s.answer}><MathText text={turn.answer} allowSource/></div>
        {!!turn.sources.length && <div className={s.citations} aria-label="本次提问附加的原文">
          {turn.sources.map(range => <button type="button" key={range.first + '-' + range.last}
            title="查看提问时附加的原文" onClick={() => show(range)}>
            <IconClock aria-hidden/>引用原文 {passageTime(times, range)}
          </button>)}
        </div>}
        <p className={s.hint}>{turn.target} · AI 可能出错。回答仅本页显示，请核对后复制保存。</p>
      </article>)}
      {!!target && <p className={s.hint} role="status">本次提问由 {target} 处理。正在回答…</p>}
    </div>
    {(issue || problem) && <p role="alert" className={s.error}>{issue || problem}</p>}
    <div className={s.composer}>
      <div hidden={!expanded} className={s.material}>
        <div>
          <span>补充材料 {contextSize ?? '—'}/{contextLimit}</span>
          <button type="button" title="移除补充材料" aria-label="移除补充材料" disabled={busy}
            onClick={() => { change(''); expand(false); }}><IconX aria-hidden/></button>
        </div>
        <textarea rows={3} autoComplete="off" aria-invalid={invalidContext} aria-label="补充材料（可选）" value={quote.text} disabled={busy}
          placeholder="从字幕中选择，或粘贴要解释的文字" onChange={event => change(event.target.value)}/>
      </div>
      <textarea rows={2} autoComplete="off" aria-label="提问内容" aria-invalid={invalidQuestion} placeholder="问问刚才的内容…"
        value={question} disabled={busy} onChange={event => edit(event.target.value)}/>
      <div className={s.sendRow}>
        <button type="button" onClick={() => expand(!expanded)} aria-expanded={expanded} disabled={busy}>
          <IconPaperclip aria-hidden/>{quote.text ? '已附 ' + (contextSize ?? '—') + ' 字' : '补充材料'}
        </button>
        {!!question && <span>{questionSize ?? '—'}/{questionLimit}</span>}
        <button type="button" aria-label="核对发送内容" title="核对发送内容" className={s.send}
          disabled={busy || !!issue || !question.trim()} onClick={review}><IconArrowUp aria-hidden/></button>
      </div>
    </div>
  </section>;
}
