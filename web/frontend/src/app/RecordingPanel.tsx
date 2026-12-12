import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuthClient } from '../api/auth-client';
import { HistoricalCache } from '../cache/historical-cache';
import { listRecordings, removeRecording, type LocalRecording } from '../cache/recording-pool';
import type { TrustedCache } from '../cache/trusted-cache';
import { CaptureClient } from '../capture/client';
import { CaptureError, sha256, type RecordingQueue } from '../capture/ports';
import { exportRecording, uploadRecording } from '../capture/recovery';
import { useAppData } from '../features/data';
import type { components } from '../generated/openapi';
import { listRecoverableKeys } from '../sync/historical-recovery';
import { Button, Input, Panel } from '../ui';
import { readExitPage } from './exit-page';
import { recordingOptions } from './RecordingAuthorization';
import styles from './AuthWorkbench.module.css';

type Session = components['schemas']['SessionContext'];
type Props = { session: Session; client: AuthClient; transport: typeof fetch; onChange: () => void };
type Action = 'export' | 'upload' | 'discard';
const date = (instant: string | number) => new Date(instant).toLocaleString('zh-CN');

function downloadWav(blob: Blob) {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `待传片段-${new Date().toISOString().slice(0, 10)}.wav`;
    link.click();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 60_000); }
}

/** Open a separate read window per action. A later sign-in must recover precisely this older key. */
async function openReader({ client, session }: Props, row: LocalRecording, password: string, mfa: string,
  signal: AbortSignal) {
  const { deviceId, classSessionId, epochId, keyId } = row;
  const current = deviceId === session.device_id;
  const source = current ? null : (await listRecoverableKeys(client)).find(key => key.scope === 'recording_recovery'
    && key.key_id === keyId && key.source_device_id === deviceId && key.class_session_id === classSessionId
    && key.capture_epoch_id === epochId && !key.requires_new_login);
  if ((!current && !source) || signal.aborted || !client.holds(session)) throw new CaptureError('LOCKED');
  const reader = source ? new HistoricalCache(client, source, recordingOptions) : client.createTrustedCache(recordingOptions);
  const close = () => reader.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    if (reader instanceof HistoricalCache) await reader.unlockScope('recording_recovery', password, mfa || undefined);
    else await reader.unlockScope('recording_recovery', password, mfa || undefined, classSessionId, epochId);
    if (signal.aborted || !client.holds(session)) throw new CaptureError('STALE_ACCOUNT');
    const deadline = reader.recordingDestroyAt(classSessionId, epochId);
    if (!deadline) throw new CaptureError('LEASE_CONFLICT');
    return { reader, deadline };
  } catch (error) { close(); throw error; }
}

/** The lock covers every tab using this key, including tabs in the middle of signing back in. */
async function exclusive(row: LocalRecording, work: () => Promise<string>) {
  if (!navigator.locks) return work();
  const id = await sha256(new TextEncoder().encode(row.keyId));
  return navigator.locks.request('classroom-os:recording:' + id, { ifAvailable: true }, lock => {
    if (!lock) throw new CaptureError('BUSY');
    return work();
  });
}

export function RecordingPanel(props: Props) {
  const { session, client, transport } = props;
  const { online, api, capture, classroom, revocation } = useAppData();
  const owner = session.user.id;
  const [rows, setRows] = useState<LocalRecording[]>([]);
  const [selected, setSelected] = useState<LocalRecording | null>(null);
  const [password, setPassword] = useState('');
  const [mfa, setMfa] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  const reset = () => { setSelected(null); setPassword(''); setMfa(''); setConfirmed(false); setDiscard(false); };
  const refresh = useCallback(async () => {
    const next = await listRecordings(owner);
    if (client.holds(session)) setRows(next);
  }, [client, owner, session]);
  useEffect(() => {
    if (!capture.active) void refresh().catch(() => setMessage('无法检查本地录音。请检查浏览器存储权限后重试。'));
  }, [capture.active, refresh]);
  useEffect(() => {
    const cancel = () => operation.current?.abort();
    const unsubscribe = client.subscribeSession(current => { if (current?.session_id !== session.session_id) cancel(); });
    window.addEventListener('pagehide', cancel);
    return () => { cancel(); unsubscribe(); window.removeEventListener('pagehide', cancel); };
  }, [client, session.session_id]);

  const run = async (row: LocalRecording, action: Action) => {
    if (operation.current || !client.holds(session)) return;
    const controller = new AbortController();
    const { signal } = controller;
    operation.current = controller;
    setBusy(true); setMessage(''); reset();
    const { classSessionId, epochId, keyId } = row;
    const current = () => !signal.aborted && client.holds(session);
    const check = () => { if (!current()) throw new CaptureError('STALE_ACCOUNT'); };
    const sameDevice = row.deviceId === session.device_id;
    const reportEmpty = () => client.request('/me/cache-pending', {
      device_id: session.device_id, key_id: keyId, pending_items: 0,
    }).catch(() => undefined);
    const processRow = async (queue?: RecordingQueue) => {
      check();
      if (action === 'discard') {
        // Remove only this local snapshot, including when the server already destroyed the envelope.
        await removeRecording(owner, row);
        queue?.discarded();
        if (sameDevice && current()) await reportEmpty();
        return '已从本浏览器删除本次待传片段。';
      }
      const { reader, deadline } = await openReader(props, row, password, mfa, signal);
      const authorized = (cache: TrustedCache) => {
        check();
        if (!cache.recordingReadable(classSessionId, epochId) || revocation?.isClassRevoked(classSessionId)
          || revocation?.isAudioRevoked(classSessionId, epochId))
          throw new CaptureError('LOCKED');
      };
      authorized(reader);
      if (action === 'export') {
        const blob = await exportRecording(reader, classSessionId, epochId);
        // A readable classroom can outlive its audio. Recheck the exact epoch after assembling the WAV.
        const verified = await api.checkRecordingExport(classSessionId, epochId, signal);
        if (verified.class_session_id !== classSessionId || verified.capture_epoch_id !== epochId
          || Date.parse(verified.recording_destroy_at) !== Date.parse(deadline)) throw new CaptureError('LOCKED');
        authorized(reader);
        downloadWav(blob);
        return `已生成 WAV，仅包含尚未确认上传的片段。请核对下载文件。原片段仍保留，最晚于 ${date(deadline)} 失去解密能力。`;
      }
      const uploader = new CaptureClient(client, (input, init) => {
        authorized(reader);
        return transport(input, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      }, false);
      const count = await uploadRecording(uploader, reader, classSessionId, epochId, () => client.serverClockOffset(), queue?.acknowledged);
      check();
      if ((await listRecordings(owner)).some(item => item.keyId === keyId)) throw new CaptureError('PENDING');
      check();
      // ACKs have already cleared the confirmed chunks. An advisory report can never undo them.
      if (sameDevice) await reportEmpty();
      else {
        await client.request(`/me/cache-recovery/${keyId}/resolve`, { outcome: 'synced', resolution_confirmed: true },
          { key: crypto.randomUUID() }).catch(() => undefined);
      }
      return `已确认补传 ${count} 个片段，未发起转写。`;
    };
    try {
      const result = await exclusive(row, async () => {
        const page = await readExitPage(session.session_id);
        check();
        if (page.audio.active || page.elsewhere !== false) throw new CaptureError('BUSY');
        const queue = sameDevice ? await classroom?.capture.takeRecording?.(classSessionId, epochId) : undefined;
        try { return await processRow(queue); }
        finally { queue?.release(); }
      });
      if (current()) setMessage(result);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (current()) setMessage(code === 'BUSY' || code === 'LEASE_CONFLICT'
        ? '录音仍在进行或其他页面正在处理。请先结束采集，或等待租约失效后再试。'
        : '暂时无法处理录音。请检查验证信息、网络、课堂权限和恢复期限。未确认上传的片段仍保留。');
    } finally {
      if (current() && action !== 'export') props.onChange();
      controller.abort();
      operation.current = null;
      setBusy(false);
      if (client.holds(session)) void refresh().catch(() => setMessage('暂时无法刷新录音列表。'));
    }
  };

  if (!rows.length && !message) return null;
  const ready = online && !busy && !!password && confirmed && (!session.user.mfa_enabled || !!mfa);
  return <Panel><div className={styles.section} data-testid="recording-recovery">
    <h2>待上传录音</h2>
    {!!rows.length && <p>请在采集停止或租约失效后 7 天内处理。仅补传原片段，不会发起语音识别。导出的 WAV 按顺序拼接待传片段，不含已确认部分。</p>}
    {rows.map(row => <div key={row.keyId} className={styles.section}>
      <strong>{date(row.lastUsedAt)} · {row.items} 个片段 · {(row.bytes / 1_000_000).toFixed(2)} MB</strong>
      <span>{row.deviceId === session.device_id ? '本次登录' : '上次登录'}</span>
      {selected?.keyId !== row.keyId ? <div className={styles.actions}>
        <Button disabled={busy || capture.active} onClick={() => { reset(); setSelected(row); setMessage(''); }}>处理录音</Button>
      </div> : <div className={styles.form}>
        <Input label="取回录音的当前密码" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)}/>
        {session.user.mfa_enabled && <Input label="取回录音的验证码" inputMode="numeric" autoComplete="one-time-code" value={mfa} onChange={e => setMfa(e.target.value)}/>}
        <label className={styles.check}><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>我确认处理这次录音</label>
        <div className={styles.actions}>
          <Button disabled={!ready} onClick={() => void run(selected, 'upload')}>补传录音</Button>
          <Button variant="secondary" disabled={!ready} onClick={() => void run(selected, 'export')}>导出未上传片段</Button>
          <Button variant="ghost" onClick={() => setDiscard(true)}>放弃本地片段</Button>
          <Button variant="ghost" onClick={reset}>取消</Button>
        </div>
        {discard && <>
          <p role="alert">这会永久删除本浏览器中的这次待传录音，无法找回。</p>
          <Button variant="danger" disabled={!confirmed} onClick={() => void run(selected, 'discard')}>确认删除本地片段</Button>
        </>}
      </div>}
    </div>)}
    {message && <p role="status">{message}</p>}
    {!!rows.length && <Button variant="ghost" disabled={busy} onClick={() => { reset(); void refresh().catch(() => setMessage('暂时无法刷新录音列表。')); }}>刷新录音列表</Button>}
  </div></Panel>;
}
