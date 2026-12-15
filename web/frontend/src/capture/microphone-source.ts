import { CaptureError } from './ports';
import type { CaptureSource, InputScope } from './session';
import { attachPcmWorklet } from './worklet';

/**
 * A separately authorized host must render a fresh permission prompt for this exact
 * classroom and epoch, and return its disposer. No default, synthetic or mock entry
 * imports this adapter. The page's earlier consent record alone cannot activate it.
 */
type Prompt = (scope: InputScope, allow: (event: Event) => void, decline: () => void) => () => void;
const unavailable = () => new CaptureError('MICROPHONE_UNAVAILABLE');
const stopTracks = (stream: MediaStream) => stream.getTracks().forEach(track => track.stop());

/** Tap an already authorised source only while its visible meter is in use.
 * No output connection, audio retention, or dependency on the PCM writer. */
function levelReader(audio: AudioContext, source: AudioNode, signal: AbortSignal) {
  let tap: AnalyserNode | undefined;
  let samples: Float32Array<ArrayBuffer> | undefined;
  let disabled = false;
  const release = () => {
    disabled = true;
    samples?.fill(0);
    samples = undefined;
    if (tap) {
      try { source.disconnect(tap); } catch { /* The context may already be closing. */ }
      tap = undefined;
    }
  };
  signal.addEventListener('abort', release, { once: true });
  return () => {
    if (disabled || signal.aborted || document.visibilityState !== 'visible' || audio.state !== 'running') return 0;
    try {
      if (!tap || !samples) {
        tap = audio.createAnalyser();
        tap.fftSize = 1024;
        samples = new Float32Array(tap.fftSize);
        source.connect(tap);
      }
      tap.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      samples.fill(0);
      const rms = Math.sqrt(energy / samples.length);
      return Number.isFinite(rms) ? Math.min(1, Math.log1p(40 * rms) / Math.log(11)) : 0;
    } catch {
      // A failed display must never interrupt a recording.
      release();
      return 0;
    }
  };
}

export function createMicrophoneSource(prompt: Prompt, allowBackground?: () => boolean): CaptureSource {
  return async (append, scope) => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    const trustedPage = () => window.isSecureContext && window === window.top;
    const visible = () => trustedPage() && document.visibilityState === 'visible';
    const canOpen = () => !signal.aborted && !scope.signal.aborted && scope.canOpen() && visible();
    if (!canOpen() || !navigator.mediaDevices?.getUserMedia || typeof AudioContext !== 'function'
      || !('audioWorklet' in AudioContext.prototype)) throw unavailable();
    scope.waiting?.('permission');
    if (!canOpen()) throw unavailable();

    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    let failed = false;
    let setupTimer: ReturnType<typeof setTimeout> | undefined;
    const closeInput = () => {
      if (signal.aborted) return;
      clearTimeout(setupTimer);
      lifetime.abort();
      if (stream) stopTracks(stream);
    };
    let activated = false;
    const interrupt = (reason: 'page' | 'track' | 'context') => {
      if (signal.aborted) return;
      failed = true;
      closeInput();
      if (activated) scope.interrupted?.(reason);
    };
    const trackLost = () => interrupt('track');
    const interrupted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(unavailable()), { once: true });
    });
    scope.signal.addEventListener('abort', closeInput, { signal });
    window.addEventListener('pagehide', () => interrupt('page'), { signal });
    // Background consent can only keep an already running graph alive. It
    // never applies while waiting for permission, resume or worklet setup.
    const canContinue = () => visible() || (activated && trustedPage() && document.visibilityState === 'hidden'
      && allowBackground?.() === true);
    document.addEventListener('visibilitychange', () => { if (!canContinue()) interrupt('page'); }, { signal });

    try {
      // Native permission requests may remain unanswered indefinitely. Release the
      // epoch immediately on cancellation, and stop even a very late browser grant.
      let dismiss: (() => void) | undefined;
      const permission = new Promise<MediaStream>((resolve, reject) => {
        let decided = false;
        dismiss = prompt(scope, event => {
          if (decided || signal.aborted) return;
          decided = true;
          if (!canOpen() || !event.isTrusted || event.type !== 'click' || !event.currentTarget
            || !navigator.userActivation?.isActive) { reject(unavailable()); return; }
          try {
            void navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false }).then(value => {
              if (signal.aborted) { stopTracks(value); return; }
              stream = value;
              resolve(value);
            }, reject);
          } catch { reject(unavailable()); }
        }, () => { if (!decided) { decided = true; reject(unavailable()); } });
      });
      const granted = await Promise.race([permission, interrupted]).finally(() => dismiss?.());
      scope.waiting?.('starting');
      const tracks = granted.getTracks();
      const track = tracks[0];
      if (!canOpen() || tracks.length !== 1 || track.kind !== 'audio' || track.readyState !== 'live'
        || track.muted || !track.enabled) throw unavailable();
      track.addEventListener('mute', trackLost, { signal });
      track.addEventListener('ended', trackLost, { signal });
      granted.addEventListener('addtrack', trackLost, { signal });
      granted.addEventListener('removetrack', trackLost, { signal });

      // A browser can leave resume() pending. Never leave live tracks waiting on setup.
      setupTimer = setTimeout(() => interrupt('context'), 10_000);
      context = new AudioContext();
      const audio = context;
      await Promise.race([audio.resume(), interrupted]);
      if (!canOpen() || audio.state !== 'running') throw unavailable();
      audio.addEventListener('statechange', () => { if (audio.state !== 'running') interrupt('context'); }, { signal });
      const node = audio.createMediaStreamSource(granted);
      const worklet = await Promise.race([attachPcmWorklet(audio, node, async bytes => {
        if (!activated) { bytes.fill(0); return; }
        if (!signal.aborted) {
          // State events and timers may be queued behind a delayed PCM message.
          if (!canContinue()) interrupt('page');
          else if (audio.state !== 'running') interrupt('context');
          else if (track.readyState !== 'live' || track.muted || !track.enabled) interrupt('track');
          if (signal.aborted) { bytes.fill(0); return; }
        }
        await append(bytes);
      }), interrupted]);
      if (!canOpen() || track.readyState !== 'live' || track.muted || !track.enabled || audio.state !== 'running') {
        closeInput(); await worklet.stop(); throw unavailable();
      }

      clearTimeout(setupTimer);
      activated = true;
      // Disconnect promptly on abort or device loss. Keep the context just long
      // enough for the worklet to drain its final short PCM frame into this epoch.
      let drain: Promise<void> | undefined;
      const finish = () => drain ??= worklet.stop().finally(() => { activated = false; return audio.close(); });
      signal.addEventListener('abort', () => { void finish().catch(() => { failed = true; }); }, { once: true });
      return {
        readLevel: levelReader(audio, node, signal),
        failed: () => failed || worklet.status().failed,
        stop() { closeInput(); return finish(); },
      };
    } catch {
      closeInput();
      await context?.close().catch(() => undefined);
      throw unavailable();
    }
  };
}
