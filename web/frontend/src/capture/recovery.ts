import { readCheckpoint, verifiedPcm } from './checkpoint';
import { CaptureError, type CaptureTransport, type RecordingReader } from './ports';
import { CaptureRuntime } from './runtime';

/** An explicit recovery owns no input, live writer or transcription queue. The server must seal this exact range. */
export async function uploadRecording(transport: CaptureTransport, cache: RecordingReader, classId: string, epochId: string): Promise<number> {
  const runtime = new CaptureRuntime(transport, { reader: cache }, { classSessionId: classId, courseId: null, semesterId: null }, 1_000_000_000);
  await runtime.restore(classId, epochId);
  const count = runtime.pendingCount();
  await runtime.authorizeRecovery();
  await runtime.uploadPending();
  return count;
}

function wavHeader(length: number) {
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
