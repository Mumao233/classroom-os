import { cloudError, type AlphaCloudClient, type CaptionBatch, type CloudOffer } from '../api/alpha-cloud';

export type CaptionStatus = 'connecting' | 'streaming' | 'finishing' | 'finished' | 'interrupted';
export type CaptionUpdate = { status: CaptionStatus; batch?: CaptionBatch; reason?: string };
export type CloudStart = { api: AlphaCloudClient; offer: CloudOffer; backgroundConfirmed?: boolean };
const maxQueueBytes = 16 * 32_000;
const interrupted = '实时转写已中断。尚未发送的声音不会补传。';

/** Independent of WAV writes. One request in flight. No retry or reuse across microphone grants. */
export function createCaptionStream(start: CloudStart, available: () => boolean, notify: (update: CaptionUpdate) => void) {
  const { api } = start;
  const offer = { ...start.offer, config: { ...start.offer.config } };
  let background = start.backgroundConfirmed === true;
  let connected = false;
  const controller = new AbortController();
  const queue: Uint8Array<ArrayBuffer>[] = [];
  let sending: Uint8Array<ArrayBuffer> | undefined;
  let buffered = 0;
  let id: string | undefined;
  let sequence = 0;
  let running = false;
  let finishing = false;
  let done = false;
  let tail = false;
  const abort = (reason = interrupted) => {
    if (done) return;
    done = true;
    controller.abort();
    // The transport can outlive cancellation. Release our PCM copies now,
    // including the one already removed from the queue.
    sending?.fill(0);
    for (const frame of queue) frame.fill(0);
    queue.length = 0;
    if (id) void api.abort(id).catch(() => undefined);
    notify({ status: 'interrupted', reason });
  };
  const hidden = () => {
    if (!connected || !background) abort('页面已离开前台，实时转写已停止。未发送的声音不会补传。');
  };
  const active = () => {
    if (!done && document.visibilityState !== 'visible') hidden();
    if (!done && !available()) abort();
    return !done;
  };
  const pump = async () => {
    if (running || !active()) return;
    running = true;
    try {
      if (!id) {
        id = await api.open(offer, controller.signal);
        if (done) { void api.abort(id).catch(() => undefined); return; }
        if (!active()) return;
        connected = true;
        notify({ status: finishing ? 'finishing' : 'streaming' });
      }
      while (queue.length && active()) {
        const frame = queue.shift()!;
        sending = frame;
        try {
          const batch = await api.frame(id, sequence++, frame, controller.signal);
          if (active()) notify({ status: finishing ? 'finishing' : 'streaming', batch });
        } finally { sending = undefined; buffered -= frame.length; frame.fill(0); }
      }
      if (finishing && active()) {
        const batch = await api.finish(id, controller.signal);
        if (active()) {
          notify({ status: 'finished', batch });
          done = true;
        }
      }
    } catch (error) { abort(cloudError(error)); }
    finally { running = false; }
  };
  return {
    append(bytes: Uint8Array<ArrayBuffer>) {
      if (finishing || !active()) return;
      if (tail || !bytes.length || bytes.length % 2 || bytes.length > 32_000) { abort(); return; }
      if (buffered + bytes.length > maxQueueBytes || queue.length >= 160) {
        abort('网络跟不上录音，已停止转写，未发送的声音不会补传。');
        return;
      }
      tail = bytes.length < 3200;
      // The recorder wipes its buffer synchronously after append returns.
      queue.push(bytes.slice());
      buffered += bytes.length;
      void pump();
    },
    finish() {
      if (finishing || !active()) return;
      finishing = true;
      if (!sequence && !queue.length && !running) { done = true; notify({ status: 'finished' }); return; }
      notify({ status: 'finishing' });
      void pump();
    },
    hidden,
    revokeBackground() {
      background = false;
      if (document.visibilityState !== 'visible') hidden();
    },
    abort,
  };
}
