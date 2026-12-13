import { useLayoutEffect, useSyncExternalStore } from 'react';
import type { AuthClient } from '../api/auth-client';
import type { createMicrophoneSource } from '../capture/microphone-source';
import type { InputScope } from '../capture/session';
import type { ClassroomCapturePort } from '../features/classroom';
import type { components } from '../generated/openapi';
import { Button, Dialog, DialogCapture } from '../ui';
import styles from './AuthWorkbench.module.css';

type Prompt = Parameters<typeof createMicrophoneSource>[0];
type Target = Pick<InputScope, 'classId' | 'captureEpochId' | 'fenceToken'>;
type Host = {
  client: Pick<AuthClient, 'holds' | 'subscribeSession'>;
  session: components['schemas']['SessionContext'];
  /** Resolve the session's capture port lazily, after construction of the classroom. */
  capture(): Pick<ClassroomCapturePort, 'bound' | 'stopLocal'>;
  /** Supply the text accepted before acquiring this exact lease, including on resume. */
  purpose(target: Target): (Target & {
    title: string; acceptedVersion: string; microphone: components['schemas']['CaptureConsentNotice'];
  }) | null;
  /** Begin the existing stopCapture immediately. The host owns any unconfirmed stop and retry. */
  stop(target: Target): void;
};
type View = {
  title: string; text: string; waiting: boolean;
  allow(event: Event): void; cancel(): void;
};

const matches = (a: Target, b: Target) =>
  a.classId === b.classId && a.captureEpochId === b.captureEpochId && a.fenceToken === b.fenceToken;

/** One controller per authenticated shell. A future device host supplies its prompt to
 * createMicrophoneSource. This component has no device API or default application entry. */
export function createMicrophoneAuthorization(host: Host) {
  const listeners = new Set<() => void>();
  const seen = new Set<string>();
  let mounted = false;
  let view: View | null = null;
  let abandon: (() => void) | undefined;
  const notify = () => listeners.forEach(listener => listener());
  const owns = () => mounted && host.client.holds(host.session);

  const prompt: Prompt = (scope, allow, decline) => {
    const { classId, captureEpochId, fenceToken, signal } = scope;
    const target = { classId, captureEpochId, fenceToken };
    if (!owns() || signal.aborted || view || seen.has(captureEpochId) || !scope.canOpen()) {
      decline(); return () => {};
    }
    const capture = host.capture();
    const boundHere = () => {
      const bound = capture.bound();
      return bound?.active && matches(bound, target) && !bound.classroomRevoked && !bound.leaseLost && !bound.consentWithdrawn;
    };
    const purpose = host.purpose(target);
    if (!boundHere() || !purpose || !matches(purpose, target) || !purpose.title.trim()
      || !purpose.microphone.text.trim() || !purpose.acceptedVersion || purpose.acceptedVersion !== purpose.microphone.version) {
      decline(); return () => {};
    }
    seen.add(captureEpochId);
    const { title, acceptedVersion, microphone: { text } } = purpose;
    let closed = false;
    let waiting = false;
    // A successful permission response disposes just the prompt. A stale disposer
    // must never remove the next prompt or stop the newly bound epoch.
    const dismiss = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', dismiss);
      abandon = undefined;
      view = null;
      notify();
    };
    const cancel = (explicit: boolean) => {
      if (closed) return;
      dismiss();
      try {
        if (explicit && owns() && !signal.aborted && boundHere()) host.stop(target);
      } finally {
        // After a click, decline cannot cancel the browser's native permission
        // request. Aborting this input also releases a late grant on account loss.
        if (!signal.aborted && boundHere()) capture.stopLocal();
        decline();
      }
    };
    const accept = (event: Event) => {
      if (closed || waiting) return;
      if (!owns() || signal.aborted || !boundHere() || !scope.canOpen()) { cancel(false); return; }
      const current = host.purpose(target);
      if (!current || !matches(current, target) || current.title !== title || current.acceptedVersion !== acceptedVersion
        || current.microphone.version !== acceptedVersion || current.microphone.text !== text) { cancel(false); return; }
      waiting = true;
      // Pass the original click synchronously, while user activation is still live.
      allow(event);
      if (!closed && view) { view = { ...view, waiting: true }; notify(); }
    };
    abandon = () => cancel(false);
    signal.addEventListener('abort', dismiss, { once: true });
    view = { title, text, waiting, allow: accept, cancel: () => cancel(true) };
    notify();
    return dismiss;
  };
  return {
    prompt,
    snapshot: () => view,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    mount() {
      mounted = true;
      const off = host.client.subscribeSession(() => { if (!owns()) abandon?.(); });
      return () => { mounted = false; off(); abandon?.(); };
    },
  };
}

export function MicrophoneAuthorization({ controller }: { controller: ReturnType<typeof createMicrophoneAuthorization> }) {
  const view = useSyncExternalStore(controller.subscribe, controller.snapshot);
  useLayoutEffect(() => controller.mount(), [controller]);
  if (!view) return null;
  return <DialogCapture.Provider value={{}}>
    <Dialog open title="本次麦克风授权" onOpenChange={open => { if (!open) view.cancel(); }}
      description={`本次将在「${view.title}」使用麦克风。暂停后继续采集时会再次询问。`}>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{view.text}</p>
      {view.waiting && <p role="status">正在等待浏览器授权。取消后，本页会释放随后返回的音轨。浏览器可能仍会显示权限提示。</p>}
      <div className={styles.actions}>
        <Button variant="ghost" onClick={view.cancel}>取消并停止采集</Button>
        <Button disabled={view.waiting} onClick={event => view.allow(event.nativeEvent)}>允许本次使用麦克风</Button>
      </div>
    </Dialog>
  </DialogCapture.Provider>;
}
