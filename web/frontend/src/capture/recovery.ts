import { readCheckpoint, verifiedPcm } from './checkpoint';
import { CaptureError, type CaptureTransport, type RecordingLease, type RecordingQueue, type RecordingReader } from './ports';
import { CaptureRuntime } from './runtime';

/** An explicit recovery owns no input, live writer or transcription queue. The server must seal this exact range. */
export async function uploadRecording(transport: CaptureTransport, cache: RecordingReader & Pick<RecordingLease, 'recordingReadable'>,
  classId: string, epochId: string, serverClockOffset?: () => number | null, acknowledged?: RecordingQueue['acknowledged']): Promise<number> {
  const runtime = new CaptureRuntime(transport, { reader: cache, acknowledged },
    { classSessionId: classId, courseId: null, semesterId: null }, 1_000_000_000);
  const key = crypto.randomUUID();
  const assertReadable = () => {
    if (!cache.recordingReadable(classId, epochId)) throw new CaptureError('RECORDING_LOCKED');
  };
  const serverTime = () => {
    const offset = serverClockOffset?.();
    // HTTP Date is truncated to a whole second. Use the conservative end of that second.
    return Date.now() + (offset == null ? 0 : offset + 1000);
  };
  let expiresAt = 0, deadline = 0, renewWithin = 0;
  const remaining = () => {
    assertReadable();
    const ms = Math.min(expiresAt - serverTime(), deadline - performance.now());
    if (!Number.isFinite(ms)) throw new CaptureError('INVALID_RECOVERY_GRANT');
    if (ms <= 0) throw new CaptureError('RECOVERY_AUTHORIZATION_EXPIRED');
    return ms;
  };
  const authorize = async () => {
    assertReadable();
    const previous = expiresAt;
    expiresAt = Date.parse(await runtime.authorizeRecovery(key));
    deadline = performance.now() + expiresAt - serverTime();
    const lifetime = remaining();
    // Allow time for both HTTP requests. A grant capped by the same session/retention end cannot extend again.
    renewWithin = expiresAt > previous ? Math.min(10_000, lifetime / 2) : 0;
  };
  assertReadable();
  await runtime.restore(classId, epochId);
  const count = runtime.pendingCount();
  await authorize();
  while (runtime.pendingCount()) {
    if (remaining() <= renewWithin) await authorize();
    // Only a still-valid grant is renewed. Any refusal or expiry stops this action and preserves the pending bytes.
    await runtime.uploadPending(1, remaining);
  }
  return count;
}

export function wavHeader(length: number) {
  if (length > 1_000_000_000) throw new CaptureError('CAPACITY_EXCEEDED');
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const text = (start: number, value: string) => header.set(new TextEncoder().encode(value), start);
  text(0, 'RIFF');
  view.setUint32(4, length + 36, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, length, true);
  return header;
}

/** Concatenate only the still-local chunks in sequence order. Export is never an ACK. */
export async function exportRecording(cache: RecordingReader, classId: string, epochId: string): Promise<Blob> {
  const { pending } = await readCheckpoint(cache, classId, epochId);
  const length = pending.reduce((sum, chunk) => sum + chunk.descriptor.byte_length, 0);
  const parts: BlobPart[] = [wavHeader(length)];
  for (const { descriptor } of pending) {
    const bytes = await verifiedPcm(await cache.readRecording(descriptor), descriptor);
    try { parts.push(new Blob([bytes])); }
    finally { bytes.fill(0); }
  }
  // A concurrent deletion, account switch or ACK invalidates this snapshot.
  const latest = new Set(await cache.listRecordingSeqs(classId, epochId));
  if (latest.size !== pending.length || pending.some(chunk => !latest.has(chunk.descriptor.seq))) throw new CaptureError('STALE_ACCOUNT');
  return new Blob(parts, { type: 'audio/wav' });
}
