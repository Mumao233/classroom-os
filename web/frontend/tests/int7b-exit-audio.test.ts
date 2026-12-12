import { afterEach, describe, expect, it, vi } from 'vitest';
import { readExitPage, registerExitPage } from '../src/app/exit-page';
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
const idlePage = { audio: { active: false, pending: 0, unsafe: false, fingerprint: '' }, edits: 0, elsewhere: false, fingerprint: '["",0,0,false]' };
async function readExitAudio(session: string) {
  const { audio, elsewhere } = await readExitPage(session);
  return { ...audio, elsewhere };
}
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
    cleanup.push(registerExitPage(session, room, false));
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
    const previous = registerExitPage(session, createViewerClassroomShell(room.deviceId), false);
    cleanup.push(registerExitPage(session, room, false));
    previous();
    room.pendingStops.set(source.class_session_id, { key: crypto.randomUUID(), body: {
      capture_epoch_id: source.capture_epoch_id, fence_token: 1, last_local_seq: 0, last_sample: 0,
      client_monotonic_ms: 0, manifest_sha256: '0'.repeat(64), known_gaps: [],
    } });
    expect(await readExitAudio(session)).toMatchObject({ active: false, pending: 0, unsafe: true, elsewhere: false });
    room.pendingStops.set(source.class_session_id, null);
    expect(await readExitAudio(session)).toEqual(idle);
  });

  it('counts only edited text, groups related fields and notices replacements without exposing text', async () => {
    vi.stubGlobal('navigator', {});
    const session = crypto.randomUUID(), room = createViewerClassroomShell('device');
    cleanup.push(registerExitPage(session, room, true));
    room.drafts.set('a', 'body', 'untouched copy');
    room.drafts.set('a', 'base', 'retry metadata');
    expect((await readExitPage(session)).edits).toBe(0);
    room.drafts.set('a', 'body', 'private edit', 'doc');
    room.drafts.set('a', 'note', 'private note', 'doc');
    const first = await readExitPage(session);
    expect(first.edits).toBe(1);
    expect(JSON.stringify(first)).not.toContain('private');
    room.drafts.set('a', 'note', 'another note', 'doc');
    expect((await readExitPage(session)).fingerprint).not.toBe(first.fingerprint);
    room.drafts.set('b', 'question', 'newer question', 'question');
    room.drafts.submitted('b', 'question', 'older question');
    expect((await readExitPage(session)).edits).toBe(2);
    expect((await readExitPage(crypto.randomUUID())).edits).toBe(0);
    room.drafts.submitted('b', 'question', 'newer question');
    room.drafts.set('a', 'body', '');
    expect((await readExitPage(session)).edits).toBe(1);
    room.drafts.set('a', 'note', '');
    expect((await readExitPage(session)).edits).toBe(0);
  });

  it('keeps an intentionally emptied note dirty until the editor confirms the save', async () => {
    vi.stubGlobal('navigator', {});
    const session = crypto.randomUUID(), room = createViewerClassroomShell('device');
    cleanup.push(registerExitPage(session, room, true));
    room.drafts.set('a', 'body', 'unchanged');
    room.drafts.set('a', 'note', 'old note');
    room.drafts.set('a', 'note', '', 'doc');
    expect((await readExitPage(session)).edits).toBe(1);
    room.drafts.set('a', 'body', '');
    room.drafts.set('a', 'note', '');
    expect((await readExitPage(session)).edits).toBe(0);
  });

  it('does not enable page draft prompts in builds without offline drafts', async () => {
    vi.stubGlobal('navigator', {});
    const session = crypto.randomUUID(), room = createViewerClassroomShell('device');
    cleanup.push(registerExitPage(session, room, false));
    room.drafts.set('a', 'body', 'edit', 'doc');
    expect((await readExitPage(session)).edits).toBe(0);
  });

  it('still checks local edits when a peer query fails', async () => {
    vi.stubGlobal('navigator', { locks: { query: async () => { throw new Error('unavailable'); }, request: vi.fn(async () => undefined) } });
    const session = crypto.randomUUID(), room = createViewerClassroomShell('device');
    cleanup.push(registerExitPage(session, room, true));
    room.drafts.set('a', 'body', 'edit', 'doc');
    expect(await readExitPage(session)).toMatchObject({ edits: 1, elsewhere: null });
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
    const otherTab = await import('../src/app/exit-page');
    const room = live(), source = lease(), session = crypto.randomUUID();
    const close = registerExitPage(session, room, true);
    cleanup.push(close);
    room.drafts.set('a', 'body', 'private edit', 'doc');
    await vi.waitFor(() => expect(held.size).toBe(1));
    expect([...held][0]).not.toContain('private');
    expect(await otherTab.readExitPage(session)).toMatchObject({ edits: 0, elsewhere: true });
    room.drafts.clear();
    await vi.waitFor(() => expect(held.size).toBe(0));
    expect(room.capture.start(source.class_session_id, source, consent)).toBe(true);
    await room.capture.settled?.();
    await vi.waitFor(() => expect(held.size).toBe(1));
    const [name] = held;
    expect(name).not.toContain(session);
    expect(name).not.toContain(source.class_session_id);
    expect(await readExitAudio(session)).toMatchObject({ unsafe: true, elsewhere: false });
    expect(await otherTab.readExitPage(session)).toMatchObject({ audio: { active: false, pending: 0, unsafe: false }, elsewhere: true });
    expect(await otherTab.readExitPage(crypto.randomUUID())).toEqual(idlePage);
    close();
    await vi.waitFor(() => expect(held.size).toBe(0));
    expect(await otherTab.readExitPage(session)).toEqual(idlePage);
  });
});
