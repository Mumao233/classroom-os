import { CaptureError, sha256, type Descriptor, type RecordingReader } from './ports';
import type { CaptureState } from './runtime';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

/** Only atomic appends publish an encrypted checkpoint. ACKs may have removed some of its chunks since then. */
export async function readCheckpoint(cache: RecordingReader, classroom: string, epoch: string): Promise<CaptureState> {
  const bytes = await cache.readCaptureState(classroom, epoch);
  if (!bytes) throw new CaptureError('LOCAL_CHUNK_MISSING');
  let state: CaptureState;
  try { state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as CaptureState; }
  catch { throw new CaptureError('INVALID_CAPTURE_STATE'); }
  finally { bytes.fill(0); }
  if (state?.version !== 1 || state.phase !== 'recording' || state.lease?.class_session_id !== classroom
    || state.lease.capture_epoch_id !== epoch || !Number.isSafeInteger(state.lease.fence_token) || state.lease.fence_token < 1
    || !Number.isSafeInteger(state.generation) || state.generation < 1 || !Number.isSafeInteger(state.nextSeq) || state.nextSeq < 1
    || !Number.isSafeInteger(state.nextSample) || state.nextSample < 1 || !Array.isArray(state.pending) || state.command
    || !Array.isArray(state.cleanup) || state.cleanup.length || !Array.isArray(state.unresolvedCommands) || state.unresolvedCommands.length)
    throw new CaptureError('INVALID_CAPTURE_STATE');
  let seq = -1, end = 0;
  for (const chunk of state.pending) {
    const d = chunk?.descriptor;
    if (!d || d.class_session_id !== classroom || d.capture_epoch_id !== epoch || !Number.isSafeInteger(d.seq)
      || d.seq <= seq || !Number.isSafeInteger(d.start_sample) || d.start_sample < end || !Number.isSafeInteger(d.end_sample)
      || !Number.isSafeInteger(d.byte_length) || d.byte_length < 2 || d.byte_length > 32000
      || (d.end_sample - d.start_sample) * 2 !== d.byte_length || d.channels !== 1 || d.sample_rate !== 16000
      || d.encoding !== 'pcm_s16le' || !/^[0-9a-f]{64}$/.test(d.sha256) || !uuid.test(chunk.prepareKey)
      || !uuid.test(chunk.putKey) || !uuid.test(chunk.chunkId)) throw new CaptureError('INVALID_CAPTURE_STATE');
    seq = d.seq; end = d.end_sample;
  }
  if (seq !== state.nextSeq - 1 || end !== state.nextSample) throw new CaptureError('INVALID_CAPTURE_STATE');
  const stored = new Set(await cache.listRecordingSeqs(classroom, epoch));
  const pending = state.pending.filter(item => stored.has(item.descriptor.seq));
  if (!pending.length || pending.length !== stored.size) throw new CaptureError('LOCAL_CHUNK_MISSING');
  return { ...state, pending, phase: 'recovery' };
}

export async function verifiedPcm(bytes: Uint8Array<ArrayBuffer> | null, descriptor: Descriptor) {
  if (!bytes) throw new CaptureError('LOCAL_CHUNK_MISSING');
  if (bytes.length !== descriptor.byte_length || await sha256(bytes) !== descriptor.sha256) {
    bytes.fill(0);
    throw new CaptureError('LOCAL_CHUNK_CORRUPT');
  }
  return bytes;
}
