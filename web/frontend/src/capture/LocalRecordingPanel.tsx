import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import type { LiveClassroom } from '../app/live-classroom';
import type { AuthClient } from '../api/auth-client';
import { createAlphaCloudClient, type AlphaCloudClient } from '../api/alpha-cloud';
import { ALPHA_BETA } from '../app/access';
import { AlphaCloudPanel } from './AlphaCloudPanel';
import type { components } from '../generated/openapi';
import { Button, Dialog, StatusBadge } from '../ui';
import type { Recorder, RecordingRoom } from './local-recording';
import styles from './LocalRecordingPanel.module.css';

export { createLocalRecordingRoom } from './local-recording';

const Recording = createContext<Recorder | null>(null);
const Cloud = createContext<AlphaCloudClient | null>(null);
export const useAlphaCloudClient = () => useContext(Cloud);
type Session = components['schemas']['SessionContext'];

export function LocalRecordingHost({ room, client, session, children, locked = false }: {
  room: LiveClassroom; client: Pick<AuthClient, 'holds' | 'subscribeSession'> & Partial<Pick<AuthClient, 'csrf'>>;
  session: Session; children: ReactNode; locked?: boolean;
}) {
  const { localRecorder } = room as RecordingRoom;
  // SessionWorkspace is keyed by identity. Re-verification updates the session
  // object in place without ending the recording of that same identity.
  const [identity] = useState(session);
  const [api] = useState(() => ALPHA_BETA ? createAlphaCloudClient(() =>
    client.holds(identity) && client.csrf === identity.csrf_token ? identity.csrf_token : null) : null);
  const { pathname } = useLocation();
  useSyncExternalStore(room.subscribe, room.version);
  const view = localRecorder.snapshot();
  const target = view.classId && '/classrooms/' + encodeURIComponent(view.classId) + '/live';
  useLayoutEffect(() => {
    if (locked && view.classId) localRecorder.leave(view.classId);
  }, [locked, localRecorder, view.classId]);
  useLayoutEffect(() => {
    const owns = () => client.holds(identity);
    const detach = localRecorder.attach(owns);
    const off = client.subscribeSession(() => { if (!owns()) localRecorder.clear(); });
    // A document restored by Back must not contain the preceding login's audio.
    window.addEventListener('pagehide', localRecorder.clear);
    window.addEventListener('offline', localRecorder.stopSending);
    const hidden = () => { if (document.visibilityState !== 'visible') localRecorder.stopSending(); };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      off();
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
    <Cloud.Provider value={locked ? null : api}>{children}</Cloud.Provider>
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
  if (!recorder) return null;
  return <>
    <Controls key={classId} recorder={recorder} classId={classId} title={title} disabled={disabled}/>
    {api && <AlphaCloudPanel key={'cloud-' + classId} recorder={recorder} api={api} classId={classId} title={title} disabled={disabled}/>}
  </>;
}

function Controls({ recorder, classId, title, disabled }: { recorder: Recorder; classId: string; title: string; disabled: boolean }) {
  const view = useSyncExternalStore(recorder.subscribe, recorder.snapshot);
  const [dialog, setDialog] = useState<'record' | 'discard' | null>(null);
  useLayoutEffect(() => () => recorder.leave(classId), [recorder, classId]);
  useLayoutEffect(() => { if (disabled) recorder.leave(classId); }, [disabled, recorder, classId]);
  if (view.bytes && view.classId !== classId) return null;
  const { phase, bytes, url } = view;
  const held = phase === 'paused' || phase === 'stopped';
  return <section className={styles.panel} aria-label="本机录音">
    <div className={styles.row}>
      <div className={styles.state}>
        <strong>本机录音</strong>
        <StatusBadge tone={phase === 'recording' ? 'recording' : 'neutral'}>{captions[phase]}</StatusBadge>
        <span className={styles.time} aria-label="已录时长">{duration(bytes)}</span>
      </div>
      <div className={styles.actions}>
        {(phase === 'idle' || phase === 'paused') && <Button disabled={disabled || view.cloud === 'finishing'} onClick={() => setDialog('record')}>
          {phase === 'idle' ? '开始录音' : '继续录音'}
        </Button>}
        {phase === 'permission' && <Button variant="secondary" onClick={() => void recorder.finish(false, '已取消授权请求。')}>取消等待</Button>}
        {phase === 'recording' && <Button variant="secondary" onClick={() => void recorder.finish(false)}>暂停</Button>}
        {(phase === 'recording' || phase === 'paused') && <Button variant="danger" onClick={() => void recorder.finish(true)}>停止录音</Button>}
        {held && !url && <Button variant="secondary" onClick={recorder.preview}>重新生成回放</Button>}
        {url && <a className={styles.download} href={url} download="课堂录音.wav">下载 WAV</a>}
        {held && <Button variant="ghost" onClick={() => setDialog('discard')}>清除暂存</Button>}
      </div>
    </div>
    {url && <Playback url={url}/>}
    {view.classId === classId && view.message && <p role="status">{view.message}</p>}
    <p>录音文件只在此标签页暂存。{held
      ? '请下载并核对文件，刷新、关闭或退出后无法找回。'
      : '本机录音默认不发送音频。每段最多 120 分钟，切到后台或离开课堂会停麦。'}</p>
    {dialog === 'record' && !disabled && <Dialog open title="本次麦克风授权" onOpenChange={open => { if (!open) setDialog(null); }}
      description={'即将在「' + title + '」录音。请确认已获得发言者许可。暂停后继续录音需要再次授权。'}>
      <p>声音只暂存在本页，不会发送给服务器或第三方。页面意外关闭、会话失效或设备内存不足都可能导致录音丢失，请及时下载。</p>
      <div className={styles.actions}>
        <Button variant="ghost" onClick={() => setDialog(null)}>取消</Button>
        <Button onClick={event => {
          setDialog(null);
          void recorder.start(classId, event.nativeEvent);
        }}>允许本次使用麦克风</Button>
      </div>
    </Dialog>}
    {dialog === 'discard' && held && <Dialog open title="清除这段录音？" onOpenChange={open => { if (!open) setDialog(null); }}
      description="未下载的录音和字幕将永久丢失。已保存到设备的文件不受影响。">
      <div className={styles.actions}>
        <Button variant="secondary" onClick={() => setDialog(null)}>保留录音</Button>
        <Button variant="danger" onClick={() => { setDialog(null); recorder.clear(); }}>确认清除</Button>
      </div>
    </Dialog>}
  </section>;
}
