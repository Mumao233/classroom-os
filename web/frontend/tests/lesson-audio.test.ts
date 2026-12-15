import { afterEach, expect, it, vi } from 'vitest';
import { cloudDefaults, type AlphaCloudClient, type CloudOffer } from '../src/api/alpha-cloud';
import { ApiClientError } from '../src/api/client';
import { LessonAudioError, prepareAudio, transcribeAudio } from '../src/capture/lesson-audio';
import { wavHeader } from '../src/capture/recovery';

const offer: CloudOffer = { confirmed: true, classId: crypto.randomUUID(),
  config: { configured: true, host: 'dashscope.aliyuncs.com', api_url: null, model: 'fun-asr-realtime', revision: 1 } };
const fresh = () => new AbortController().signal;
const preview = { partial: '不要保存', finals: [] as string[] };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function service() {
  const stream = crypto.randomUUID();
  const frames: Uint8Array[] = [];
  const api = {
    open: vi.fn(async () => stream),
    frame: vi.fn(async (_id: string, index: number, bytes: Uint8Array) => {
      frames.push(bytes.slice());
      return index ? preview : { partial: '尚未完成', finals: ['第一行。'] };
    }),
    finish: vi.fn(async () => ({ partial: '暂定', finals: ['第二行。'] })),
    abort: vi.fn(async () => undefined),
  };
  return { ...api, stream, frames, api: api as unknown as AlphaCloudClient };
}

function wave(size: number, rate = 16_000, channels = 1, extras = false) {
  const header = wavHeader(size);
  const view = new DataView(header.buffer);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  const body = new Uint8Array(size).fill(11);
  const tags = extras ? new Uint8Array([74, 85, 78, 75, 1, 0, 0, 0, 15, 0]) : new Uint8Array();
  view.setUint32(4, 36 + size + tags.length, true);
  return new File([header.slice(0, 36), tags, header.slice(36), body], '不应上传名称.wav');
}

it('streams local WAV one chunk at a time, excludes metadata, wipes dispatched bytes and joins final lines only', async () => {
  const f = service();
  const file = wave(64_002, 16_000, 1, true);
  const read = vi.spyOn(file, 'slice');
  const progress = vi.fn();
  const audio = await prepareAudio(file, fresh());
  expect(audio.seconds).toBe(64_002 / 32_000);
  expect(read.mock.calls.every(([a, b]) => b! - a! <= 16)).toBe(true);
  expect(f.open).not.toHaveBeenCalled();
  expect(await transcribeAudio(audio, f.api, offer, fresh(), progress)).toBe('第一行。\n第二行。');
  expect(f.open).toHaveBeenCalledExactlyOnceWith(offer, expect.any(AbortSignal));
  expect(f.frames.map(frame => frame.length)).toEqual([32_000, 32_000, 2]);
  expect(f.frames.every(frame => frame.every(byte => byte === 11))).toBe(true);
  expect(f.frame.mock.calls.map(([id, n]) => [id, n])).toEqual([[f.stream, 0], [f.stream, 1], [f.stream, 2]]);
  expect(f.frame.mock.calls.every(([, , frame]) => frame.every(byte => byte === 0))).toBe(true);
  expect(f.finish).toHaveBeenCalledOnce();
  expect(f.abort).not.toHaveBeenCalled();
  expect(progress.mock.calls[0]).toEqual([1, ['第一行。']]);
  expect(progress.mock.lastCall).toEqual([audio.seconds, ['第一行。', '第二行。']]);
  await expect(transcribeAudio(audio, f.api, offer, fresh(), progress)).rejects.toThrow(LessonAudioError);
  expect(f.open).toHaveBeenCalledOnce();
});

it('mixes stereo and maps every 44.1 kHz second to exactly 16,000 PCM16 samples', async () => {
  const f = service();
  const file = wave(44_100 * 4 + 4, 44_100, 2);
  const source = await file.arrayBuffer();
  const samples = new DataView(source, 44);
  for (let i = 0; i < samples.byteLength; i += 4) {
    samples.setInt16(i, -1600, true);
    samples.setInt16(i + 2, 400, true);
  }
  const audio = await prepareAudio(new File([source], '合成.wav'), fresh());
  await transcribeAudio(audio, f.api, offer, fresh(), vi.fn());
  expect(f.frames.map(frame => frame.length)).toEqual([32_000, 2]);
  expect(f.frames.every(frame => new Int16Array(frame.buffer).every(sample => sample === -600))).toBe(true);
});

it('rejects unsupported, truncated, empty and misaligned inputs, independent of extension', async () => {
  for (const file of [new File(['a'.repeat(96)], 'test.wav'), wave(0), wave(3), wave(4, 16000, 3),
    wave(16, 192_000), new File([wavHeader(32), 'abc'], 'broken.wav')]) {
    await expect(prepareAudio(file, fresh())).rejects.toThrow(LessonAudioError);
  }
});

it('rejects an oversized recording without reading its audio body', async () => {
  const size = 32_000 * 7200 + 2;
  const file = new File([wavHeader(size)], 'long.wav');
  Object.defineProperty(file, 'size', { value: size + 44 });
  await expect(prepareAudio(file, fresh())).rejects.toThrow('2 小时');
});

it('drains the first tail and uses a new stream for the remaining samples of a long recording', async () => {
  const size = 32_000 * 5400 + 2;
  const head = wavHeader(size);
  const file = { size: size + 44, slice(start: number, end: number) {
    return { arrayBuffer: async () => start < 44 ? head.slice(start, end).buffer : new ArrayBuffer(end - start) };
  } } as File;
  const audio = await prepareAudio(file, fresh());
  let streams = 0, sent = 0, finished = 0;
  const client = {
    async open() { return String(++streams); },
    async frame(id: string, n: number, bytes: Uint8Array) {
      if (id !== String(finished + 1) || n !== (sent / 32_000) % 5400) throw new Error('out of sequence');
      sent += bytes.length;
      return preview;
    },
    async finish() { return { ...preview, finals: ['分段' + ++finished] }; },
  } as unknown as AlphaCloudClient;
  expect(await transcribeAudio(audio, client, offer, fresh(), () => {})).toBe('分段1\n分段2');
  expect([streams, finished, sent]).toEqual([2, 2, size]);
});

it('requires the confirmed Beijing speech service and a live, unconsumed local file', async () => {
  const f = service();
  for (const config of [{ ...offer.config, configured: false }, { ...offer.config, host: 'other.example.com' },
    { ...offer.config, api_url: cloudDefaults.asr.url + '/other' }]) {
    const audio = await prepareAudio(wave(12), fresh());
    await expect(transcribeAudio(audio, f.api, { ...offer, config }, fresh(), vi.fn())).rejects.toThrow(LessonAudioError);
  }
  const invalid = { ...offer, confirmed: false } as unknown as CloudOffer;
  await expect(transcribeAudio(await prepareAudio(wave(12), fresh()), f.api, invalid, fresh(), vi.fn())).rejects.toThrow(LessonAudioError);
  const audio = await prepareAudio(wave(12), fresh());
  audio.dispose();
  await expect(transcribeAudio(audio, f.api, offer, fresh(), vi.fn())).rejects.toThrow(LessonAudioError);
  expect(f.open).not.toHaveBeenCalled();
});

it('never promotes provisional text when there are no final sentences', async () => {
  const f = service();
  f.frame.mockResolvedValue(preview);
  f.finish.mockResolvedValue(preview);
  await expect(transcribeAudio(await prepareAudio(wave(14), fresh()), f.api, offer, fresh(), vi.fn()))
    .rejects.toThrow('没有识别到');
  expect(f.abort).not.toHaveBeenCalled();
});

it('does not replay a request or finish after a missing receipt', async () => {
  const f = service();
  f.frame.mockRejectedValueOnce(new ApiClientError('network'));
  const audio = await prepareAudio(wave(64_000), fresh());
  await expect(transcribeAudio(audio, f.api, offer, fresh(), vi.fn())).rejects.toThrow(ApiClientError);
  expect(f.frame).toHaveBeenCalledOnce();
  expect(f.abort).toHaveBeenCalledExactlyOnceWith(f.stream);
  expect(f.finish).not.toHaveBeenCalled();
});

it.each(['open', 'frame', 'progress'])('cancels during %s without sending the next chunk', async stage => {
  const f = service();
  const controller = new AbortController();
  const audio = await prepareAudio(wave(64_000), fresh());
  if (stage === 'open') f.open.mockImplementationOnce(async () => { controller.abort(); return f.stream; });
  if (stage === 'frame') f.frame.mockImplementationOnce(async () => { audio.dispose(); return preview; });
  const progress = vi.fn(() => controller.abort());
  await expect(transcribeAudio(audio, f.api, offer, controller.signal, progress)).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.frame).toHaveBeenCalledTimes(stage === 'open' ? 0 : 1);
  expect(progress).toHaveBeenCalledTimes(stage === 'progress' ? 1 : 0);
  expect(f.abort).toHaveBeenCalledExactlyOnceWith(f.stream);
  expect(f.finish).not.toHaveBeenCalled();
});

it.each(['ID3....audio', '....ftypM4A '])('checks compressed metadata locally and releases the temporary URL for %s', async header => {
  const play = vi.fn();
  const pause = vi.fn();
  vi.stubGlobal('AudioContext', class {});
  vi.stubGlobal('Audio', class {
    duration = 37;
    onloadedmetadata?: () => void;
    set src(_url: string) { queueMicrotask(() => this.onloadedmetadata?.()); }
    play = play;
    pause = pause;
    load() {}
    removeAttribute() {}
  });
  const release = vi.spyOn(URL, 'revokeObjectURL');
  const audio = await prepareAudio(new File([header], 'synthetic'), fresh());
  expect(audio.seconds).toBe(37);
  expect(play).not.toHaveBeenCalled();
  audio.dispose();
  audio.dispose();
  expect(pause).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it('streams a synthetic compressed decoder through the silent worklet, caps its tail and closes the graph', async () => {
  const f = service();
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const close = vi.fn(async () => undefined);
  const port = {
    onmessage: null as null | ((e: { data: { type: string; token?: string; samples?: Float32Array } }) => void),
    postMessage: ({ token }: { token: string }) => port.onmessage?.({ data: { type: 'flushed', token } }),
    close: vi.fn(),
  };
  vi.stubGlobal('AudioWorkletNode', class {
    port = port;
    connect = vi.fn();
    disconnect = vi.fn();
  });
  vi.stubGlobal('AudioContext', class {
    state = 'running';
    audioWorklet = { addModule: vi.fn() };
    destination = {};
    createMediaElementSource = () => source;
    resume = async () => undefined;
    close = close;
  });
  vi.stubGlobal('Audio', class {
    duration = .5;
    currentTime = 0;
    ended = false;
    onloadedmetadata?: () => void;
    set src(_url: string) { queueMicrotask(() => this.onloadedmetadata?.()); }
    async play() {
      this.currentTime = this.duration;
      port.onmessage?.({ data: { type: 'pcm', samples: new Float32Array(9000).fill(0.25) } });
      this.ended = true;
    }
    pause() {}
    load() {}
    removeAttribute() {}
  });
  const audio = await prepareAudio(new File(['....ftypM4A '], 'synthetic'), fresh());
  expect(f.open).not.toHaveBeenCalled();
  await transcribeAudio(audio, f.api, offer, fresh(), vi.fn());
  expect(source.connect).toHaveBeenCalledExactlyOnceWith(expect.any(AudioWorkletNode));
  expect(source.disconnect).toHaveBeenCalledOnce();
  expect(port.close).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(f.frames.map(frame => frame.length)).toEqual([16_000]);
  expect(new Int16Array(f.frames[0].buffer).every(sample => sample === 8192)).toBe(true);
});
