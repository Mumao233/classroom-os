import { useLayoutEffect, useRef, useState } from 'react';
import { IconFileMusic, IconFileText, IconUpload } from '@tabler/icons-react';
import { cloudError, type CloudStatus } from '../api/alpha-cloud';
import { useAppData, useInvalidateAccount } from '../features/data';
import { useReviewLibrary } from '../features/review';
import { Button, Dialog } from '../ui';
import { useAlphaCloudClient, useLocalRecorder } from './LocalRecordingPanel';
import { LessonAudioError, lessonStreams, prepareAudio, transcribeAudio, type PreparedAudio } from './lesson-audio';
import { generateLessonNotes, lessonCallCount, LESSON_MAX_CALLS, prepareLessonSave } from './lesson-notes';
import pages from '../pages/pages.module.css';
import s from './LessonDialog.module.css';

type Props = {
  classId: string; title: string; mode: 'upload' | 'end' | 'review';
  disabled: boolean; close: (leaving?: boolean) => void; review: () => void;
};
type Source = { label: string; audio: PreparedAudio; text?: never; stored?: never }
  | { label: string; text: string; stored: boolean; audio?: never };
type Offer = { source: Source; status: CloudStatus };
type Save = { job: ReturnType<typeof prepareLessonSave>; kind: '原文' | '课堂笔记' };
const duration = (n: number) => Math.floor(n / 60) + ' 分 ' + Math.floor(n % 60) + ' 秒';
const active = () => document.visibilityState === 'visible' && navigator.onLine !== false;

export function LessonDialog({ classId, title, mode, disabled, close, review }: Props) {
  const app = useAppData();
  const refresh = useInvalidateAccount();
  const api = useAlphaCloudClient();
  const recorder = useLocalRecorder();
  const local = recorder?.snapshot();
  const here = local?.classId === classId && local.phase === 'stopped' ? local : null;
  const captions = here?.captions.join('\n').trim();
  const notes = useReviewLibrary({ class_session_id: classId, kind: 'note' }, mode !== 'upload' && !disabled);
  const choices = notes.isError ? [] : notes.data?.items.filter(item => item.class_session_id === classId
    && item.kind === 'note' && item.source_status !== 'unavailable' && item.latest_personal_revision_id) ?? [];
  const [offer, setOffer] = useState<Offer>();
  const [agreed, setAgreed] = useState(false);
  const [background, setBackground] = useState(false);
  const [onlyText, setOnlyText] = useState(false);
  const [busy, setBusy] = useState('');
  const [ratio, setRatio] = useState(0);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [pending, setPending] = useState<Save>();
  const [excerpt, setExcerpt] = useState('');
  const [partial, setPartial] = useState<readonly string[]>([]);
  const [finished, setFinished] = useState(false);
  const request = useRef<AbortController | null>(null);
  const audio = useRef<PreparedAudio | null>(null);
  const allowHidden = useRef(false);
  const blocked = disabled || !api || !app.online || !!app.revocation?.isClassRevoked(classId);
  const file = useRef<HTMLInputElement>(null);
  const stop = (notice: string) => {
    const current = request.current;
    request.current = null;
    current?.abort();
    audio.current?.dispose();
    audio.current = null;
    setBusy(''); setAgreed(false); setOffer(undefined); setBackground(false);
    if (current) setError(notice + ' 已发出的内容无法撤回，可能已计费。不会自动重试。');
  };

  useLayoutEffect(() => {
    const offline = () => stop('网络已断开。');
    const hide = () => {
      if (document.visibilityState !== 'visible' && !allowHidden.current && request.current) stop('页面已离开前台，处理已停止。');
    };
    const leave = () => { stop('页面已关闭。'); close(true); };
    const warn = (event: BeforeUnloadEvent) => {
      if (request.current || pending) { event.preventDefault(); event.returnValue = true; }
    };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('offline', offline);
    window.addEventListener('pagehide', leave);
    window.addEventListener('beforeunload', warn);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('offline', offline);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('beforeunload', warn);
    };
  }, [pending, close]);
  useLayoutEffect(() => {
    if (blocked) stop('当前课堂或账号不可用。');
    return () => {
      request.current?.abort();
      request.current = null;
      audio.current?.dispose();
      audio.current = null;
    };
  }, [classId, blocked, app.accountKey]);

  const check = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (app.revocation?.isClassRevoked(classId) || (!active() && !allowHidden.current)) throw new Error();
  };
  const run = async (task: (signal: AbortSignal) => Promise<void>, hidden = false) => {
    if (request.current || blocked || !active()) return;
    const ctl = request.current = new AbortController();
    allowHidden.current = hidden;
    setError(''); setRatio(0);
    try { await task(ctl.signal); }
    catch (e) {
      if (request.current === ctl) {
        audio.current?.dispose();
        audio.current = null;
        setError(e instanceof LessonAudioError ? e.message : cloudError(e));
      }
    } finally {
      if (request.current === ctl) { request.current = null; setBusy(''); allowHidden.current = false; }
    }
  };
  const choose = (load: (signal: AbortSignal) => Promise<Source>) => run(async signal => {
    setBusy('正在读取材料和服务设置'); setOffer(undefined); setAgreed(false);
    setBackground(false); setExcerpt(''); setOnlyText(false); setPartial([]);
    audio.current?.dispose();
    audio.current = null;
    const source = await load(signal).catch(e => {
      if (e instanceof LessonAudioError) throw e;
      throw new LessonAudioError('无法读取这份材料，请重新选择。没有发送音频或文字。');
    });
    if (signal.aborted) { source.audio?.dispose(); return; }
    audio.current = source.audio ?? null;
    const status = await api!.status(signal).catch(() => {
      throw new LessonAudioError('无法核对服务设置，请稍后再试。没有发送音频或文字。');
    });
    check(signal);
    if (source.audio && (!status.asr.configured || status.asr.host !== 'dashscope.aliyuncs.com')) {
      source.audio.dispose(); audio.current = null;
      setError('录音文件需要阿里云北京区实时转写。当前未配置或已暂停，没有上传音频。');
      return;
    }
    setOnlyText(!status.ai.configured && !!source.audio);
    setOffer({ source, status });
  });
  const chooseFile = (input: File) => choose(async signal => ({
    label: input.name, audio: await prepareAudio(input, signal),
  }));
  const chooseNote = (id: string) => {
    const item = choices.find(note => note.id === id);
    if (!item) return;
    void choose(async signal => {
      const doc = await app.api.reviewDocument(id, signal);
      if (doc.id !== id || doc.class_session_id !== classId || doc.kind !== 'note' || doc.source_status === 'unavailable'
        || !doc.latest_personal_revision_id || doc.latest_personal_revision_id !== item.latest_personal_revision_id) {
        throw new Error();
      }
      const rev = await app.api.reviewRevision(doc.latest_personal_revision_id, signal);
      if (rev.id !== doc.latest_personal_revision_id || rev.document_id !== id || rev.kind !== 'personal'
        || !rev.body_markdown?.trim()) throw new Error();
      return { label: doc.title || '已保存的文字', text: rev.body_markdown, stored: true };
    });
  };
  const save = async (intent: Save, signal: AbortSignal) => {
    check(signal);
    setBusy('正在保存' + intent.kind); setPending(intent); setRatio(0);
    try {
      await intent.job.save(signal, (n, total) => { if (!signal.aborted) setRatio(n / total); });
      check(signal);
    } catch {
      if (!signal.aborted) setError(intent.kind + '的保存结果待核对。请使用下方按钮核对原请求，关闭后请先查看本课资料。');
      return false;
    }
    setPending(undefined);
    setSaved(prev => prev + (prev ? ' ' : '') + intent.kind + '已保存。');
    void refresh();
    return true;
  };
  const start = () => {
    if (!offer || !agreed || !api) return;
    const { source, status } = offer;
    const ai = !onlyText;
    void run(async signal => {
      setOffer(undefined); setAgreed(false);
      let text: string;
      if (source.audio) {
        setBusy('正在转写'); setExcerpt('');
        const input = source.audio;
        try {
          text = await transcribeAudio(input, api, { classId, config: status.asr, confirmed: true }, signal,
            (seconds, lines) => {
              if (signal.aborted) return;
              setRatio(Math.min(1, seconds / input.seconds));
              setBusy('已发送 ' + duration(seconds) + '，共 ' + duration(input.seconds));
              setExcerpt(lines.slice(-2).join('\n'));
              setPartial(lines);
            });
        } finally { input.dispose(); if (audio.current === input) audio.current = null; }
      } else text = source.text;
      check(signal);
      setPartial([]);
      if (!source.stored) {
        const label = source.audio ? '录音转写' : '课堂字幕';
        if (!await save({ kind: '原文', job: prepareLessonSave(app.api, classId, label + ' · ' + title, text) }, signal)) return;
      }
      check(signal);
      if (ai) {
        const count = lessonCallCount(text);
        if (count < 1 || count > LESSON_MAX_CALLS) {
          setError('原文过长或含不支持的字符，请从本课资料中分段整理后再生成。'); return;
        }
        setBusy('正在生成课堂笔记'); setRatio(0);
        const notes = await generateLessonNotes(text, api, { classId, config: status.ai, confirmed: true }, signal,
          (n, total) => {
            if (!signal.aborted) { setBusy('正在整理课堂笔记 · ' + n + ' / ' + total); setRatio(n / total); }
          });
        check(signal);
        if (!await save({ kind: '课堂笔记', job: prepareLessonSave(app.api, classId, 'AI 课堂笔记 · ' + title, notes) }, signal)) return;
      }
      setFinished(true);
    }, background);
  };

  const source = offer?.source;
  const count = source?.text ? lessonCallCount(source.text) : null;
  const canGenerate = !!offer?.status.ai.configured && (count === null || (count > 0 && count <= LESSON_MAX_CALLS));
  const prompt = mode === 'end';
  const canChoose = !blocked && !busy && !pending && !saved && !finished && !partial.length;
  const dismiss = () => {
    if (busy) { stop('处理已停止。'); return; }
    close();
  };
  return <Dialog open onOpenChange={open => { if (!open) dismiss(); }}
    title={prompt ? '生成本节课的课堂笔记？' : mode === 'upload' ? '上传录音' : '整理课堂笔记'}
    description={title + ' · ' + (prompt ? '本节课已结束。选择一份材料，也可以稍后从本课复习中整理。'
      : '只处理你选中的材料，结果另存到本课资料。')}>
    <div className={s.flow}>
      {canChoose && !offer && <>
        {mode !== 'upload' && <>
          {captions && <Button variant="secondary" onClick={() => void choose(async () => ({
            label: '本节已定稿字幕', text: captions, stored: false,
          }))}><IconFileText size={18}/>用本节字幕生成</Button>}
          {here?.cloud === 'interrupted' && <p>转写曾中断，已定稿字幕可能不完整。</p>}
          {here && here.bytes > 0 && <Button variant="secondary" onClick={() => {
            const wav = recorder?.lessonAudio(classId);
            if (wav) void chooseFile(wav);
            else setError('没有可用的本节录音。请从设备选择文件。');
          }}><IconFileMusic size={18}/>使用本节录音 · {duration(here.bytes / 32000)}</Button>}
          {choices.length > 0 && <label className={pages.field}>从本课资料选择原文
            <select defaultValue="" onChange={event => chooseNote(event.target.value)}>
              <option value="" disabled>选择一篇已保存的笔记</option>
              {choices.map(item => <option key={item.id} value={item.id}>{item.title || '未命名'} · {new Date(item.created_at).toLocaleString()}</option>)}
            </select>
          </label>}
          {notes.isError && <p role="alert">未能读取本课资料，请稍后在复习页重试。</p>}
        </>}
        <input hidden type="file" ref={file} aria-label="选择录音文件" accept=".wav,.mp3,.m4a,audio/wav,audio/mpeg,audio/mp4"
          onChange={event => {
            const picked = event.target.files?.[0];
            event.target.value = '';
            if (picked) void chooseFile(picked);
          }}/>
        <button type="button" className={s.pick} onClick={() => file.current?.click()}>
          <IconUpload size={24}/><strong>从设备选择录音</strong>
          <span>16 位 PCM WAV · 最长 2 小时</span>
          <span>MP3 或 M4A 需浏览器支持，最大 256 MiB</span>
        </button>
        <p>选择文件只在本机读取，不会开启麦克风。转写需保持页面打开，耗时接近录音时长。</p>
      </>}
      {blocked && <p role="alert">当前无法处理，请联网并确认仍有本课访问权限。</p>}
      {offer && !busy && <div className={s.flow}>
        <div className={s.info}>
          <strong>{offer.source.label}</strong>
          {offer.source.audio ? <>
            <p>时长约 {duration(offer.source.audio.seconds)}。按接近原速转写，请保持页面打开。</p>
            {lessonStreams(offer.source.audio.seconds) > 1 && <p>长录音分两次连接转写服务，前 90 分钟和余下部分各处理一次。分界处可能断句。</p>}
            <p>音频分段发给阿里云北京区<br/>{offer.status.asr.host} · {offer.status.asr.model}</p>
            <p>本站不保存原音。定稿文字将保存到你的本课资料。</p>
          </> : <>
            <details><summary>预览将发送的全文</summary><pre>{offer.source.text}</pre></details>
            {!offer.source.stored && <p>已定稿字幕将另存到本课资料。不包含未定稿字幕、随手记或问答。</p>}
          </>}
          {!onlyText && canGenerate && <p>将{offer.source.audio ? '全部定稿文字' : '以上文字'}分段发给 AI 问答服务，自动生成并保存课堂笔记。<br/>
            {offer.status.ai.host} · {offer.status.ai.model} · {count === null ? '最多 ' + LESSON_MAX_CALLS : count} 次请求</p>}
          {!canGenerate && <p>{!offer.status.ai.configured ? 'AI 问答尚未配置或已暂停。' : '这份材料超出单次整理范围，请拆分后再试。'}</p>}
        </div>
        {offer.source.audio && canGenerate && <label><input type="checkbox" checked={onlyText}
          onChange={event => { setOnlyText(event.target.checked); setAgreed(false); }}/>仅转写，不生成 AI 笔记</label>}
        <p>服务商可能留存输入并收取费用。请勿发送敏感内容。中断后不会自动重发。</p>
        <label><input type="checkbox" checked={background}
          onChange={event => { setBackground(event.target.checked); setAgreed(false); }}/>
          切到后台时继续处理并发送材料。未勾选时切出会中断。</label>
        <label><input type="checkbox" checked={agreed} onChange={event => setAgreed(event.target.checked)}/>
          我已获发言者许可，有权发送这份材料，同意本次按上述范围处理和保存。</label>
        <div className={s.actions}>
          <Button variant="ghost" onClick={() => stop('')}>重新选择</Button>
          <Button disabled={blocked || !agreed || (!onlyText && !canGenerate)} onClick={start}>
            {onlyText ? '转写并保存' : offer.source.audio ? '转写并生成笔记' : '生成课堂笔记'}
          </Button>
        </div>
      </div>}
      {busy && <div className={s.info}>
        <strong role="status">{busy}</strong>
        <progress aria-label="当前处理进度" max={1} value={ratio}/>
        {excerpt && <p>{excerpt}</p>}
        <p>请保持页面打开，停止后不会自动重试。</p>
      </div>}
      {saved && <strong role="status">{saved}</strong>}
      {finished && <p>请在本课资料中核对原文和公式。AI 生成的内容可能有误。</p>}
      {error && <p role="alert">{error}</p>}
      {partial.length > 0 && !busy && !pending && !finished && !blocked && <>
        <p>已收到 {partial.length} 条定稿，录音未处理完。可单独保存这些文字，不会调用 AI。</p>
        <Button variant="secondary" onClick={() => void run(async signal => {
          const job = prepareLessonSave(app.api, classId, '录音转写（不完整） · ' + title, partial.join('\n'));
          if (await save({ kind: '原文', job }, signal)) setFinished(true);
        })}>保存已有转写</Button>
      </>}
      <div className={s.actions}>
        {busy ? <Button variant="secondary" onClick={dismiss}>停止处理</Button> : <>
          {pending && <Button disabled={blocked} onClick={() => void run(async signal => {
            if (await save(pending, signal)) setFinished(true);
          })}>核对并保存{pending.kind}</Button>}
          {saved || finished ? <Button onClick={review}>查看本课资料</Button>
            : !offer && <Button variant="ghost" onClick={dismiss}>{prompt ? '暂不生成' : '关闭窗口'}</Button>}
        </>}
      </div>
    </div>
  </Dialog>;
}
