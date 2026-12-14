import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { cloudError, type AlphaCloudClient, type CloudModel } from '../api/alpha-cloud';
import { Button, Dialog, StatusBadge } from '../ui';
import type { Recorder } from './local-recording';
import styles from './LocalRecordingPanel.module.css';

type Props = { api: AlphaCloudClient; recorder: Recorder; classId: string; title: string; disabled: boolean };
type Preview = { mode: 'asr'; config: CloudModel } | { mode: 'ai'; config: CloudModel; question: string; context: string };
const labels = { connecting: '正在连接', streaming: '正在转写', finishing: '正在接收尾句', finished: '转写已结束', interrupted: '转写已中断' };
const disclosure = '服务商可能保存输入并收取费用。请勿发送敏感信息。';
const noLines: string[] = [];
const visible = () => document.visibilityState === 'visible';

function download(lines: string[], partial: string) {
  const contents = lines.concat(partial ? ['（暂定）' + partial] : []).join('\n');
  const url = URL.createObjectURL(new Blob([contents], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = '课堂字幕.txt';
  try { link.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 30_000); }
}

/** No network work on mount, while editing, or when a caption is selected. */
export function AlphaCloudPanel({ api, recorder, classId, title, disabled }: Props) {
  const view = useSyncExternalStore(recorder.subscribe, recorder.snapshot);
  const here = view.classId === classId;
  const cloud = here ? view.cloud : null;
  const lines = here ? view.captions : noLines;
  const partial = here ? view.partial : '';
  const [shown, setShown] = useState(12);
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    if (follow.current && list.current) list.current.scrollTop = list.current.scrollHeight;
    if (!lines.length) follow.current = true;
  }, [lines, partial]);
  const [question, setQuestion] = useState('');
  const [context, setContext] = useState('');
  const [answer, setAnswer] = useState('');
  const [askTarget, setAskTarget] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState<'ai' | 'asr' | 'asking' | null>(null);
  const [problem, setProblem] = useState<{ mode: 'ai' | 'asr'; text: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  const canStart = (view.phase === 'idle' || (here && view.phase === 'paused')) && cloud !== 'finishing';
  const pause = () => {
    const request = active.current;
    active.current = null;
    request?.abort();
    setBusy(null);
    setConfirmed(false);
    setPreview(null);
  };
  useLayoutEffect(() => {
    const interrupt = () => {
      if (active.current) setProblem({ mode: busy === 'asr' ? 'asr' : 'ai', text: '请求已中断，已发送的内容无法撤回。不会自动重试。' });
      pause();
    };
    const hide = () => { if (!visible()) interrupt(); };
    if (disabled) interrupt();
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('offline', interrupt);
    window.addEventListener('pagehide', interrupt);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('offline', interrupt);
      window.removeEventListener('pagehide', interrupt);
    };
  }, [disabled, busy]);
  useLayoutEffect(() => () => {
    const request = active.current;
    active.current = null;
    request?.abort();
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
      setProblem({ mode, text: mode === 'asr' ? '实时转写尚未配置，仍可使用本机录音。' : 'AI 问答尚未配置，请联系管理员。' });
      return;
    }
    setConfirmed(false);
    setPreview(mode === 'asr' ? { mode, config } : { mode, config, question: question.trim(), context });
  });
  const ask = (input: Extract<Preview, { mode: 'ai' }>) => run('asking', async signal => {
    setPreview(null);
    setAnswer('');
    setAskTarget(input.config.host + ' · ' + input.config.model);
    const result = await api.ask({ classId, config: input.config, confirmed: true }, input.question, input.context, signal);
    if (signal.aborted || !visible()) return;
    setAnswer(result);
    setContext('');
    setQuestion('');
  });
  const add = (line: string) => {
    const text = context ? context + '\n' + line : line;
    if (text.length > 4000) {
      setProblem({ mode: 'ai', text: '加入后会超过 4000 字，请先缩短补充材料。' });
      return;
    }
    setContext(text);
    setProblem(null);
  };
  const activeCloud = cloud === 'connecting' || cloud === 'streaming' || cloud === 'finishing';
  return <>
    <section className={styles.panel} aria-label="实时字幕">
      <div className={styles.row}>
        <h2 className={styles.heading}>实时字幕</h2>
        {cloud && <StatusBadge tone={activeCloud ? 'info' : 'neutral'}>{labels[cloud]}</StatusBadge>}
        {canStart && <Button variant="secondary" disabled={disabled || !!busy} onClick={() => void review('asr')}>
          {busy === 'asr' ? '核对中…' : view.phase === 'paused' ? '继续录音并转写' : '录音并实时转写'}
        </Button>}
        {activeCloud && <Button variant="danger" onClick={recorder.stopSending}>停止发送音频</Button>}
      </div>
      {!cloud && <p>{canStart ? '先核对接收方和模型，授权后只发送接下来录到的声音。' :
        here && view.phase === 'recording' ? '当前仅录音。请先暂停，再选择继续录音并转写。' :
        view.phase === 'permission' ? '请在浏览器中核对麦克风权限。' : '请先下载并清除原课堂中的录音，再开始新的一段。'}</p>}
      {activeCloud && <p className={styles.wrap}>本次转写由 {view.cloudTarget} 处理。可随时停止发送，本机录音将独立保留。</p>}
      {cloud === 'streaming' && !lines.length && !partial && <p role="status">等待第一句字幕…</p>}
      {here && view.cloudError && <p role="alert">{view.cloudError} {view.phase === 'recording' ? '本机录音仍在继续。' : '已录声音仍可在本机核对。'}</p>}
      {problem?.mode === 'asr' && <p role="alert">{problem.text}</p>}
      {!!(lines.length || partial) && <>
        <div className={styles.captionList} aria-label="本次字幕" role="region" tabIndex={0} ref={list}
          onScroll={({ currentTarget: el }) => { follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16; }}>
          {lines.length > shown && <Button variant="ghost" onClick={() => { follow.current = false; setShown(count => count + 30); }}>显示更早的字幕</Button>}
          {lines.slice(-shown).map((line, i) => <div key={Math.max(0, lines.length - shown) + i} className={styles.caption}>
            <span>{line}</span>
            <button type="button" disabled={!!busy} onClick={() => add(line)}>加入提问</button>
          </div>)}
          {partial && <div className={styles.partial}>暂定 · {partial}</div>}
        </div>
        <div className={styles.actions}>
          <Button variant="secondary" onClick={() => {
            try { download(lines, partial); }
            catch { setProblem({ mode: 'asr', text: '无法下载，请选中需要的字幕并复制。' }); }
          }}>下载字幕</Button>
          <p>仅本页暂存，刷新或清除录音后丢失。</p>
        </div>
      </>}
    </section>
    <section className={styles.panel} aria-label="AI 问答">
      <div className={styles.row}><h2 className={styles.heading}>AI 问答</h2>
        <span className={styles.meta}>按次确认</span></div>
      <p className={styles.wrap}>{busy === 'asking' ? '本次提问由 ' + askTarget + ' 处理。' :
        '只发送本次问题和你选中的文字。不会自动附带课堂内容、录音或历史问答。'}</p>
      <label className={styles.field}>提问内容
        <textarea rows={2} value={question} maxLength={512} placeholder="这节课有哪些关键结论？"
          disabled={!!busy} onChange={event => setQuestion(event.target.value)} />
      </label>
      <label className={styles.field}>补充材料（可选）
        <textarea rows={3} value={context} maxLength={4000} placeholder="从字幕中选择，或粘贴需要解释的文字"
          disabled={!!busy} onChange={event => setContext(event.target.value)} />
      </label>
      <div className={styles.row}>
        <span className={styles.meta}>问题 {question.length}/512 · 材料 {context.length}/4000</span>
        <Button disabled={disabled || !!busy || !question.trim()} onClick={() => void review('ai')}>
          {busy === 'ai' ? '核对中…' : busy === 'asking' ? '正在回答…' : '核对发送内容'}
        </Button>
      </div>
      {problem?.mode === 'ai' && <p role="alert">{problem.text}</p>}
      {answer && <div className={styles.answer} role="status"><strong>本次回答</strong>
        <div>{answer}</div><p>{askTarget} · AI 可能出错。回答仅本页显示，请核对后复制保存。</p></div>}
    </section>
    {preview?.mode === 'asr' && canStart && !disabled && <Dialog open title="本次云端实时转写"
      description={'准备在「' + title + '」录音并转写。仅发送本次开麦后的声音。'} onOpenChange={open => { if (!open) pause(); }}>
      <p className={styles.wrap}>接收方为 <strong>{preview.config.host}</strong>，转写模型为 {preview.config.model}。{disclosure}</p>
      <p>音频经本站实时转发，本站不保存原音。WAV 和字幕暂存在本页，刷新前请先下载。暂停后继续转写需要再次同意。</p>
      <label className={styles.check}><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)}/>
        我已获发言者许可，同意本次实时转写</label>
      <div className={styles.actions}>
        <Button variant="ghost" onClick={pause}>取消</Button>
        <Button disabled={!confirmed} onClick={event => {
          if (!confirmed || !visible()) return;
          setPreview(null); setConfirmed(false);
          void recorder.start(classId, event.nativeEvent, { api, offer: { classId, config: preview.config, confirmed: true } });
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
