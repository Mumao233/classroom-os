import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { IconAdjustmentsHorizontal, IconMicrophone, IconPlayerPauseFilled, IconPlayerStopFilled } from '@tabler/icons-react';
import type { LiveClassroom } from '../app/live-classroom';
import type { AuthClient } from '../api/auth-client';
import { createAlphaCloudClient, type AlphaCloudClient, type CloudSessionEvents } from '../api/alpha-cloud';
import { ALPHA_BETA } from '../app/access';
import { AlphaCloudPanel } from './AlphaCloudPanel';
import { backgroundGrant, useBackgroundPreference, watchBackgroundRevocation } from './background-preference';
import type { components } from '../generated/openapi';
import { Button, Dialog } from '../ui';
import type { Recorder, RecordingRoom } from './local-recording';
import styles from './LocalRecordingPanel.module.css';

export { createLocalRecordingRoom } from './local-recording';

const Recording = createContext<Recorder | null>(null);
const Background = createContext(false);
export const useLocalRecorder = () => useContext(Recording);
const Cloud = createContext<AlphaCloudClient | null>(null);
export const useAlphaCloudClient = () => useContext(Cloud);
type Session = components['schemas']['SessionContext'];

export function LocalRecordingHost({ room, client, session, children, locked = false, sessionEvents }: {
  room: LiveClassroom; client: Pick<AuthClient, 'holds' | 'subscribeSession'> & Partial<Pick<AuthClient, 'csrf'>>;
  session: Session; children: ReactNode; locked?: boolean; sessionEvents?: CloudSessionEvents;
}) {
  const { localRecorder } = room as RecordingRoom;
  // SessionWorkspace is keyed by identity. Re-verification updates the session
  // object in place without ending the recording of that same identity.
  const [identity] = useState(session);
  const { enabled } = useBackgroundPreference(identity.user.id);
  useLayoutEffect(() => {
    localRecorder.setBackgroundAllowed(enabled);
  }, [enabled, localRecorder]);
  const [api] = useState(() => ALPHA_BETA ? createAlphaCloudClient(() =>
    client.holds(identity) && client.csrf === identity.csrf_token ? identity.csrf_token : null, fetch, sessionEvents) : null);
  const { pathname } = useLocation();
  useSyncExternalStore(room.subscribe, room.version);
  const view = localRecorder.snapshot();
  const target = view.classId && '/classrooms/' + encodeURIComponent(view.classId) + '/live';
  useLayoutEffect(() => {
    if (locked && view.classId) localRecorder.leave(view.classId);
  }, [locked, localRecorder, view.classId]);
  useLayoutEffect(() => {
    const owns = () => client.holds(identity);
    const detach = localRecorder.attach(owns, () => backgroundGrant(identity.user.id));
    const unwatch = watchBackgroundRevocation(identity.user.id, () => localRecorder.setBackgroundAllowed(false));
    const off = client.subscribeSession(() => { if (!owns()) localRecorder.clear(); });
    // A document restored by Back must not contain the preceding login's audio.
    window.addEventListener('pagehide', localRecorder.clear);
    window.addEventListener('offline', localRecorder.stopSending);
    const hidden = () => {
      if (document.visibilityState === 'visible') return;
      localRecorder.hidden();
    };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      off();
      unwatch();
      window.removeEventListener('pagehide', localRecorder.clear);
      window.removeEventListener('offline', localRecorder.stopSending);
      document.removeEventListener('visibilitychange', hidden);
      detach();
    };
  }, [localRecorder, client, identity]);
  return <Recording.Provider value={localRecorder}>
    {target && view.bytes > 0 && pathname !== target && <aside className={styles.notice} role="status">
      录音仅暂存在此标签页，刷新或退出后无法恢复。<Link to={target}>回原课堂下载</Link>
    </aside>}
    <Cloud.Provider value={locked ? null : api}>
      <Background.Provider value={enabled}>{children}</Background.Provider>
    </Cloud.Provider>
  </Recording.Provider>;
}

const captions = {
  idle: '尚未开始', permission: '等待麦克风授权', recording: '录音中',
  finishing: '正在整理录音', paused: '已暂停', stopped: '已停止',
};

function duration(bytes: number) {
  const seconds = Math.floor(bytes / 32_000);
  return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':');
}

/** A withdrawn session or a route change also stops a player that has already buffered its source. */
function Playback({ url }: { url: string }) {
  const audio = useRef<HTMLAudioElement>(null);
  useLayoutEffect(() => {
    const player = audio.current!;
    player.disableRemotePlayback = true;
    player.src = url;
    const pause = () => { if (document.visibilityState !== 'visible') player.pause(); };
    document.addEventListener('visibilitychange', pause);
    return () => {
      document.removeEventListener('visibilitychange', pause);
      player.pause();
      player.removeAttribute('src');
      player.load();
    };
  }, [url]);
  return <audio ref={audio} controls preload="metadata" aria-label="回放本机录音"/>;
}

export function LocalRecordingPanel({ classId, title, disabled }: { classId: string; title: string; disabled: boolean }) {
  const recorder = useContext(Recording);
  const api = useAlphaCloudClient();
  const background = useContext(Background);
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  if (!recorder) return null;
  return <>
    <Controls key={classId} recorder={recorder} classId={classId} title={title} disabled={disabled} setTarget={setTarget}/>
    {api && <div className={styles.columns}><AlphaCloudPanel key={'cloud-' + classId} recorder={recorder} api={api}
      classId={classId} title={title} disabled={disabled} controlsTarget={target} background={background}/></div>}
  </>;
}

const BAR_COUNT = 24;
const BAR_MS = 25;

/** Scroll the last 600 ms of measured levels without publishing React state or reading layout. */
function Waveform({ recorder }: { recorder: Recorder }) {
  const meter = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bars = Array.from(meter.current!.children) as HTMLElement[];
    const history = new Float32Array(BAR_COUNT);
    const last = new Int16Array(BAR_COUNT);
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let frame = 0, previous = 0, offset = 0, level = 0;
    const tick = (now: number) => {
      if (document.visibilityState !== 'visible' || recorder.snapshot().phase !== 'recording') return;
      const elapsed = previous ? Math.min(100, now - previous) : 16;
      previous = now;
      const target = recorder.readLevel();
      // Quick attack for syllables, slower release between them.
      level += (target - level) * (1 - Math.exp(-elapsed / (target > level ? 20 : 65)));
      offset += elapsed;
      while (offset >= BAR_MS) {
        history.copyWithin(0, 1);
        history[BAR_COUNT - 1] = level;
        offset -= BAR_MS;
      }
      for (let i = 0; i < BAR_COUNT; i++) {
        const next = i + 1 < BAR_COUNT ? history[i + 1] : level;
        const value = history[i] + (next - history[i]) * offset / BAR_MS;
        const height = Math.round(30 + 200 * value);
        if (last[i] === height) continue;
        last[i] = height;
        bars[i].style.transform = 'scaleY(' + height / 230 + ')';
      }
      frame = requestAnimationFrame(tick);
    };
    const stop = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = previous = offset = level = 0;
      history.fill(0);
      last.fill(0);
      for (const bar of bars) bar.style.removeProperty('transform');
    };
    const sync = () => {
      stop();
      if (!reduced?.matches && document.documentElement.dataset.effects !== 'reduced'
          && document.visibilityState === 'visible' && typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(tick);
      }
    };
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-effects'] });
    reduced?.addEventListener('change', sync);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      observer.disconnect();
      reduced?.removeEventListener('change', sync);
      document.removeEventListener('visibilitychange', sync);
      stop();
    };
  }, [recorder]);
  return <div ref={meter} className={styles.meter} data-testid="live-waveform" aria-hidden="true">
    {Array.from({ length: BAR_COUNT }, (_, i) => <i key={i}/>)}
  </div>;
}

function Controls({ recorder, classId, title, disabled, setTarget }: { recorder: Recorder; classId: string; title: string; disabled: boolean; setTarget: (target: HTMLDivElement | null) => void }) {
  const view = useSyncExternalStore(recorder.subscribe, recorder.snapshot);
  const [dialog, setDialog] = useState<'record' | 'discard' | null>(null);
  const background = useContext(Background);
  useLayoutEffect(() => {
    const cancel = () => { if (document.visibilityState !== 'visible') setDialog(null); };
    document.addEventListener('visibilitychange', cancel);
    return () => document.removeEventListener('visibilitychange', cancel);
  }, []);
  useLayoutEffect(() => () => recorder.leave(classId), [recorder, classId]);
  useLayoutEffect(() => { if (disabled) recorder.leave(classId); }, [disabled, recorder, classId]);
  if (view.bytes && view.classId !== classId) return <section className={styles.console}>
    <p>另一节课堂仍有录音，请先回原课堂下载并清除暂存。</p>
  </section>;
  const { phase, bytes, url } = view;
  const held = phase === 'paused' || phase === 'stopped';
  return <section className={styles.console} aria-label="本机录音" data-phase={phase}>
    <div className={styles.pill}>
      <div className={styles.clock} title={captions[phase]}>
        <i aria-label={captions[phase]}/>
        <span className={styles.time} aria-label="已录时长">{duration(bytes)}</span>
      </div>
      {phase === 'recording' && <Waveform recorder={recorder}/>}
      {(phase === 'idle' || phase === 'paused') && <button type="button" disabled={disabled || view.cloud === 'finishing'}
        aria-label={phase === 'idle' ? '开始录音' : '继续录音'} onClick={() => setDialog('record')}>
        <IconMicrophone size={17}/>{phase === 'idle' ? '仅录音' : '继续录音'}
      </button>}
      <div className={styles.cloudButtons} ref={setTarget}/>
      {phase === 'permission' && <button type="button" onClick={() => void recorder.finish(false, '已取消授权请求。')}>取消等待</button>}
      {phase === 'recording' && <button type="button" aria-label="暂停" title="暂停" onClick={() => void recorder.finish(false)}><IconPlayerPauseFilled size={15}/></button>}
      {(phase === 'recording' || phase === 'paused') && <button type="button" aria-label="停止录音" title="停止录音" onClick={() => void recorder.finish(true)}><IconPlayerStopFilled size={15}/></button>}
      <button type="button" popoverTarget="local-details" aria-label="录音说明" title="录音说明"><IconAdjustmentsHorizontal size={18}/></button>
    </div>
    <p>{captions[phase]} · {view.cloud === 'streaming' ? '正在实时转写' : view.cloud === 'connecting' ? '连接转写服务中' : view.cloud === 'finishing' ? '正在接收尾句' : '原音仅暂存本页'}</p>
    {held && <div className={styles.playback}>
      {url && <Playback url={url}/>}
      <div className={styles.actions}>
        {held && !url && <Button variant="secondary" onClick={recorder.preview}>重新生成回放</Button>}
        {url && <a className={styles.download} href={url} download="课堂录音.wav">下载 WAV</a>}
        {held && <Button variant="ghost" onClick={() => setDialog('discard')}>清除暂存</Button>}
      </div>
    </div>}
    {view.classId === classId && view.message && <p role="status">{view.message}</p>}
    {held && <p>请下载并核对文件，刷新、关闭或退出后无法找回。</p>}
    <aside popover="auto" id="local-details" className={styles.info}>
      <strong>本机录音</strong>
      <p>每段最多 120 分钟，离开课堂会停麦。录音仅在此标签页暂存，关闭前请下载 WAV。</p>
      <p>{phase === 'recording'
        ? view.background ? view.cloudBackground ? '本次允许后台录音和转写。' : '本次仅允许在后台录音，不会在后台转写。'
          : '本次切到后台会停麦。'
        : background ? '新录音允许在后台继续。' : '后台录音已关闭，切到后台会停麦。'}锁屏或系统挂起浏览器可能中断录音。</p>
      <p>选择「仅录音」不会发送音频。实时转写需单独授权，只发送接下来录到的声音，断线后不会自动补传。</p>
      <button type="button" popoverTarget="local-details" popoverTargetAction="hide">知道了</button>
    </aside>
    {dialog === 'record' && !disabled && <Dialog open title="本次麦克风授权" onOpenChange={open => { if (!open) setDialog(null); }}
      description={'即将在「' + title + '」录音。请确认已获得发言者许可。暂停后继续录音需要再次授权。'}>
      <p>声音只暂存在本页，不会发送给服务器或第三方。页面意外关闭、会话失效或设备内存不足都可能导致录音丢失，请及时下载。</p>
      <p>{background ? '切换标签页、最小化或切换应用后仍会录音。锁屏或系统挂起浏览器可能导致录音中断。' : '切到后台会停止录音，返回后不会自动开麦。'}</p>
      <div className={styles.actions}>
        <Button variant="ghost" onClick={() => setDialog(null)}>取消</Button>
        <Button onClick={event => {
          setDialog(null);
          if (document.visibilityState === 'visible') void recorder.start(classId, event.nativeEvent, undefined, background);
        }}>允许本次使用麦克风</Button>
      </div>
    </Dialog>}
    {dialog === 'discard' && held && <Dialog open title="清除这段录音？" onOpenChange={open => { if (!open) setDialog(null); }}
      description="清除后，本页的录音、字幕、书签、意群笔记、问答和未发送的问题都将丢失。随手记和已下载的文件不受影响。">
      <div className={styles.actions}>
        <Button variant="secondary" onClick={() => setDialog(null)}>保留录音</Button>
        <Button variant="danger" onClick={() => { setDialog(null); recorder.clear(); }}>确认清除</Button>
      </div>
    </Dialog>}
  </section>;
}
