import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthClient } from '../src/api/auth-client';
import { AuthenticatedCache } from '../src/cache/auth-cache';
import { readExitInventory } from '../src/cache/exit-inventory';
import { HistoricalCache, listLeftovers, type RecoverableKey } from '../src/cache/historical-cache';
import { cacheTransaction, metadataOf, STORES } from '../src/cache/indexed-db';
import { packRecording, unpackRecording } from '../src/cache/recording-codec';
import { checkRecordingSpace, listRecordings, removeRecording } from '../src/cache/recording-pool';
import { TrustedCache } from '../src/cache/trusted-cache';
import { namespaceOf, recordId } from '../src/cache/types';
import type { AudioDescriptor, AudioReceipt, CacheGrant, CacheMetadata, CipherRecord } from '../src/cache/types';
import type { components } from '../src/generated/openapi';

vi.mock('../src/cache/indexed-db', async importOriginal => ({
  ...await importOriginal<typeof import('../src/cache/indexed-db')>(), cacheTransaction: vi.fn(),
}));

const classroom = crypto.randomUUID(), epoch = crypto.randomUUID(), keyId = crypto.randomUUID();
const identity = { ownerId: crypto.randomUUID(), deviceId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
const ancestry = { semesterId: null, courseId: crypto.randomUUID(), classSessionId: classroom };
const options = { enabled: true, recordingEnabled: true, databaseName: 'synthetic-int7b3',
  limits: { draftBytes: 10_000, draftOperations: 2, recordingBytes: 1_000_000_000 } };
const grant = (): CacheGrant => ({ scope: 'recording_recovery', key_material_b64: btoa('a'.repeat(32)), key_epoch: 1,
  key_id: keyId, cache_policy_revision: 'synthetic', capture_epoch_id: epoch, recording_destroy_at: null,
  expires_at: new Date(Date.now() + 90 * 60_000).toISOString() });
const lease = (seconds = 60): components['schemas']['CaptureLease'] => ({
  capture_epoch_id: epoch, class_session_id: classroom, id: crypto.randomUUID(), fence_token: 1,
  expires_at: new Date(Date.now() + seconds * 1000).toISOString(), renew_after_seconds: seconds / 2,
  timeline_offset_ms: 0, sample_rate: 16000, channel_count: 1, encoding: 'pcm_s16le',
});
const pcm = new Uint8Array(32_000).fill(233);
async function descriptor(seq = 0): Promise<AudioDescriptor> {
  return { class_session_id: classroom, capture_epoch_id: epoch, seq, start_sample: 16_000 * seq, end_sample: 16_000 * (seq + 1),
    byte_length: pcm.length, sha256: Buffer.from(await crypto.subtle.digest('SHA-256', pcm)).toString('hex'),
    encoding: 'pcm_s16le', sample_rate: 16000, channels: 1 };
}
const durable = (descriptor: AudioDescriptor): AudioReceipt => ({ descriptor, id: crypto.randomUUID(), receipt_id: crypto.randomUUID(),
  durable_at: new Date().toISOString(), state: 'durable', asr_submission: 'not_submitted' });
const state = (generation: number) => new TextEncoder().encode('synthetic checkpoint ' + generation);
const append = (cache: TrustedCache, d: AudioDescriptor, generation = d.seq + 1) =>
  cache.putRecordingWithState(d, pcm, ancestry, 1, state(generation), generation);

// A synchronous transaction double for exercising the native Web Crypto paths. Browser acceptance covers actual IDB.
const stores = new Map<string, Map<string, unknown>>();
const metadata = () => [...stores.get('metadata')!.values()] as CacheMetadata[];
const request = (result: unknown) => ({ result: structuredClone(result), set onsuccess(fn: () => void) { fn(); } });
const opened: TrustedCache[] = [];
const estimate = vi.fn(async () => ({ quota: 600_000_000, usage: 300_000_000 }));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('navigator', { storage: { estimate } });
  vi.stubGlobal('IDBKeyRange', { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) });
  for (const name of STORES) stores.set(name, new Map());
  vi.mocked(cacheTransaction).mockImplementation((_name, _mode, run) => new Promise((done, fail) => {
    const tx = { objectStore: (name: string) => {
      const rows = stores.get(name)!;
      const save = (value: { id: string }) => rows.set(value.id, structuredClone(value));
      return {
        get: (id: string) => request(rows.get(id)), getAll: () => request([...rows.values()]),
        put: save, add: save, delete: (id: string) => rows.delete(id),
        index: (name: string) => ({
          getAll: (query: string[] & { lower: string; upper: string }) => request(metadata().filter(row => name === 'pool'
            ? row.namespace === query[0] && row.header.scope === query[1]
            : row.namespace >= query.lower && row.namespace <= query.upper)),
          openCursor: ({ lower }: { lower: string[] }) => {
            const value = metadata().find(row => row.namespace === lower[0] && row.header.scope === lower[1] && row.header.objectId === lower[2]);
            return request(value && { value });
          },
        }),
      };
    } };
    run(tx as unknown as IDBTransaction, done, fail);
  }));
});
afterEach(() => {
  for (const cache of opened.splice(0)) cache.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function unlock() {
  const cache = new TrustedCache(options);
  opened.push(cache);
  cache.bind(identity);
  await cache.unlock('recording_recovery', classroom, async () => grant(), epoch);
  return cache;
}

describe('INT-7b-3 per-epoch recording storage', () => {
  it('packs PCM as bytes, checks the descriptor hash and still reads the legacy sealed JSON payload', async () => {
    const d = await descriptor();
    const packed = await packRecording(d, pcm, 1);
    expect(packed.byteLength).toBeLessThan(pcm.length + 512);
    expect(unpackRecording(d, packed)).toEqual(pcm);
    expect(() => unpackRecording({ ...d, seq: 3 }, packed)).toThrow('REVISION_CONFLICT');
    await expect(packRecording({ ...d, sha256: '0'.repeat(64) }, pcm, 1)).rejects.toThrow('INVALID_INPUT');
    const previous = new TextEncoder().encode(JSON.stringify({ descriptor: d, fenceToken: 1, bytes: Array.from(pcm) }));
    expect(unpackRecording(d, previous)).toEqual(pcm);
  });

  it('imports separate non-extractable keys, never reads after 30 minutes, and handles a tail ACK without either key', async () => {
    const imports = vi.spyOn(crypto.subtle, 'importKey');
    const cache = await unlock(), d = await descriptor();
    expect(imports.mock.calls.map(call => [call[3], call[4]])).toEqual([[false, ['decrypt']], [false, ['encrypt']]]);
    expect(cache.recordingWritable(classroom, epoch)).toBe(false);
    await expect(append(cache, d)).rejects.toThrow('LOCKED');
    cache.renewRecordingLease(lease(3600));
    vi.advanceTimersByTime(30 * 60_000);
    expect(cache.recordingReadable(classroom, epoch)).toBe(false);
    expect(cache.recordingWritable(classroom, epoch)).toBe(true);
    await append(cache, d);
    await expect(cache.readRecording(d)).rejects.toThrow('LOCKED');
    await expect(cache.readCaptureState(classroom, epoch)).rejects.toThrow('LOCKED');
    cache.endRecordingLease(classroom, epoch);
    expect(cache.recordingWritable(classroom, epoch)).toBe(false);
    expect(() => cache.renewRecordingLease(lease())).toThrow();
    expect(cache.recordingUploadAllowed(d)).toBe(true);
    const wrong = { ...d, sha256: '0'.repeat(64) };
    expect(cache.recordingUploadAllowed(wrong)).toBe(false);
    await expect(cache.acknowledgeRecording(durable(wrong))).rejects.toThrow('REVISION_CONFLICT');
    expect(metadata()).toHaveLength(2);
    await cache.acknowledgeRecording(durable(d));
    expect(metadata()).toHaveLength(0);
    expect(cache.recordingUploadAllowed(d)).toBe(false);
  });

  it('binds leases to the epoch and original fence, and never extends a lapsed or revoked grant', async () => {
    const cache = await unlock(), d = await descriptor();
    cache.renewRecordingLease(lease());
    expect(() => cache.renewRecordingLease({ ...lease(), fence_token: 2 })).toThrow('INVALID_GRANT');
    await expect(append(cache, { ...d, capture_epoch_id: crypto.randomUUID() })).rejects.toThrow('LOCKED');
    vi.advanceTimersByTime(45_000);
    cache.renewRecordingLease(lease());
    vi.advanceTimersByTime(29_000);
    await append(cache, d);
    vi.advanceTimersByTime(31_000);
    expect(cache.recordingWritable(classroom, epoch)).toBe(false);
    expect(() => cache.renewRecordingLease(lease())).toThrow('LOCKED');
    expect(cache.recordingUploadAllowed(d)).toBe(false);
    expect(cache.recordingReadable(classroom, epoch)).toBe(true);
    cache.bind({ ...identity, ownerId: crypto.randomUUID() });
    expect(cache.recordingReadable(classroom, epoch)).toBe(false);
    await expect(cache.readRecording(d)).rejects.toThrow('LOCKED');
  });

  it('commits each cursor with its chunk, rejects stale checkpoints, and removes the cursor only on the last durable ACK', async () => {
    const cache = await unlock(), first = await descriptor(), second = await descriptor(1);
    cache.renewRecordingLease(lease());
    await append(cache, first);
    await expect(append(cache, second, 1)).rejects.toThrow('REVISION_CONFLICT');
    expect(await cache.listRecordingSeqs(classroom, epoch)).toEqual([0]);
    expect(await cache.readCaptureState(classroom, epoch)).toEqual(state(1));
    await append(cache, second);
    expect(metadata()).toHaveLength(3);
    expect(JSON.stringify(metadata())).not.toContain(first.sha256);
    expect((await readExitInventory(identity.ownerId, identity.deviceId)).recordings).toBe(2);
    expect((await listLeftovers(identity.ownerId, 'another-device'))[0].items).toBe(2);
    cache.close();
    const refreshed = await unlock();
    expect(await refreshed.readRecording(second)).toEqual(pcm);
    await expect(refreshed.acknowledgeRecording({ ...durable(first), state: 'pending' })).rejects.toThrow('INVALID_INPUT');
    await expect(refreshed.acknowledgeRecording(durable({ ...first, start_sample: 999 }))).rejects.toThrow('REVISION_CONFLICT');
    await refreshed.acknowledgeRecording(durable(first));
    expect(await refreshed.listRecordingSeqs(classroom, epoch)).toEqual([1]);
    expect(await refreshed.readCaptureState(classroom, epoch)).toEqual(state(2));
    await refreshed.acknowledgeRecording(durable(second));
    expect(await refreshed.readCaptureState(classroom, epoch)).toBeNull();
    expect(await listRecordings(identity.ownerId)).toEqual([]);
  });

  it('checks browser and global pool space separately, retaining the old cursor on full and cross-tab conflicts', async () => {
    estimate.mockResolvedValueOnce({ quota: 599_999_999, usage: 300_000_000 });
    await expect(checkRecordingSpace(identity.ownerId)).rejects.toThrow('QUOTA_EXCEEDED');
    await checkRecordingSpace(identity.ownerId);
    const cache = await unlock();
    cache.renewRecordingLease(lease());
    const first = await descriptor(), second = await descriptor(1);
    await append(cache, first);
    const [decision] = await listRecordings(identity.ownerId);
    const other = { ...identity, ownerId: 'someone-else' }, namespace = namespaceOf(other);
    const header = { ...metadata()[0].header, ownerId: other.ownerId };
    const foreign = { id: recordId(namespace, header), header, namespace, accessedAt: 0, bytes: 999_950_000 };
    stores.get('metadata')!.set(foreign.id, foreign);
    expect(await listRecordings(identity.ownerId)).toEqual([decision]);
    await expect(checkRecordingSpace(identity.ownerId)).rejects.toThrow('QUOTA_EXCEEDED');
    await expect(append(cache, second)).rejects.toThrow('QUOTA_EXCEEDED');
    expect(await cache.readCaptureState(classroom, epoch)).toEqual(state(1));
    foreign.bytes = 10;
    await append(cache, second);
    await expect(removeRecording(identity.ownerId, decision)).rejects.toThrow('REVISION_CONFLICT');
    await removeRecording(identity.ownerId, (await listRecordings(identity.ownerId))[0]);
    expect(metadata()).toEqual([foreign]);
  });

  it('refuses an ACK for replaced ciphertext and leaves the recovery checkpoint available after the tail grace period', async () => {
    const cache = await unlock(), d = await descriptor();
    cache.renewRecordingLease(lease(3600));
    await append(cache, d);
    const row = [...stores.get('records')!.values()][0] as CipherRecord;
    row.nonce[0] ^= 1;
    await expect(cache.acknowledgeRecording(durable(d))).rejects.toThrow('REVISION_CONFLICT');
    expect(metadata()).toContainEqual(metadataOf(row));
    vi.advanceTimersByTime(30 * 60_000);
    cache.endRecordingLease(classroom, epoch);
    vi.advanceTimersByTime(60_000);
    expect(cache.recordingUploadAllowed(d)).toBe(false);
    await expect(cache.acknowledgeRecording(durable(d))).rejects.toThrow('LOCKED');
    expect(metadata()).toHaveLength(2);
  });

  it('never sends recording credentials to a session that replaced this one while checking the cookie', async () => {
    const session = { session_id: identity.sessionId, user: { id: identity.ownerId }, device_id: identity.deviceId };
    const change = vi.fn(), request = vi.fn();
    const auth = { subscribeSession: (fn: (value: typeof session) => void) => { fn(session); return () => {}; },
      bootstrap: async () => ({ ...session, session_id: crypto.randomUUID() }), change, request } as unknown as AuthClient;
    const live = new AuthenticatedCache(auth, options);
    opened.push(live);
    await expect(live.unlockScope('recording_recovery', 'synthetic', undefined, classroom, epoch)).rejects.toThrow('STALE_OPERATION');
    expect(change).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('reports an empty epoch once after drain, without sending a stale report after account replacement', async () => {
    const session = { session_id: identity.sessionId, user: { id: identity.ownerId }, device_id: identity.deviceId };
    const request = vi.fn(async () => ({ items: [{ id: session.device_id, key_epoch: 1, trusted: false }] }));
    const holds = vi.fn(() => true);
    const auth = { subscribeSession: (fn: (value: typeof session) => void) => { fn(session); return () => {}; },
      bootstrap: async () => session, change: async () => grant(), request, holds } as unknown as AuthClient;
    for (const stale of [false, true]) {
      const live = new AuthenticatedCache(auth, options);
      opened.push(live);
      await live.unlockScope('recording_recovery', 'synthetic', undefined, classroom, epoch);
      live.renewRecordingLease(lease());
      live.endRecordingLease(classroom, epoch);
      request.mockClear();
      holds.mockReturnValue(!stale);
      live.reportDrained();
      live.reportDrained();
      expect(request).toHaveBeenCalledTimes(stale ? 0 : 1);
      if (!stale) expect(request).toHaveBeenCalledWith('/me/cache-pending', {
        device_id: session.device_id, key_id: keyId, pending_items: 0,
      });
      live.close();
    }
  });

  it('allows an untrusted device only the authorized epoch and historical read-only recovery up to server destruction', async () => {
    const session = { session_id: identity.sessionId, user: { id: identity.ownerId }, device_id: identity.deviceId };
    const change = vi.fn(async () => grant());
    const auth = { subscribeSession: (fn: (value: typeof session) => void) => { fn(session); return () => {}; },
      bootstrap: async () => session, change, serverClockOffset: () => null,
      request: async () => ({ items: [{ id: session.device_id, key_epoch: 1, trusted: false }] }) } as unknown as AuthClient;
    const live = new AuthenticatedCache(auth, options);
    opened.push(live);
    await expect(live.unlockScope('recording_recovery', 'synthetic', undefined, classroom)).rejects.toThrow('INVALID_INPUT');
    change.mockResolvedValueOnce({ ...grant(), capture_epoch_id: crypto.randomUUID() });
    await expect(live.unlockScope('recording_recovery', 'synthetic', undefined, classroom, epoch)).rejects.toThrow('INVALID_GRANT');
    await live.unlockScope('recording_recovery', 'synthetic', undefined, classroom, epoch);
    expect(change).toHaveBeenLastCalledWith('unlockCache', expect.anything(), expect.objectContaining({ capture_epoch_id: epoch }),
      'synthetic', undefined, '/me/cache-unlock');
    live.renewRecordingLease(lease());
    const d = await descriptor();
    await append(live, d);
    live.close();
    session.device_id = crypto.randomUUID();
    const destroyAt = new Date(Date.now() + 5_000).toISOString();
    const source = { key_id: keyId, key_version: 1, source_device_id: identity.deviceId, scope: 'recording_recovery',
      class_session_id: classroom, capture_epoch_id: epoch, destroy_at: destroyAt } as RecoverableKey;
    change.mockImplementationOnce(async () => ({ ...grant(), key_version: 1, source_device_id: identity.deviceId, recording_destroy_at: destroyAt }));
    const previous = new HistoricalCache(auth, source, options);
    opened.push(previous);
    await previous.unlockScope('recording_recovery', 'synthetic');
    expect(change).toHaveBeenLastCalledWith('recoverCache', expect.anything(), expect.objectContaining({ capture_epoch_id: epoch,
      source_device_id: identity.deviceId, device_id: session.device_id }), 'synthetic', undefined, '/me/cache-recover');
    expect(previous.recordingDestroyAt(classroom, epoch)).toBe(destroyAt);
    expect(await previous.readRecording(d)).toEqual(pcm);
    expect(() => previous.renewRecordingLease(lease())).toThrow('LOCKED');
    await expect(append(previous, d)).rejects.toThrow('LOCKED');
    vi.advanceTimersByTime(5_000);
    await expect(previous.readRecording(d)).rejects.toThrow('LOCKED');
  });
});
