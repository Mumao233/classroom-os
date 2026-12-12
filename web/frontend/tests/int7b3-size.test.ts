import canonicalize from 'canonicalize';
import { expect, it } from 'vitest';
import { packRecording } from '../src/cache/recording-codec';
import { RECORDING_BYTES, stateId } from '../src/cache/recording-pool';
import type { CacheHeader } from '../src/cache/types';
import { sha256, type Descriptor, type Lease, type PendingChunk } from '../src/capture/ports';
import type { CaptureState } from '../src/capture/runtime';

const encoder = new TextEncoder();

/** Match TrustedCache's logical pool accounting. The 128-bit tag is already in Web Crypto's ciphertext. */
async function measure(key: CryptoKey, header: CacheHeader, payload: Uint8Array<ArrayBuffer>) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encoder.encode(canonicalize(header));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, payload);
  return { ciphertext: sealed.byteLength, nonce: iv.byteLength, aad: additionalData.byteLength,
    pool: sealed.byteLength + iv.byteLength + additionalData.byteLength };
}

// Accelerated byte count only. No real-time capture, microphone, browser disk usage or IndexedDB performance is measured.
it('INT-7b-3 measures 90 and 120 minutes of synthetic encrypted PCM with every chunk still pending', async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const classroom = crypto.randomUUID(), epoch = crypto.randomUUID();
  const lease: Lease = {
    id: crypto.randomUUID(), class_session_id: classroom, capture_epoch_id: epoch, fence_token: 1,
    expires_at: '2026-12-12T12:01:00.000Z', renew_after_seconds: 30, timeline_offset_ms: 0,
    sample_rate: 16000, channel_count: 1, encoding: 'pcm_s16le',
  };
  const base: CacheHeader = {
    schema: 2, scope: 'recording_recovery', ownerId: crypto.randomUUID(), deviceId: crypto.randomUUID(),
    keyId: crypto.randomUUID(), keyVersion: 1, objectId: '', revision: 1, generation: 1,
    ancestry: { semesterId: crypto.randomUUID(), courseId: crypto.randomUUID(), classSessionId: classroom },
  };
  // Reuse one second of PCM. Only the pending descriptors and retry keys need to survive each iteration.
  const pcm = new Uint8Array(lease.sample_rate * 2);
  const samples = new DataView(pcm.buffer);
  for (let i = 0; i < lease.sample_rate; i++) {
    samples.setInt16(i * 2, Math.round(16_000 * Math.sin(2 * Math.PI * 440 * i / lease.sample_rate)), true);
  }
  const pending: PendingChunk[] = [];
  let ciphertextBytes = 0, nonceBytes = 0, aadBytes = 0, envelopeBytes = 0;
  for (let seq = 0; seq < 120 * 60; seq++) {
    samples.setInt16(0, seq, true);
    const seconds = seq + 1;
    const descriptor: Descriptor = {
      class_session_id: classroom, capture_epoch_id: epoch, seq,
      start_sample: seq * lease.sample_rate, end_sample: seconds * lease.sample_rate,
      byte_length: pcm.byteLength, sha256: await sha256(pcm), encoding: lease.encoding,
      sample_rate: lease.sample_rate, channels: lease.channel_count,
    };
    const packed = await packRecording(descriptor, pcm, lease.fence_token);
    const chunk = await measure(key, { ...base, objectId: JSON.stringify([classroom, epoch, seq]) }, packed);
    ciphertextBytes += chunk.ciphertext;
    nonceBytes += chunk.nonce;
    aadBytes += chunk.aad;
    envelopeBytes += packed.byteLength - pcm.byteLength;
    pending.push({ descriptor, chunkId: crypto.randomUUID(), prepareKey: crypto.randomUUID(), putKey: crypto.randomUUID() });
    if (seconds !== 90 * 60 && seconds !== 120 * 60) continue;

    // An atomic append replaces the previous checkpoint. Count only the one retained at this milestone.
    const state: CaptureState = { version: 1, lease, generation: seconds + 2, phase: 'recording', nextSeq: seconds,
      nextSample: descriptor.end_sample, pending, cleanup: [], unresolvedCommands: [] };
    const checkpoint = await measure(key, { ...base, objectId: stateId(classroom, epoch), revision: lease.fence_token,
      generation: state.generation }, encoder.encode(JSON.stringify(state)));
    const pcmBytes = seconds * pcm.byteLength;
    const poolBytes = ciphertextBytes + nonceBytes + aadBytes + checkpoint.pool;
    const ratio = poolBytes / pcmBytes;
    console.info('INT-7b-3 accelerated synthetic bytes', JSON.stringify({
      minutes: seconds / 60, chunks: pending.length, pcmBytes, envelopeBytes, ciphertextBytes, nonceBytes, aadBytes,
      checkpoint, poolBytes, ratio, legacyEstimatedRatio: 3.6, realtime: false, browserDiskOrIdbBenchmark: false,
    }));
    expect(pending).toHaveLength(seconds);
    expect(pcmBytes).toBe(seconds === 5400 ? 172_800_000 : 230_400_000);
    expect(ciphertextBytes).toBe(pcmBytes + envelopeBytes + seconds * 16);
    expect(nonceBytes).toBe(seconds * 12);
    expect(checkpoint.pool).toBeGreaterThan(seconds * 400);
    expect(poolBytes).toBeLessThan(RECORDING_BYTES);
    expect(ratio).toBeLessThan(1.1);
  }
}, 120_000);
