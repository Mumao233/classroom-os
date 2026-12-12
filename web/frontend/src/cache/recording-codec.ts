import canonicalize from 'canonicalize';
import { CacheError } from './types';
import type { AudioDescriptor } from './types';

/** The authenticated plaintext is a length-prefixed descriptor, followed by raw PCM16. */
export async function packRecording(descriptor: AudioDescriptor, pcm: Uint8Array<ArrayBuffer>, fenceToken: number) {
  if (!descriptor.capture_epoch_id || !Number.isSafeInteger(fenceToken) || fenceToken < 1 || descriptor.byte_length !== pcm.byteLength
    || descriptor.encoding !== 'pcm_s16le' || descriptor.sample_rate !== 16000 || descriptor.channels !== 1
    || !Number.isSafeInteger(descriptor.seq) || descriptor.seq < 0 || !Number.isSafeInteger(descriptor.start_sample)
    || descriptor.start_sample < 0 || !Number.isSafeInteger(descriptor.end_sample) || descriptor.end_sample <= descriptor.start_sample
    || (descriptor.end_sample - descriptor.start_sample) * 2 !== pcm.byteLength) throw new CacheError('INVALID_INPUT');
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', pcm))].map(value => value.toString(16).padStart(2, '0')).join('');
  if (hash !== descriptor.sha256) throw new CacheError('INVALID_INPUT');
  const info = new TextEncoder().encode(JSON.stringify({ descriptor, fenceToken }));
  const payload = new Uint8Array(4 + info.length + pcm.length);
  new DataView(payload.buffer).setUint32(0, info.length);
  payload.set(info, 4);
  payload.set(pcm, 4 + info.length);
  return payload;
}

export function unpackRecording(descriptor: AudioDescriptor, bytes: Uint8Array<ArrayBuffer>) {
  try {
    // Earlier cache versions sealed a JSON array of samples. Never rewrite one without a live lease.
    const legacy = bytes[0] === 0x7b;
    const offset = legacy ? bytes.length : 4 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    const info = new TextDecoder('utf-8', { fatal: true }).decode(legacy ? bytes : bytes.subarray(4, offset));
    const record = JSON.parse(info) as { descriptor: AudioDescriptor; bytes: number[] };
    if (canonicalize(record.descriptor) !== canonicalize(descriptor)) throw new CacheError('REVISION_CONFLICT');
    if ((legacy ? record.bytes.length : bytes.length - offset) !== descriptor.byte_length) throw new CacheError('CORRUPT_RECORD');
    return legacy ? Uint8Array.from(record.bytes) : bytes.slice(offset);
  } catch (error) { throw error instanceof CacheError ? error : new CacheError('CORRUPT_RECORD'); }
}
