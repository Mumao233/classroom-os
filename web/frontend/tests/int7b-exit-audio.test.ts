import { afterEach, describe, expect, it, vi } from 'vitest';
import { readExitAudio, registerExitAudio } from '../src/app/exit-audio';
import { createLiveClassroom } from '../src/app/live-classroom';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';
import type { CaptureSource } from '../src/capture/session';
import type { Lease } from '../src/capture/ports';

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const idle = { active: false, pending: 0, unsafe: false, fingerprint: '', elsewhere: false };
const consent = { microphone: 'synthetic', recovery: 'synthetic', asr: 'synthetic' };
function lease(): Lease {
  return { id: crypto.randomUUID(), class_session_id: crypto.randomUUID(), capture_epoch_id: crypto.randomUUID(),
    fence_token: 1, expires_at: new Date(Date.now() + 30_000).toISOString(), renew_after_seconds: 15,
    timeline_offset_ms: 0, sample_rate: 16000, channel_count: 1, encoding: 'pcm_s16le' };
}
function live(openSource: CaptureSource = async () => ({ failed: () => false, stop: async () => undefined })) {
  const room = createLiveClassroom({
    deviceId: crypto.randomUUID(), identity: { csrf: 'synthetic' }, openSource,
    api: () => { throw new Error('No transcription in this test'); },
    transport: async () => { throw new TypeError('Offline'); }, readClass: async () => true,
  });
  cleanup.push(room.close);
  return room;
}

describe('INT-7b-2 memory recording inventory', () => {
  it('protects a stopped input until its tail is stored, even when another classroom starts', async () => {
    vi.stubGlobal('navigator', {});
    vi.useFakeTimers();
    let finish!: () => void;
    const stopped = new Promise<void>(resolve => { finish = resolve; });
    const room = live(async append => ({
      failed: () => false,
      stop: async () => { await stopped; await append(new Uint8Array(1000)); },
    }));
    const first = lease(), second = lease(), session = crypto.randomUUID();
    cleanup.push(registerExitAudio(session, room));
    expect(await readExitAudio(session)).toEqual(idle);
    expect(room.capture.start(first.class_session_id, first, consent)).toBe(true);
    await room.capture.settled?.();
    const recording = await readExitAudio(session);
    expect(recording).toMatchObject({ active: true, pending: 0, unsafe: true });
    room.capture.stopLocal();
    const closing = await readExitAudio(session);
    expect(closing).toMatchObject({ active: false, pending: 0, unsafe: true });
    expect(closing.fingerprint).not.toBe(recording.fingerprint);
    expect(room.capture.start(second.class_session_id, second, consent)).toBe(true);
    await room.capture.settled?.();
    // The upload loop must not prune the earlier epoch while the source still has its last bytes.
    await vi.advanceTimersByTimeAsync(501);
    finish();
    await vi.waitFor(() => expect(room.exitAudio().pending).toBe(1));
    expect(room.capture.pendingChunks(second.class_session_id)).toBe(0);
    room.capture.stopLocal();
    await vi.waitFor(() => expect(room.exitAudio().pending).toBe(2));
    expect(await readExitAudio(session)).toMatchObject({ active: false, unsafe: true, pending: 2 });
    room.revoke(first.class_session_id);
    expect(room.exitAudio().pending).toBe(1);
    expect(await readExitAudio(crypto.randomUUID())).toEqual(idle);
    room.close();
    expect(await readExitAudio(session)).toEqual(idle);
  });

  it('preserves the local check without Web Locks, including an unconfirmed stop and a stale cleanup', async () => {
    vi.stubGlobal('navigator', {});
    const session = crypto.randomUUID(), source = lease(), room = live();
    const previous = registerExitAudio(session, createViewerClassroomShell(room.deviceId));
    cleanup.push(registerExitAudio(session, room));
    previous();
    room.pendingStops.set(source.class_session_id, { key: crypto.randomUUID(), body: {
      capture_epoch_id: source.capture_epoch_id, fence_token: 1, last_local_seq: 0, last_sample: 0,
      client_monotonic_ms: 0, manifest_sha256: '0'.repeat(64), known_gaps: [],
    } });
    expect(await readExitAudio(session)).toMatchObject({ active: false, pending: 0, unsafe: true, elsewhere: false });
    room.pendingStops.set(source.class_session_id, null);
    expect(await readExitAudio(session)).toEqual(idle);
  });

  it('shows only a peer warning to a different tab of this session and releases it at cleanup', async () => {
    const held = new Set<string>();
    vi.stubGlobal('navigator', { locks: {
      request: async (name: string, hold: () => Promise<void>) => {
        held.add(name);
        try { await hold(); } finally { held.delete(name); }
      },
      query: async () => ({ held: [...held].map(name => ({ name })), pending: [] }),
    } });
    vi.resetModules();
    const otherTab = await import('../src/app/exit-audio');
    const room = live(), source = lease(), session = crypto.randomUUID();
    const close = registerExitAudio(session, room);
    cleanup.push(close);
    expect(room.capture.start(source.class_session_id, source, consent)).toBe(true);
    await room.capture.settled?.();
    await vi.waitFor(() => expect(held.size).toBe(1));
    const [name] = held;
    expect(name).not.toContain(session);
    expect(name).not.toContain(source.class_session_id);
    expect(await readExitAudio(session)).toMatchObject({ unsafe: true, elsewhere: false });
    expect(await otherTab.readExitAudio(session)).toMatchObject({ active: false, pending: 0, unsafe: false, elsewhere: true });
    expect(await otherTab.readExitAudio(crypto.randomUUID())).toEqual(idle);
    close();
    await vi.waitFor(() => expect(held.size).toBe(0));
    expect(await otherTab.readExitAudio(session)).toEqual(idle);
  });
});
