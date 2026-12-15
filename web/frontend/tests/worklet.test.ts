import { afterEach, expect, it, vi } from 'vitest';
import { attachPcmWorklet, pcm16 } from '../src/capture/worklet';

// Synthetic port messages only. No AudioContext, audio device or real worklet.
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function connect(append: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>, max?: number) {
  type Packet = { type: string; samples?: Float32Array; token?: string };
  const port = {
    onmessage: null as null | ((event: { data: Packet }) => void),
    close: vi.fn(),
    postMessage: vi.fn(({ token }: Packet): void => { port.onmessage?.({ data: { type: 'flushed', token } }); }),
  };
  const feed = (samples: Float32Array) => port.onmessage?.({ data: { type: 'pcm', samples } });
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const context = { audioWorklet: { addModule: vi.fn() }, destination: {} };
  vi.stubGlobal('AudioWorkletNode', class {
    port = port;
    connect = vi.fn();
    disconnect = vi.fn();
  });
  const sink = await attachPcmWorklet(context as unknown as AudioContext, source as unknown as AudioNode, append, max);
  return { feed, sink, port, source };
}

it('preserves every sample across uneven blocks, whole seconds and a final flush', async () => {
  const chunks: Uint8Array[] = [];
  const f = await connect(async bytes => { chunks.push(bytes); }, 96_000);
  const signal = Float32Array.from({ length: 32_003 }, (_, i) => ((i % 127) - 63) / 64);
  for (let i = 0; i < 14_400; i += 1600) f.feed(signal.subarray(i, i + 1600));
  // The next message finishes the first second and also fills the second.
  f.feed(signal.subarray(14_400, 32_001));
  f.port.postMessage.mockImplementationOnce(({ token }) => {
    f.feed(signal.subarray(32_001));
    f.port.onmessage?.({ data: { type: 'flushed', token } });
  });
  await f.sink.stop();
  expect(chunks.map(part => part.length)).toEqual([32_000, 32_000, 6]);
  expect(Buffer.concat(chunks).equals(pcm16(signal))).toBe(true);
  expect(f.sink.status()).toEqual({ bufferedBytes: 0, disconnected: true, failed: false });
  expect(f.port.onmessage).toBeNull();
  await f.sink.stop();
  expect(f.port.close).toHaveBeenCalledOnce();
});

it('does not pad or resend a complete second on an empty flush', async () => {
  const append = vi.fn<(bytes: Uint8Array) => Promise<void>>(async () => undefined);
  const f = await connect(append);
  for (let i = 0; i < 10; i++) f.feed(new Float32Array(1600).fill(i % 2 ? 1 : -1));
  await f.sink.stop();
  expect(append).toHaveBeenCalledOnce();
  const bytes = append.mock.calls[0][0];
  expect(bytes.length).toBe(32_000);
  expect([...bytes.slice(3198, 3202)]).toEqual([0, 128, 255, 127]);
});

it('honours the byte budget while a previous write is still pending', async () => {
  let release!: () => void;
  const append = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const f = await connect(append, 32_000);
  f.feed(new Float32Array(16_000));
  await Promise.resolve();
  expect(append).toHaveBeenCalledOnce();
  f.feed(new Float32Array(16_000));
  expect(f.sink.status()).toEqual({ bufferedBytes: 32_000, disconnected: true, failed: true });
  release();
  await expect(f.sink.stop()).rejects.toMatchObject({ code: 'CAPACITY_EXCEEDED' });
  expect(append).toHaveBeenCalledOnce();
  expect(f.source.disconnect).toHaveBeenCalledOnce();
  expect(f.port.close).toHaveBeenCalledOnce();
});

it('closes the port on a missed flush and never submits an unconfirmed tail', async () => {
  vi.useFakeTimers();
  const append = vi.fn(async () => undefined);
  const f = await connect(append);
  f.port.postMessage.mockImplementationOnce(() => undefined);
  f.feed(new Float32Array(1_600));
  const stopped = expect(f.sink.stop()).rejects.toMatchObject({ code: 'WORKLET_FLUSH_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(3000);
  await stopped;
  expect(f.port.onmessage).toBeNull();
  expect(f.port.close).toHaveBeenCalledOnce();
  expect(append).not.toHaveBeenCalled();
});
