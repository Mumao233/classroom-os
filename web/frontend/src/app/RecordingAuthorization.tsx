import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { AuthClient } from '../api/auth-client';
import type { CacheOptions } from '../cache/types';
import { checkRecordingSpace, RECORDING_BYTES } from '../cache/recording-pool';
import { CaptureError, type AuthorizeRecording, type Lease, type RecordingLease } from '../capture/ports';
import { stopCapture, useClassroomShell } from '../features/classroom';
import { useAppData, useInvalidateAccount } from '../features/data';
import type { components } from '../generated/openapi';
import { Button, Dialog, Input } from '../ui';
import styles from './AuthWorkbench.module.css';

type Session = components['schemas']['SessionContext'];
export const recordingOptions: CacheOptions = {
  enabled: true, recordingEnabled: true,
  limits: { draftBytes: 0, draftOperations: 0, recordingBytes: RECORDING_BYTES },
};

type Request = {
  lease: Lease;
  signal: AbortSignal;
  accept: (cache: RecordingLease) => void;
  cancel: () => void;
};

/** The session owns each prompt. Neither a lease replay nor resume may reuse credentials. */
export function useRecordingAuthorization(client: AuthClient, session: Session) {
  const pending = useRef<Request | null>(null);
  const [request, setRequest] = useState<Request | null>(null);
  const [warning, setWarning] = useState('');
  useEffect(() => {
    const unsubscribe = client.subscribeSession(current => {
      if (current?.session_id !== session.session_id) pending.current?.cancel();
    });
    return () => { unsubscribe(); pending.current?.cancel(); };
  }, [client, session.session_id]);
  const [authorize] = useState<AuthorizeRecording>(() => (lease: Lease, signal: AbortSignal) => new Promise<RecordingLease>((resolve, reject) => {
    if (signal.aborted || !client.holds(session)) { reject(new CaptureError('STALE_ACCOUNT')); return; }
    pending.current?.cancel();
    setWarning('');
    const finish = (cache?: RecordingLease) => {
      if (pending.current !== next) { cache?.close?.(); return; }
      signal.removeEventListener('abort', next.cancel);
      pending.current = null;
      setRequest(null);
      if (cache && client.holds(session) && !signal.aborted) resolve(cache);
      else { cache?.close?.(); reject(new CaptureError('AUTHORIZATION_CANCELLED')); }
    };
    const next: Request = { lease, signal, accept: finish, cancel: () => finish() };
    pending.current = next;
    signal.addEventListener('abort', next.cancel, { once: true });
    setRequest(next);
  }));
  return { authorize, warning, dialog: request && <RecordingPrompt key={request.lease.capture_epoch_id}
    client={client} session={session} request={request} warn={setWarning}/> };
}

function RecordingPrompt({ client, session, request, warn }: {
  client: AuthClient; session: Session; request: Request; warn: (text: string) => void;
}) {
  const { api } = useAppData();
  const classroom = useClassroomShell();
  const invalidate = useInvalidateAccount();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const candidate = useRef<ReturnType<AuthClient['createTrustedCache']> | null>(null);
  useEffect(() => () => { candidate.current?.close(); candidate.current = null; }, []);
  const cancel = () => {
    const bound = classroom.capture.bound();
    if (client.holds(session) && bound?.active && bound.captureEpochId === request.lease.capture_epoch_id) {
      void stopCapture(api, classroom, bound.classId, () => crypto.randomUUID()).catch(() => undefined)
        .finally(() => void invalidate());
    }
    request.cancel();
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (candidate.current || request.signal.aborted || !client.holds(session)) return;
    const form = new FormData(event.currentTarget);
    event.currentTarget.reset();
    setBusy(true);
    setError('');
    const cache = client.createTrustedCache(recordingOptions);
    candidate.current = cache;
    try {
      await checkRecordingSpace(session.user.id);
      if (candidate.current !== cache || request.signal.aborted || !client.holds(session)) return;
      const { class_session_id, capture_epoch_id } = request.lease;
      await cache.unlockScope('recording_recovery', String(form.get('password')), String(form.get('code') ?? '') || undefined,
        class_session_id, capture_epoch_id);
      if (candidate.current !== cache) return;
      candidate.current = null;
      const show = (text: string) => {
        if (!request.signal.aborted && client.holds(session)) warn(text);
      };
      cache.addEventListener('expiring', () => show('录音解密即将锁定。采集可继续加密写入。'));
      cache.addEventListener('expired', () => show('录音解密已锁定。处理待传片段时请重新验证。'));
      request.signal.addEventListener('abort', () => warn(''), { once: true });
      request.accept(cache);
    } catch (failure) {
      if (candidate.current !== cache) return;
      const code = (failure as { code?: string }).code;
      setError(code === 'QUOTA_EXCEEDED' ? '录音空间不足，请先腾出至少 300 MB。'
        : '验证未完成，尚未采集音频。请核对密码、验证码和网络后重试。');
    } finally {
      if (candidate.current === cache) { cache.close(); candidate.current = null; }
      setBusy(false);
    }
  };
  return <Dialog open title="本次录音恢复" onOpenChange={open => { if (!open) cancel(); }}
    description="通过验证后才开始采集。待上传的录音会加密留在此浏览器。停止采集或租约失效后，请在 7 天内补传或导出。">
    <form className={styles.form} onSubmit={event => void submit(event)}>
      <Input label="录音验证密码" name="password" type="password" required autoComplete="current-password" disabled={busy}/>
      {session.user.mfa_enabled && <Input label="录音验证码" name="code" inputMode="numeric" autoComplete="one-time-code" required disabled={busy}/>}
      {error && <p role="alert">{error}</p>}
      <div className={styles.actions}>
        <Button type="submit" disabled={busy}>{busy ? '正在验证…' : '验证并开始采集'}</Button>
        <Button variant="ghost" onClick={cancel}>取消采集</Button>
      </div>
    </form>
  </Dialog>;
}
