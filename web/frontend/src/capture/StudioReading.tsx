import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  IconArrowDown, IconArrowUpRight, IconBookmark, IconBookmarkFilled, IconDownload, IconFileText,
  IconMessageCircleQuestion, IconPlus, IconRefresh, IconStack2, IconWaveform,
} from '@tabler/icons-react';
import { outline, passageTime, type Passage } from './studio-segments';
import s from './Studio.module.css';

type Shared = {
  lines: string[]; times: number[]; selected: Passage | null; current: Passage | undefined;
  attach: (range: Passage) => void; busy: boolean; show: (range: Passage) => void;
};
type TranscriptProps = Shared & {
  partial: string; controls: ReactNode; message: ReactNode; download: () => void;
  returnLive: () => void; visible: boolean;
};

function Empty({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <div className={s.empty}><span aria-hidden>{icon}</span>{children}</div>;
}

export function Transcript({
  lines, times, partial, selected, current, attach, busy, show, controls, message, returnLive, visible, download,
}: TranscriptProps) {
  const [marks, setMarks] = useState<Set<number>>(() => new Set());
  const [onlyMarks, setOnlyMarks] = useState(false);
  const [earliest, setEarliest] = useState<number | null>(null);
  const [limit, setLimit] = useState<number | null>(null);
  const [reading, setReading] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const jump = useRef(false);
  const auto = !reading && !selected && !onlyMarks;
  const first = earliest ?? Math.max(0, lines.length - 60);
  const end = Math.min(limit ?? lines.length, lines.length);
  const indexes = useMemo(() => onlyMarks
    ? [...marks].filter(i => i < lines.length).sort((a, b) => a - b)
    : Array.from({ length: end - first }, (_, i) => i + first), [first, end, lines.length, marks, onlyMarks]);

  useLayoutEffect(() => {
    if (!selected) return;
    jump.current = true;
    setOnlyMarks(false);
    setReading(true);
    setEarliest(Math.max(0, selected.first - 30));
    setLimit(selected.last + 31);
  }, [selected]);
  useLayoutEffect(() => {
    const root = body.current;
    if (!root) return;
    if (auto) root.scrollTop = root.scrollHeight;
    else if (jump.current && selected && !onlyMarks && visible) {
      const element = root.querySelector<HTMLElement>('[data-line="' + selected.first + '"]');
      if (element) {
        root.scrollTop += element.getBoundingClientRect().top - root.getBoundingClientRect().top - 12;
        jump.current = false;
      }
    }
  }, [auto, selected, visible, onlyMarks, lines, partial, first, end]);
  const bookmark = useCallback((index: number) => {
    const next = new Set(marks);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    if (!next.size) setOnlyMarks(false);
    setMarks(next);
  }, [marks]);
  const resume = () => {
    jump.current = false;
    setOnlyMarks(false);
    setReading(false);
    setEarliest(null);
    setLimit(null);
    returnLive();
    if (body.current) body.current.scrollTop = body.current.scrollHeight;
  };
  return <section className={s.original} aria-label="实时字幕">
    <header className={s.heading}>
      <h2><IconWaveform aria-hidden/>课堂原文</h2>
      <div className={s.tools}>
        {marks.size > 0 && <button type="button" className={s.text} aria-pressed={onlyMarks}
          onClick={() => setOnlyMarks(value => !value)}>{onlyMarks ? '全部原文' : '书签 ' + marks.size}</button>}
        {!!(lines.length || partial) && <button type="button" className={s.icon} aria-label="下载字幕"
          title="下载字幕" onClick={download}><IconDownload aria-hidden/></button>}
      </div>
    </header>
    {controls}
    {message}
    <div className={s.scroll} ref={body} aria-label="本次字幕" role="region" tabIndex={0}
      onScroll={({currentTarget: el}) => {
        if (!onlyMarks && auto && el.scrollHeight - el.scrollTop - el.clientHeight > 24) {
          setReading(true); setEarliest(first); setLimit(end);
        }
      }}>
      {!lines.length && !partial && <Empty icon={<IconWaveform/>}>
        <strong>等待课堂原文</strong>
        <span>开启实时转写后，这里会逐句显示字幕。</span>
      </Empty>}
      {!onlyMarks && first > 0 && <button type="button" className={s.text} onClick={() => {
        setReading(true); setEarliest(Math.max(0, first - 60)); setLimit(end);
      }}>显示更早的字幕</button>}
      <FinalLines lines={lines} times={times} indexes={indexes} marks={marks} bookmark={bookmark}
        selected={selected} current={current} busy={busy} show={show} attach={attach}/>
      {!onlyMarks && end < lines.length && <button type="button" className={s.text}
        onClick={() => setLimit(end + 60)}>显示后续字幕</button>}
      {!onlyMarks && end === lines.length && partial && <p className={s.partial}>暂定 · {partial}</p>}
    </div>
    {!!(lines.length || partial) && <footer className={s.follow}>
      <button type="button" className={s.pill} onClick={resume}><IconArrowDown aria-hidden/>{auto ? '跟随实时' : '返回实时'}</button>
    </footer>}
  </section>;
}

// Recorder clock ticks and partial previews do not change a finalized line.
const FinalLines = memo(function FinalLines({ lines, times, indexes, marks, bookmark, selected, current, busy, show, attach }:
  Shared & { indexes: number[]; marks: Set<number>; bookmark: (index: number) => void }) {
  return indexes.map(i => {
    const range = { first: i, last: i };
    const highlight = selected ? i >= selected.first && i <= selected.last : i === lines.length - 1;
    const time = passageTime(times, range), marked = marks.has(i);
    return <div className={s.caption} key={i} data-line={i} data-active={highlight}
      data-group={!!current && i >= current.first && i <= current.last}>
      <div className={s.captionHead}>
        <button type="button" title="定位所属意群" onClick={() => show(range)}>{time}</button>
        <button type="button" className={s.addLine} aria-label="加入提问" title="加入提问"
          disabled={busy} onClick={() => attach(range)}><IconPlus aria-hidden/></button>
        <button type="button" aria-pressed={marked} aria-label={(marked ? '移除书签 ' : '添加书签 ') + time}
          title={marked ? '移除书签' : '添加书签'} onClick={() => bookmark(i)}>
          {marked ? <IconBookmarkFilled aria-hidden/> : <IconBookmark aria-hidden/>}
        </button>
      </div>
      <button type="button" className={s.line} title="定位所属意群" onClick={() => show(range)}>{lines[i]}</button>
    </div>;
  });
});

type NoteProps = {
  lines: string[]; range: Passage; active: boolean; time: string; detailed: boolean;
  select: (range: Passage) => void;
};

const Note = memo(function Note({ lines, range, active, time, detailed, select }: NoteProps) {
  const { heading, phrases, key } = useMemo(() => outline(lines, range), [lines, range]);
  const title = phrases.length > 1 ? heading : '';
  const points = detailed ? phrases : phrases.filter(part => part.text !== title);
  return <article className={s.note} data-active={active} data-segment={range.first}>
    <button type="button" className={s.noteTop} onClick={() => select(range)} aria-pressed={active}>
      <span>{time}{active && <IconWaveform aria-label="当前意群"/>}</span>
      {title && <strong>“{title}”</strong>}
    </button>
    {points.map((part, i) => <p key={i} data-point={detailed}>
      {detailed && <span className={s.number}>{String(i + 1).padStart(2, '0')}</span>}
      <span>{part === key ? <mark>“{part.text}”</mark> : '“' + part.text + '”'}</span>
    </p>)}
  </article>;
});

export const Notes = memo(function Notes({
  lines, times, groups, current, selected, show, attach, busy, visible,
}: Shared & { groups: Passage[]; visible: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  const [details, setDetails] = useState<Set<number>>(() => new Set());
  const [first, setFirst] = useState<number | null>(null);
  const [reading, setReading] = useState(false);
  const index = !current ? 0 : selected ? groups.indexOf(current) : groups.length - 1;
  const start = current?.first;
  const from = Math.min(first ?? Math.max(0, index - 29), index);
  const tail = selected ? undefined : lines.length;
  useLayoutEffect(() => {
    const root = body.current;
    if (!root) return;
    if (selected && start !== undefined) {
      const note = root.querySelector<HTMLElement>('[data-segment="' + start + '"]');
      if (note) root.scrollTop += note.getBoundingClientRect().top - root.getBoundingClientRect().top;
    } else if (!reading) root.scrollTop = root.scrollHeight;
  }, [start, selected, visible, reading, tail]);
  useLayoutEffect(() => {
    if (!selected) setReading(false);
    setFirst(null);
  }, [selected]);
  return <section className={s.notes} aria-label="意群笔记">
    <header className={s.heading}>
      <h2><IconStack2 aria-hidden/>意群笔记</h2>
      {current && <button type="button" className={s.pill} aria-pressed={details.has(current.first)}
        title="在本机按原文分句列点" onClick={() => {
          const next = new Set(details);
          if (next.has(current.first)) next.delete(current.first);
          else next.add(current.first);
          setDetails(next);
        }}><IconRefresh aria-hidden/>{details.has(current.first) ? '合并显示' : '整理当前意群'}</button>}
    </header>
    <div className={s.scroll} tabIndex={0} ref={body} onScroll={({ currentTarget: el }) => {
      if (!selected) {
        const pause = el.scrollHeight - el.scrollTop - el.clientHeight > 24;
        setReading(pause);
        if (pause && first === null) setFirst(from);
      }
    }}>
      {!groups.length && <Empty icon={<IconStack2/>}>
        <strong>随课堂自动分段</strong>
        <span>根据停顿和转折词，在本机整理原句。</span>
      </Empty>}
      {from > 0 && <button type="button" className={s.text} onClick={() => {
        setReading(true); setFirst(Math.max(0, from - 30));
      }}>显示更早的意群</button>}
      {groups.slice(from, index + 16).map(group => <Note key={group.first} range={group} time={passageTime(times, group)}
        lines={lines} active={group === current} detailed={details.has(group.first)} select={show}/>)}
    </div>
    {current && <footer className={s.noteActions}>
      <button type="button" onClick={() => show(current)}><IconFileText aria-hidden/>查看原文</button>
      <button type="button" disabled={busy} onClick={() => attach(current)}>
        <IconMessageCircleQuestion aria-hidden/>基于本段提问<IconArrowUpRight aria-hidden/>
      </button>
    </footer>}
  </section>;
});
