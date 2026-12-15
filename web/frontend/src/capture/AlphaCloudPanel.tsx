import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Notes, Transcript } from './StudioReading';
import { StudioChat, type Turn } from './StudioChat';
import { attach, emptyQuote, type Passage } from './studio-segments';
import s from './Studio.module.css';
import { cloudError, type AlphaCloudClient, type CloudModel } from '../api/alpha-cloud';
import { downloadBlob } from '../app/download';
import { Button, Dialog, StatusBadge } from '../ui';
import type { Recorder } from './local-recording';
import styles from './LocalRecordingPanel.module.css';

type Props = { api: AlphaCloudClient; recorder: Recorder; classId: string; title: string; disabled: boolean; controlsTarget?: HTMLElement | null; background?: boolean };
type Preview = { mode: 'asr'; config: CloudModel } | { mode: 'ai'; config: CloudModel; question: string; context: string; sources: Passage[] };
const labels = { connecting: '正在连接', streaming: '正在转写', finishing: '正在接收尾句', finished: '转写已结束', interrupted: '转写已中断' };
const disclosure = '服务商可能保存输入并收取费用。请勿发送敏感信息。';
const noLines: string[] = [];
const noTimes: number[] = [];
const noGroups: Passage[] = [];
const panels = { transcript: '原文', notes: '意群笔记', chat: '问答' } as const;
type Panel = keyof typeof panels;
const visible = () => document.visibilityState === 'visible';

function download(lines: string[], partial: string) {
  const contents = lines.concat(partial ? ['（暂定）' + partial] : []).join('\n');
  return downloadBlob(new Blob([contents], { type: 'text/plain;charset=utf-8' }), '课堂字幕.txt', 30_000);
}

/** No network work on mount, while editing, or when a caption is selected. */
export function AlphaCloudPanel(props: Props) {
  const view = useSyncExternalStore(props.recorder.subscribe, props.recorder.snapshot);
  const here = view.classId === props.classId;
  // Discard local references, quotes and pending authorizations on clear. Starting
  // a recording should not reset an existing question or a typed draft.
  const wasHere = useRef(here);
  const [epoch, reset] = useState(0);
  useLayoutEffect(() => {
    if (wasHere.current && !here) reset(value => value + 1);
    wasHere.current = here;
  }, [here]);
  useLayoutEffect(() => {
    // Questions can exist without any recording. Clear this visit's chat and
    // consent state before the browser stores the page in its history cache.
    const leave = () => flushSync(() => reset(value => value + 1));
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, []);
  return <Workspace {...props} key={props.classId + '/' + epoch} view={view}/>;
}

function Workspace({ api, recorder, classId, title, disabled, controlsTarget, view, background = false }:
  Props & { view: ReturnType<Recorder['snapshot']> }) {
  const here = view.classId === classId;
  const cloud = here ? view.cloud : null;
  const lines = here ? view.captions : noLines;
  const times = here ? view.captionTimes : noTimes;
  const partial = here ? view.partial : '';
  const [panel, setPanel] = useState<Panel>('transcript');
  const [selected, setSelected] = useState<Passage | null>(null);
  const groups = here ? view.captionGroups : noGroups;
  const current = useMemo(() => selected
    ? groups.find(g => g.first <= selected.first && selected.first <= g.last) : groups.at(-1), [groups, selected]);
  const show = useCallback((range: Passage) => { setSelected({ ...range }); setPanel('transcript'); }, []);
  const [question, setQuestion] = useState('');
  const [quote, setQuote] = useState(emptyQuote);
  const [expanded, setExpanded] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [askTarget, setAskTarget] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [backgroundConfirmed, setBackgroundConfirmed] = useState(false);
  useLayoutEffect(() => {
    setBackgroundConfirmed(false);
    setConfirmed(false);
  }, [background]);
  const [busy, setBusy] = useState<'ai' | 'asr' | 'asking' | null>(null);
  const [problem, setProblem] = useState<{ mode: 'ai' | 'asr'; text: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  const release = useRef<(() => void) | null>(null);
  const canStart = (view.phase === 'idle' || (here && view.phase === 'paused')) && cloud !== 'finishing';
  const pause = () => {
    const request = active.current;
    active.current = null;
    request?.abort();
    setBusy(null);
    setConfirmed(false);
    setBackgroundConfirmed(false);
    setPreview(null);
  };
  useLayoutEffect(() => {
    const interrupt = () => {
      if (active.current) setProblem({ mode: busy === 'asr' ? 'asr' : 'ai',
        text: busy === 'asking' ? '提问已中断，已发送的内容无法撤回。不会自动重试。' : '核对已中断，没有发送声音或提问。' });
      pause();
    };
    const hide = () => { if (!visible()) interrupt(); };
    if (disabled) interrupt();
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('offline', interrupt);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('offline', interrupt);
    };
  }, [disabled, busy]);
  useLayoutEffect(() => () => {
    const request = active.current;
    active.current = null;
    request?.abort();
    release.current?.();
  }, []);

  const run = async (kind: 'ai' | 'asr' | 'asking', work: (signal: AbortSignal) => Promise<void>) => {
    if (active.current || disabled || !visible()) return;
    const request = new AbortController();
    active.current = request;
    setBusy(kind); setProblem(null);
    try { await work(request.signal); }
    catch (error) {
      if (active.current === request) setProblem({ mode: kind === 'asr' ? 'asr' : 'ai',
        text: kind === 'asking' ? cloudError(error) : '无法核对服务配置。没有发送声音或提问，请稍后重试。' });
    } finally {
      if (active.current === request) { active.current = null; setBusy(null); }
    }
  };
  const review = (mode: 'asr' | 'ai') => run(mode, async signal => {
    const config = (await api.status(signal))[mode];
    if (signal.aborted || !visible()) return;
    if (!config.configured) {
      setProblem({ mode, text: mode === 'asr' ? '实时转写尚未配置或已暂停，仍可使用本机录音。' : 'AI 问答尚未配置或已暂停，请联系管理员。' });
      return;
    }
    setConfirmed(false);
    setBackgroundConfirmed(false);
    setPreview(mode === 'asr' ? { mode, config } : { mode, config, question: question.trim(), context: quote.text, sources: quote.sources });
  });
  const ask = (input: Extract<Preview, { mode: 'ai' }>) => run('asking', async signal => {
    setPreview(null);
    const target = input.config.host + ' · ' + input.config.model;
    setAskTarget(target);
    const result = await api.ask({ classId, config: input.config, confirmed: true }, input.question, input.context, signal);
    if (signal.aborted || !visible()) return;
    setTurns(previous => [...previous, { question: input.question, ...result, target, sources: input.sources }]);
    setQuote(emptyQuote);
    setExpanded(false);
    setQuestion('');
  });
  const add = useCallback((range: Passage) => {
    if (busy || disabled) return;
    const next = attach(quote, lines, range);
    setPanel('chat');
    setExpanded(true);
    if (!next) {
      setProblem({ mode: 'ai', text: '加入后会超过 4000 字，请先缩短补充材料。' });
      return;
    }
    setQuote(next);
    setProblem(null);
  }, [busy, disabled, quote, lines]);
  const activeCloud = cloud === 'connecting' || cloud === 'streaming' || cloud === 'finishing';
  const controls = <>
    {canStart && <Button data-cloud-action="start" variant="secondary" disabled={disabled || !!busy}
      onClick={() => { setPanel('transcript'); void review('asr'); }}>
      {busy === 'asr' ? '核对中…' : view.phase === 'paused' ? '继续录音并转写' : '录音并实时转写'}
    </Button>}
    {activeCloud && <Button data-cloud-action="stop" variant="danger" onClick={recorder.stopSending}>停止发送音频</Button>}
  </>;
  const message = <div className={s.message}>
    {cloud && <StatusBadge tone={activeCloud ? 'info' : 'neutral'}>{labels[cloud]}</StatusBadge>}
    {!cloud && <p>{canStart ? '核对接收方和模型后，授权发送接下来录到的声音。' :
      here && view.phase === 'recording' ? '当前仅录音。请先暂停，再选择继续录音并转写。' :
      view.phase === 'permission' ? '请在浏览器中核对麦克风权限。' :
      here ? '请下载字幕和录音，清除暂存后可重新开始。' : '请先下载并清除原课堂中的录音，再开始新的一段。'}</p>}
    {activeCloud && <p>本次转写由 {view.cloudTarget} 处理。可随时停止发送，本机录音将独立保留。</p>}
    {cloud === 'streaming' && !lines.length && !partial && <p role="status">等待第一句字幕…</p>}
    {here && view.cloudError && <p role="alert">{view.cloudError} {view.phase === 'recording' ? '本机录音仍在继续。' : '已录声音仍可在本机核对。'}</p>}
    {problem?.mode === 'asr' && <p role="alert">{problem.text}</p>}
    {!!lines.length && <p>时间按收到定稿时的录音进度估算。</p>}
    {!!(lines.length || partial) && !activeCloud && <p>仅本页暂存，刷新或清除录音后丢失。</p>}
  </div>;
  const shared = { lines, times, selected, current, show, attach: add, busy: disabled || !!busy };
  return <>
    {controlsTarget && createPortal(controls, controlsTarget)}
    <div className={s.studio}>
      <div className={s.tabs} role="group" aria-label="切换课堂内容">
        {(Object.keys(panels) as Panel[]).map(tab => <button type="button" key={tab} aria-pressed={tab === panel}
          onClick={() => setPanel(tab)}>{panels[tab]}</button>)}
      </div>
      <div className={s.columns} data-panel={panel}>
        <Transcript {...shared} visible={panel === 'transcript'} partial={partial} message={message}
          controls={controlsTarget ? null : <div className={s.controls}>{controls}</div>}
          returnLive={() => setSelected(null)} download={() => {
            try { release.current?.(); release.current = download(lines, partial); }
            catch { setProblem({ mode: 'asr', text: '无法下载，请选中需要的字幕并复制。' }); }
          }}/>
        <Notes {...shared} groups={groups} visible={panel === 'notes'}/>
        <StudioChat visible={panel === 'chat'} current={current} times={times} elapsed={here ? view.bytes / 32000 : 0}
          attach={add} show={show} question={question} edit={setQuestion} quote={quote} expanded={expanded}
          expand={setExpanded} change={text => setQuote({ text, sources: [] })} turns={turns}
          target={busy === 'asking' ? askTarget : ''} busy={shared.busy}
          problem={problem?.mode === 'ai' ? problem.text : undefined} review={() => void review('ai')}/>
      </div>
    </div>
    {preview?.mode === 'asr' && canStart && !disabled && <Dialog open title="本次云端实时转写"
      description={'准备在「' + title + '」录音并转写。仅发送本次开麦后的声音。'} onOpenChange={open => { if (!open) pause(); }}>
      <p className={styles.wrap}>接收方为 <strong>{preview.config.host}</strong>，转写模型为 {preview.config.model}。{disclosure}</p>
      <p>音频经本站实时转发，本站不保存原音。WAV 和字幕暂存在本页，刷新前请先下载。暂停后继续转写需要再次同意。</p>
      <p>{background
        ? '切换标签页、最小化或切换应用后仍会在本机录音。锁屏或系统挂起浏览器可能中断录音和转写。'
        : '切到后台会停麦并停止发送，返回后不会自动恢复。'}</p>
      <label className={styles.check}><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)}/>
        我已获发言者许可，同意本次实时转写</label>
      {background && <label className={styles.check}><input type="checkbox" checked={backgroundConfirmed}
        onChange={event => setBackgroundConfirmed(event.target.checked)}/>
        <span className={styles.wrap}>允许本次在后台继续向 {preview.config.host} 发送音频并转写，可能产生费用。不勾选时切到后台就停止发送。</span>
      </label>}
      <div className={styles.actions}>
        <Button variant="ghost" onClick={pause}>取消</Button>
        <Button disabled={!confirmed} onClick={event => {
          if (!confirmed || !visible()) return;
          setPreview(null); setConfirmed(false); setBackgroundConfirmed(false);
          void recorder.start(classId, event.nativeEvent, { api, offer: { classId, config: preview.config, confirmed: true },
            backgroundConfirmed: background && backgroundConfirmed }, background);
        }}>允许本次开麦并转写</Button>
      </div>
    </Dialog>}
    {preview?.mode === 'ai' && !disabled && <Dialog open title="核对本次提问" onOpenChange={open => { if (!open) pause(); }}
      description="确认后会发送下方问题和补充材料。">
      <p className={styles.wrap}>接收方为 <strong>{preview.config.host}</strong>，问答模型为 {preview.config.model}。{disclosure}</p>
      <div className={styles.review}>
        <strong>问题</strong><p>{preview.question}</p>
        <strong>补充材料</strong><p>{preview.context || '未附加'}</p>
      </div>
      <div className={styles.actions}>
        <Button variant="ghost" onClick={pause}>取消</Button>
        <Button disabled={!!busy} onClick={() => void ask(preview)}>确认发送</Button>
      </div>
    </Dialog>}
  </>;
}
