import { cloudDefaults, type AlphaCloudClient, type CloudOffer } from '../api/alpha-cloud';
import { ApiClientError } from '../api/client';
import { attachPcmWorklet } from './worklet';

const RATE = 16_000;
const SECOND = RATE * 2;
const LIMIT = 7200;
// Leave time for network delivery and the final receipt before the two-hour
// wall-clock deadline. Only a new, unsent frame can start the next stream.
const STREAM_SECONDS = 90 * 60;
export const lessonStreams = (seconds: number) => Math.ceil(seconds / STREAM_SECONDS);
type Frame = Uint8Array<ArrayBuffer>;
type Send = (frame: Frame) => Promise<void>;
type Reader = (signal: AbortSignal, send: Send) => Promise<void>;

export class LessonAudioError extends Error {}
const unsupported = () => new LessonAudioError('无法读取录音。请选择单声道或双声道的 16 位 PCM WAV，或浏览器支持的 MP3、M4A。');
const invalidDuration = () => new LessonAudioError('录音时长须大于零且不超过 2 小时。');
const interrupted = () => new LessonAudioError('录音解码中断。请保持页面在前台，或先转换为 16 位 PCM WAV。');

export type PreparedAudio = { readonly seconds: number; dispose(): void };
// Prepared files belong to this page. Never serialize a file, URL or reference to the recorder.
const readers = new WeakMap<PreparedAudio, { read: Reader; lifetime: AbortController }>();

function prepared(seconds: number, read: Reader, release?: () => void): PreparedAudio {
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > LIMIT) throw invalidDuration();
  const lifetime = new AbortController();
  const audio = { seconds, dispose() {
    if (lifetime.signal.aborted) return;
    readers.delete(audio);
    lifetime.abort();
    release?.();
  } };
  readers.set(audio, { read, lifetime });
  return audio;
}

async function block(file: File, offset: number, count: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (offset + count > file.size) throw unsupported();
  const bytes = await file.slice(offset, offset + count).arrayBuffer().catch(() => { throw unsupported(); });
  signal.throwIfAborted();
  if (bytes.byteLength !== count) throw unsupported();
  return new DataView(bytes);
}

function tag(bytes: DataView, offset: number) {
  return String.fromCharCode(...new Uint8Array(bytes.buffer, offset, 4));
}

// Each block starts at a whole second. Downmix and integrate over each output
// sample's source interval; fractional boundaries at 44.1 kHz never accumulate.
function mono(data: DataView<ArrayBuffer>, rate: number, channels: number): Frame {
  if (rate === RATE && channels === 1) return new Uint8Array(data.buffer);
  const stride = channels * 2;
  const count = data.byteLength / stride;
  const out = new DataView(new ArrayBuffer(2 * Math.ceil(count * RATE / rate)));
  for (let i = 0; i < out.byteLength / 2; i++) {
    const start = i * rate / RATE;
    const end = Math.min(count, (i + 1) * rate / RATE);
    let sum = 0;
    for (let j = Math.floor(start); j < end; j++) {
      const left = data.getInt16(j * stride, true);
      const sample = channels === 1 ? left : (left + data.getInt16(j * stride + 2, true)) / 2;
      sum += sample * (Math.min(j + 1, end) - Math.max(j, start));
    }
    out.setInt16(i * 2, Math.round(sum / (end - start)), true);
  }
  new Uint8Array(data.buffer).fill(0);
  return new Uint8Array(out.buffer);
}

async function wave(file: File, head: DataView, signal: AbortSignal) {
  if (tag(head, 8) !== 'WAVE' || head.getUint32(4, true) + 8 !== file.size) throw unsupported();
  let rate = 0, channels = 0, offset = 12, begin = 0, size = 0;
  // Skip metadata by offset, never upload it. Reject ambiguous/truncated files.
  for (let chunks = 0; offset < file.size; chunks++) {
    if (chunks >= 128) throw unsupported();
    const header = await block(file, offset, 8, signal);
    const kind = tag(header, 0);
    const length = header.getUint32(4, true);
    offset += 8;
    if (offset + length > file.size) throw unsupported();
    if (kind === 'fmt ') {
      if (rate || length < 16) throw unsupported();
      const fmt = await block(file, offset, 16, signal);
      channels = fmt.getUint16(2, true);
      rate = fmt.getUint32(4, true);
      if (fmt.getUint16(0, true) !== 1 || (channels !== 1 && channels !== 2) || rate < 8000 || rate > 48_000
        || fmt.getUint16(14, true) !== 16 || fmt.getUint16(12, true) !== channels * 2
        || fmt.getUint32(8, true) !== rate * channels * 2) throw unsupported();
    } else if (kind === 'data') {
      if (!rate || begin || length % (channels * 2)) throw unsupported();
      begin = offset;
      size = length;
    }
    offset += length + length % 2;
  }
  if (offset !== file.size || !begin) throw unsupported();
  const stride = rate * channels * 2;
  return prepared(size / stride, async (active, send) => {
    for (let i = 0; i < size; i += stride) {
      const bytes = await block(file, begin + i, Math.min(stride, size - i), active);
      await send(mono(bytes, rate, channels));
    }
  });
}

// Use the browser's streaming decoder. decodeAudioData would expand an entire
// two-hour stereo recording into a single buffer. The worklet only emits silence
// to its destination; neither the player nor its source connects directly to it.
async function decode(player: HTMLAudioElement, signal: AbortSignal, send: Send) {
  signal.throwIfAborted();
  const context = new AudioContext();
  let processor: Awaited<ReturnType<typeof attachPcmWorklet>> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let reading = true;
  let halt: (error: unknown) => void;
  const stopped = new Promise<never>((_, reject) => {
    halt = reject;
    watchdog = setTimeout(() => reject(interrupted()), 10_000);
  });
  const stop = () => { player.pause(); halt(signal.reason); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const source = context.createMediaElementSource(player);
    let samples = 0;
    const expected = Math.ceil(player.duration * RATE);
    const output = async (frame: Frame) => {
      try {
        signal.throwIfAborted();
        if (!reading) throw interrupted();
        const available = expected - samples;
        samples += frame.length / 2;
        // The audio graph can tick briefly before and after the decoder.
        // Never upload a fabricated extra second or exceed the reviewed length.
        if (samples > expected + 2 * RATE || !player.currentTime) throw interrupted();
        if (available > 0) await send(frame.subarray(0, available * 2));
      } catch (error) { halt(error); throw error; }
      finally { frame.fill(0); }
    };
    await Promise.race([context.resume(), stopped]);
    signal.throwIfAborted();
    processor = await Promise.race([attachPcmWorklet(context, source, output, 16 * SECOND), stopped]);
    signal.throwIfAborted();
    await Promise.race([player.play().catch(() => { throw interrupted(); }), stopped]);
    clearTimeout(watchdog);
    const ended = new Promise<void>((resolve, reject) => {
      let position = player.currentTime;
      let last = performance.now();
      let changing = false;
      timer = setInterval(() => {
        if (signal.aborted) return reject(signal.reason);
        const status = processor!.status();
        if (status.failed || player.error || performance.now() - last > 10_000) return reject(interrupted());
        if (player.ended) return resolve();
        if (changing) return;
        if (player.currentTime !== position) { position = player.currentTime; last = performance.now(); }
        // Pause the decoder and the sampling clock together on a slow link.
        if (!player.paused && status.bufferedBytes >= 6 * SECOND) {
          changing = true;
          player.pause();
          void context.suspend().then(() => { changing = false; }, () => reject(interrupted()));
        } else if (player.paused && status.bufferedBytes <= SECOND) {
          changing = true;
          void context.resume().then(() => {
            signal.throwIfAborted();
            return player.play();
          }).then(() => { changing = false; }, () => reject(interrupted()));
        }
      }, 100);
    });
    await Promise.race([ended, stopped]);
    clearInterval(timer);
    const done = processor;
    processor = undefined;
    await done.stop();
    if (Math.abs(samples - expected) > 2 * RATE) throw interrupted();
  } finally {
    reading = false;
    clearTimeout(watchdog);
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
    player.pause();
    if (processor && context.state === 'running') void processor.stop().catch(() => undefined);
    await context.close().catch(() => undefined);
  }
}

async function compressed(file: File, type: string, signal: AbortSignal) {
  if (file.size > 256 * 1024 * 1024) throw new LessonAudioError('MP3 和 M4A 录音最大为 256 MiB。');
  if (typeof AudioContext === 'undefined' || typeof Audio === 'undefined') throw unsupported();
  const player = new Audio();
  player.disableRemotePlayback = true;
  player.preload = 'metadata';
  const url = URL.createObjectURL(file.slice(0, file.size, type));
  const release = () => {
    player.pause();
    player.removeAttribute('src');
    player.load();
    URL.revokeObjectURL(url);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = new AbortController();
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(unsupported());
      timer = setTimeout(fail, 10_000);
      signal.addEventListener('abort', fail, { once: true, signal: cancel.signal });
      player.onloadedmetadata = () => resolve();
      player.onerror = fail;
      player.src = url;
    });
    signal.throwIfAborted();
    return prepared(player.duration, async (active, send) => {
      try { await decode(player, active, send); }
      catch (error) {
        active.throwIfAborted();
        if (error instanceof ApiClientError || error instanceof LessonAudioError) throw error;
        throw interrupted();
      }
    }, release);
  } catch (error) {
    release();
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    cancel.abort();
    player.onloadedmetadata = player.onerror = null;
  }
}

/** Local inspection only. No audio processing or cloud operation is started on selection. */
export async function prepareAudio(file: File, signal: AbortSignal): Promise<PreparedAudio> {
  const head = await block(file, 0, 12, signal);
  signal.throwIfAborted();
  if (tag(head, 0) === 'RIFF') return wave(file, head, signal);
  if (tag(head, 4) === 'ftyp') return compressed(file, 'audio/mp4', signal);
  if (tag(head, 0).startsWith('ID3') || (head.getUint16(0) & 0xffe6) === 0xffe2) {
    return compressed(file, 'audio/mpeg', signal);
  }
  throw unsupported();
}

/** One consent, one attempt. Do not promote partial captions or retry ambiguous requests. */
export async function transcribeAudio(audio: PreparedAudio, api: AlphaCloudClient, offer: CloudOffer,
  signal: AbortSignal, progress: (sentSeconds: number, finals: readonly string[]) => void): Promise<string> {
  const source = readers.get(audio);
  if (!source) throw new LessonAudioError('请重新选择录音。');
  readers.delete(audio);
  const active = AbortSignal.any([source.lifetime.signal, signal]);
  const grant = { ...offer, config: { ...offer.config } };
  const lines: string[] = [];
  let id: string | undefined;
  let sequence = 0, sent = 0, characters = 0;
  const add = (finals: string[]) => {
    for (const line of finals) {
      characters += line.length + 1;
      if (characters > 1_000_000) throw new LessonAudioError('转写文字过长，请拆分录音后操作。');
      lines.push(line);
    }
  };
  const finish = async () => {
    if (!id) throw unsupported();
    const tail = await api.finish(id, active);
    id = undefined;
    active.throwIfAborted();
    add(tail.finals);
    sequence = 0;
    progress(Math.min(audio.seconds, sent), lines.slice());
  };
  try {
    active.throwIfAborted();
    if (grant.confirmed !== true || !grant.config.configured || grant.config.host !== 'dashscope.aliyuncs.com'
      || (grant.config.api_url !== null && grant.config.api_url !== cloudDefaults.asr.url)) {
      throw new LessonAudioError('请核对阿里云北京区实时转写服务与授权。');
    }
    await source.read(active, async frame => {
      try {
        active.throwIfAborted();
        if (sequence === STREAM_SECONDS) await finish();
        active.throwIfAborted();
        if (!id) {
          const opened = await api.open(grant, active);
          if (active.aborted) {
            void api.abort(opened).catch(() => undefined);
            active.throwIfAborted();
          }
          id = opened;
        }
        active.throwIfAborted();
        const batch = await api.frame(id, sequence++, frame, active);
        active.throwIfAborted();
        sent += frame.length / SECOND;
        add(batch.finals);
        progress(Math.min(audio.seconds, sent), lines.slice());
      } finally { frame.fill(0); }
    });
    active.throwIfAborted();
    await finish();
    if (!lines.length) throw new LessonAudioError('没有识别到确定的语句，请检查原录音。');
    progress(audio.seconds, lines.slice());
    return lines.join('\n');
  } finally {
    audio.dispose();
    if (id) void api.abort(id).catch(() => undefined);
  }
}
