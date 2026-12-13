// @vitest-environment jsdom
import { createElement } from 'react';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CaptureSource } from '../src/capture/session';
import { manifestSha256 } from '../src/capture/ports';
import { createEventStream, type AccountEvent } from '../src/app/event-stream';

const input = vi.hoisted(() => ({ deliver: null as null | ((bytes: Uint8Array<ArrayBuffer>) => Promise<void>), opened: 0, closed: 0 }));
vi.mock('../src/app/capture-source', () => ({ captureInput: { notice: '测试输入', open: (async append => {
  input.opened++; input.deliver = append;
  return { failed: () => false, stop: async () => { input.closed++; } };
}) as CaptureSource } }));
import Workspace, { type WorkspaceHost } from '../src/app/Workspace';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';

const at = '2026-12-02T00:00:00Z';
const empty = { items: [], next_cursor: null };

/** The page's side of the event stream socket. */
class FakeSocket extends EventTarget {
  static all: FakeSocket[] = [];
  sent: unknown[] = [];
  constructor(readonly url: URL | string, readonly protocol: string) { super(); FakeSocket.all.push(this); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.dispatchEvent(new Event('close')); }
  open() { this.dispatchEvent(new Event('open')); }
  push(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: typeof value === 'string' ? value : JSON.stringify(value) })); }
}

beforeEach(() => {
  FakeSocket.all = [];
  Object.assign(input, { deliver: null, opened: 0, closed: 0 });
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('ResizeObserver', class { observe() { /* no layout */ } unobserve() { /* no layout */ } disconnect() { /* no layout */ } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear(); history.replaceState(null, '', '/'); });

describe('INT-6 account event stream', () => {
  const ticket = () => Promise.resolve({ ticket: 't', expires_at: at, path: '/api/web/v1/ws/events' as const, subprotocol: 'classroom.v1' as const });
  const final = (id: string, cursor: string) => ({ protocol_version: 1, type: 'transcript.final', sent_at: at, event_id: id, cursor, data: {} });

  it('authenticates with a new ticket each time and continues after the last applied event', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    const gaps = vi.fn();
    const issued = vi.fn(ticket);
    const stop = createEventStream({ ticket: issued, onEvent: (event: AccountEvent) => seen.push((event as { event_id: string }).event_id), onGap: gaps, retryMs: 10 }).start();
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.all[0]!;
    expect(String(first.url)).toBe(`ws://${location.host}/api/web/v1/ws/events`);
    expect(first.protocol).toBe('classroom.v1');
    first.open();
    expect(first.sent).toEqual([{ type: 'authenticate', ticket: 't' }]);
    expect(gaps).toHaveBeenCalledTimes(1);
    first.push(final('1', 'c1'));
    first.push(final('1', 'c1'));
    first.push({ protocol_version: 1, type: 'something.new', sent_at: at, data: {} });
    first.close();
    await vi.advanceTimersByTimeAsync(100);
    const second = FakeSocket.all[1]!;
    second.open();
    expect(second.sent).toEqual([{ type: 'authenticate', ticket: 't' }, { type: 'resume.after', cursor: 'c1' }]);
    expect(gaps).toHaveBeenCalledTimes(1);
    second.push(final('1', 'c1'));
    second.push(final('2', 'c2'));
    expect(seen).toEqual(['1', '2']);
    second.push({ protocol_version: 1, type: 'resync.required', sent_at: at, connection_seq: 1, data: { reason: 'cursor_expired', snapshot_path: '/api/web/v1/sync/bootstrap' } });
    expect(gaps).toHaveBeenCalledTimes(2);
    // An unreadable frame drops the connection; without a position everything is read again.
    second.push('not json');
    await vi.advanceTimersByTimeAsync(100);
    FakeSocket.all[2]!.open();
    expect(FakeSocket.all[2]!.sent).toHaveLength(1);
    expect(gaps).toHaveBeenCalledTimes(3);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(3);
    expect(issued).toHaveBeenCalledTimes(3);
  });

  it('waits longer after each refused ticket and never connects to another path', async () => {
    vi.useFakeTimers();
    const issued = vi.fn().mockRejectedValueOnce(new Error('refused')).mockResolvedValue({ ticket: 't', expires_at: at, path: 'https://elsewhere.test/', subprotocol: 'classroom.v1' });
    const stop = createEventStream({ ticket: issued, onEvent: () => undefined, onGap: () => undefined, retryMs: 10 }).start();
    await vi.advanceTimersByTimeAsync(9);
    expect(issued).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(issued.mock.calls.length).toBeGreaterThan(2);
    expect(FakeSocket.all).toHaveLength(0);
    stop();
  });
});

describe('INT-6 signed-in classroom', () => {
  function server() {
    const id = crypto.randomUUID();
    const epoch = crypto.randomUUID();
    const user = { id: crypto.randomUUID(), revision: 1, created_at: at, updated_at: at, email: 'a@example.test', nickname: '合成用户', school: '', major: '', role: 'student', status: 'active', mfa_enabled: false };
    const session = { user, session_id: crypto.randomUUID(), device_id: crypto.randomUUID(), csrf_token: 'a'.repeat(43) };
    const classroom = { id, revision: 1, created_at: at, updated_at: at, course_id: crypto.randomUUID(), title: '合成课堂', language: 'zh', started_at: null as string | null, capture_ended_at: null as string | null,
      effective_capture_ms: 0, known_gap_count: 0, unknown_gap_count: 0, audio_expires_at: null, adopted_transcript_version_id: null, deleted_at: null,
      flows: { capture: 'idle', upload: 'pending', asr: 'idle', ai: 'idle', sync: 'synced' } };
    const consents = (n: number) => ({ microphone: { version: `m${n}`, text: `麦克风原文 ${n}` }, recovery: { version: `r${n}`, text: `恢复原文 ${n}` }, asr: { version: `a${n}`, text: `识别原文 ${n}` } });
    const sessions: ((value: { session_id: string } | null) => void)[] = [];
    const state = { version: 1, refuse: false, lose: false, loseStop: false, signedOut: false, deleted: false, quota: false, held: null as string | null, replaceOnChunk: false, calls: [] as { method: string; path: string; body: Record<string, unknown> | null; key: string | null }[], classroom };
    const chunks = new Map<string, Record<string, unknown>>();
    vi.stubGlobal('fetch', vi.fn(async (target: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(target), 'https://classroom.test').pathname.replace('/api/web/v1', '');
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
      state.calls.push({ method, path, body, key: new Headers(init?.headers).get('Idempotency-Key') });
      if (path === '/me') return Response.json(user);
      if (path === '/me/quota') return Response.json({ buckets: [], platform_billing_state: 'normal', asr_enabled: true, ai_enabled: true });
      if (path === '/me/preferences') return Response.json({ revision: 1, reading_font_px: 17, explanation_language: 'auto', automatic_explanation: false });
      if (path === '/meta') return Response.json({ capture_consents: consents(state.version) });
      if (path === '/ws-tickets') return Response.json({ ticket: 't', expires_at: at, path: '/api/web/v1/ws/events', subprotocol: 'classroom.v1' }, { status: 201 });
      if (state.deleted && path.includes(id)) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
      if (path === `/class-sessions/${id}`) return Response.json(classroom);
      if (path.endsWith('/capture/acquire')) {
        if (state.refuse) { state.refuse = false; state.version = 2; return Response.json({ error: { code: 'CONSENT_REQUIRED' } }, { status: 409 }); }
        if (state.held && body!.expected_lease_id !== state.held) return Response.json({ error: { code: 'LEASE_CONFLICT', conflict_id: state.held } }, { status: 409 });
        classroom.started_at = at; classroom.flows.capture = 'recording';
        if (state.lose) { state.lose = false; throw new TypeError('Failed to fetch'); }
        return Response.json({ id: crypto.randomUUID(), class_session_id: id, capture_epoch_id: epoch, fence_token: 1, expires_at: new Date(Date.now() + 30_000).toISOString(), renew_after_seconds: 15, timeline_offset_ms: 0, sample_rate: 16000, channel_count: 1, encoding: 'pcm_s16le' });
      }
      if (path.endsWith('/audio-chunks')) {
        if (state.signedOut) return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
        // Another session takes over while this answer is on its way.
        if (state.replaceOnChunk) for (const listener of sessions) listener({ session_id: crypto.randomUUID() });
        const chunk = { id: crypto.randomUUID(), descriptor: { class_session_id: id, encoding: 'pcm_s16le', sample_rate: 16000, channels: 1, ...body! }, state: 'pending', durable_at: null, receipt_id: crypto.randomUUID(), asr_submission: 'not_submitted' };
        delete (chunk.descriptor as Record<string, unknown>).fence_token;
        chunks.set(chunk.id, chunk);
        return Response.json(chunk);
      }
      if (method === 'PUT') return Response.json({ ...chunks.get(path.split('/')[2]!)!, state: 'durable', durable_at: at });
      if (path.endsWith('/asr-streams') && state.quota) return Response.json({ error: { code: 'QUOTA_EXCEEDED' } }, { status: 409 });
      if (path.endsWith('/asr-streams')) return Response.json({ id: crypto.randomUUID(), state: 'succeeded', submitted_end_sample: 16000 }, { status: 201 });
      if (path.endsWith('/capture/stop') && state.loseStop) { state.loseStop = false; throw new TypeError('Failed to fetch'); }
      if (path.endsWith('/capture/stop')) { classroom.capture_ended_at = at; classroom.flows.capture = 'ended'; return Response.json({ class_session_id: id, capture_epoch_id: epoch, sealed: true, expected_last_seq: 0, durable_ranges: [], missing_ranges: [], unknown_provider_ranges: [], audio_expires_at: null }); }
      return Response.json(empty);
    }));
    const host = { client: { csrf: session.csrf_token, subscribeSession: (listener: (value: { session_id: string } | null) => void) => {
      sessions.push(listener); listener(session);
      return () => { const index = sessions.indexOf(listener); if (index >= 0) sessions.splice(index, 1); };
    } }, session, verified: 0, security: createElement('p', null, '账号页'),
      onLeaveSecurity: () => undefined, onVerify: () => undefined, onSessionEnded: vi.fn() } as unknown as WorkspaceHost;
    return { state, id, epoch, host };
  }
  const start = async (id: string, host: WorkspaceHost) => {
    history.replaceState(null, '', `/classrooms/${id}/live`);
    const view = render(createElement(Workspace, host));
    const agree = await screen.findByRole('checkbox', { name: /同意开始采集/ });
    await waitFor(() => expect((agree as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(agree);
    fireEvent.click(screen.getByRole('button', { name: '开始采集' }));
    return view;
  };

  it('starts with the texts shown, confirms audio, shows subtitles and seals the recorded range', async () => {
    const { state, id, epoch, host } = server();
    await start(id, host);
    expect(screen.getByTestId('capture-consents').textContent).toContain('识别原文 1');
    await waitFor(() => expect(input.opened).toBe(1));
    expect(state.calls.find(call => call.path.endsWith('/capture/acquire'))!.body).toMatchObject({ microphone_consent_version: 'm1', recovery_consent_version: 'r1', asr_consent_version: 'a1' });
    await act(() => input.deliver!(new Uint8Array(32000)));
    await waitFor(() => expect(state.calls.some(call => call.method === 'PUT')).toBe(true), { timeout: 3000 });
    await waitFor(() => expect(state.calls.find(call => call.path.endsWith('/asr-streams'))?.body).toMatchObject({ mode: 'live', consent_version: 'a1' }), { timeout: 3000 });
    // The running capture follows the user to every page.
    const bar = await screen.findByTestId('capture-bar');
    expect(bar.textContent).toContain('正在采集');
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(true);
    const socket = FakeSocket.all[0]!;
    const segment = crypto.randomUUID();
    await act(async () => {
      socket.open();
      socket.push({ protocol_version: 1, type: 'transcript.partial', sent_at: at, connection_seq: 1, data: { class_session_id: id, stream_id: 's', segment_id: segment, sequence: 0, audio_offset_ms: 0, status: 'partial', text: '临时字幕', provider_request_id: null, revision: 1 } });
    });
    await screen.findByText('临时字幕');
    await act(async () => socket.push({ protocol_version: 1, type: 'transcript.final', sent_at: at, event_id: crypto.randomUUID(), cursor: 'c1', data: { class_session_id: id, stream_id: 's', segment_id: segment, segment_revision_id: crypto.randomUUID(), transcript_version_id: crypto.randomUUID(), sequence: 0, audio_offset_ms: 0, end_ms: 900, status: 'final', text: '正式字幕', provider_request_id: null, revision: 2, timestamp_source: 'provider_segment' } }));
    await screen.findByText('正式字幕');
    expect(screen.queryByText('临时字幕')).toBeNull();
    fireEvent.click(within(bar).getByRole('button', { name: /结束/ }));
    await waitFor(() => expect(state.calls.some(call => call.path.endsWith('/capture/stop'))).toBe(true), { timeout: 3000 });
    expect(state.calls.find(call => call.path.endsWith('/capture/stop'))!.body).toMatchObject({ capture_epoch_id: epoch, last_local_seq: 0, last_sample: 16000, manifest_sha256: await manifestSha256(epoch, 0, 16000) });
    expect(input.closed).toBe(1);
    await waitFor(() => expect(screen.queryByTestId('capture-bar')).toBeNull());
  });

  it.each([
    ['搜索', ''], ['课堂详情', '详情'], ['课件图片', '课件'],
  ])('PR-12a: %s can end the active capture inside the modal', async (name, trigger) => {
    const { state, id, epoch, host } = server();
    await start(id, host);
    await waitFor(() => expect(input.opened).toBe(1));
    if (trigger) fireEvent.click(within(await screen.findByTestId('classroom-toolbar')).getByRole('button', { name: trigger }));
    else fireEvent.keyDown(window, { ctrlKey: true, key: 'k' });
    const dialog = await screen.findByRole('dialog', { name });
    const stop = within(dialog).getByRole('button', { name: /停止.*采集/ });
    expect((stop as HTMLButtonElement).type).toBe('button');
    expect(input.closed).toBe(0);
    fireEvent.click(stop);
    const stops = () => state.calls.filter(call => call.path.endsWith('/capture/stop'));
    await waitFor(() => expect(stops()).toHaveLength(1));
    expect(stops()[0]).toMatchObject({ method: 'POST', path: `/class-sessions/${id}/capture/stop`,
      body: { capture_epoch_id: epoch, fence_token: 1, last_sample: 0 } });
    expect(input.closed).toBe(1);
    expect(screen.queryByTestId('capture-bar')).toBeNull();
    expect(screen.queryByRole('button', { name: /停止.*采集/ })).toBeNull();
    if (trigger) expect(screen.getByRole('dialog', { name })).toBe(dialog);
    else expect(screen.queryByRole('dialog', { name })).toBeNull();
    expect(state.calls.filter(call => call.method === 'POST' && !['/ws-tickets', '/capture/acquire', '/capture/stop']
      .some(end => call.path.endsWith(end)))).toEqual([]);
  });

  it('PR-12a: losing the stop reply preserves the form and retry reuses the exact range and key', async () => {
    const { state, id, host } = server();
    state.loseStop = true;
    await start(id, host);
    await waitFor(() => expect(input.opened).toBe(1));
    fireEvent.click(within(await screen.findByTestId('classroom-toolbar')).getByRole('button', { name: '课件' }));
    const modal = await screen.findByRole('dialog', { name: '课件图片' });
    fireEvent.click(within(modal).getByRole('button', { name: '停止本页采集' }));
    await within(modal).findByText(/服务端尚未确认.*前往课后处理核对/);
    expect(within(modal).queryByRole('link', { name: '前往课后处理核对' })).toBeNull();
    expect(location.pathname).toBe(`/classrooms/${id}/live`);
    expect(within(modal).getByTestId('slides-panel')).toBeTruthy();
    expect(input.closed).toBe(1);
    const stops = () => state.calls.filter(call => call.path.endsWith('/capture/stop'));
    expect(stops()).toHaveLength(1);
    expect(stops()[0]!.key).toBeTruthy();
    fireEvent.click(within(modal).getByRole('button', { name: '关闭' }));
    fireEvent.click(await screen.findByRole('link', { name: '前往课后处理核对' }));
    const confirm = await screen.findByRole('button', { name: '重试确认停止范围' });
    await waitFor(() => expect((confirm as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(stops()).toHaveLength(2));
    expect(stops()[1]).toEqual(stops()[0]);
    await waitFor(() => expect(screen.queryByRole('link', { name: '前往课后处理核对' })).toBeNull());
    expect(input.opened).toBe(1);
  });

  it('PR-12a: closing the details dialog without choosing stop keeps the capture and restores focus', async () => {
    const { state, id, host } = server();
    await start(id, host);
    await waitFor(() => expect(input.opened).toBe(1));
    const trigger = within(await screen.findByTestId('classroom-toolbar')).getByRole('button', { name: '详情' });
    trigger.focus();
    fireEvent.click(trigger);
    const modal = await screen.findByRole('dialog', { name: '课堂详情' });
    await within(modal).findByRole('button', { name: '停止本页采集' });
    fireEvent.keyDown(modal, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('capture-bar')).toBeTruthy();
    expect(state.calls.some(call => call.path.endsWith('/capture/stop'))).toBe(false);
    expect(input.closed).toBe(0);
  });

  it('PR-12a: the search palette has no capture action before starting', async () => {
    const { id, host } = server();
    history.replaceState(null, '', `/classrooms/${id}/live`);
    render(createElement(Workspace, host));
    await screen.findByTestId('classroom-prep');
    fireEvent.keyDown(window, { ctrlKey: true, key: 'k' });
    const dialog = await screen.findByRole('dialog', { name: '搜索' });
    expect(within(dialog).queryByRole('button', { name: /停止.*采集/ })).toBeNull();
    expect(input.opened).toBe(0);
  });

  it('asks again when the server published other consent texts, and opens no input before that', async () => {
    const { state, id, host } = server();
    state.refuse = true;
    await start(id, host);
    await screen.findByText(/采集授权说明已更新/);
    await waitFor(() => expect(screen.getByTestId('capture-consents').textContent).toContain('识别原文 2'));
    const agree = screen.getByRole('checkbox', { name: /同意开始采集/ }) as HTMLInputElement;
    expect(agree.checked).toBe(false);
    expect((screen.getByRole('button', { name: '开始采集' }) as HTMLButtonElement).disabled).toBe(true);
    expect(input.opened).toBe(0);
    fireEvent.click(agree);
    fireEvent.click(screen.getByRole('button', { name: '开始采集' }));
    await waitFor(() => expect(input.opened).toBe(1));
    expect(state.calls.filter(call => call.path.endsWith('/capture/acquire')).at(-1)!.body).toMatchObject({ asr_consent_version: 'a2' });
  });

  it('offers the same start again when its answer was lost, instead of calling it another page', async () => {
    const { state, id, host } = server();
    state.lose = true;
    await start(id, host);
    await screen.findByTestId('start-unconfirmed');
    expect(input.opened).toBe(0);
    const again = () => screen.getByRole('button', { name: '再次确认开始' }) as HTMLButtonElement;
    await waitFor(() => expect(again().disabled).toBe(false));
    fireEvent.click(again());
    await waitFor(() => expect(input.opened).toBe(1));
    const sent = state.calls.filter(call => call.path.endsWith('/capture/acquire'));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it('continues a capture that was never ended only after the user agreed to end that one', async () => {
    const { state, id, host } = server();
    state.held = crypto.randomUUID();
    state.classroom.started_at = at; state.classroom.flows.capture = 'recording';
    history.replaceState(null, '', `/classrooms/${id}/live`);
    render(createElement(Workspace, host));
    fireEvent.click(await screen.findByRole('button', { name: /在本页继续采集/ }));
    const agree = await screen.findByRole('checkbox', { name: /同意开始采集/ }) as HTMLInputElement;
    await waitFor(() => expect(agree.disabled).toBe(false));
    fireEvent.click(agree);
    fireEvent.click(screen.getByRole('button', { name: '开始采集' }));
    const takeover = within(await screen.findByTestId('takeover')).getByRole('checkbox');
    const button = () => screen.getByRole('button', { name: '开始采集' }) as HTMLButtonElement;
    expect(button().disabled).toBe(true);
    expect(input.opened).toBe(0);
    fireEvent.click(takeover);
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await waitFor(() => expect(input.opened).toBe(1));
    expect(state.calls.filter(call => call.path.endsWith('/capture/acquire')).map(call => [call.body!.confirm_takeover, call.body!.expected_lease_id])).toEqual([[false, null], [true, state.held]]);
  });

  it('shows subtitles on a page that cannot record, and forgets them with the session', () => {
    const shell = createViewerClassroomShell(crypto.randomUUID());
    const changed = vi.fn();
    shell.subscribe(changed);
    const event = { protocol_version: 1, type: 'transcript.partial', sent_at: at, connection_seq: 1, data: { class_session_id: 'c1', stream_id: 's', segment_id: 'g', sequence: 0, audio_offset_ms: 0, status: 'partial', text: '临时字幕', provider_request_id: null, revision: 1 } };
    shell.applyTranscript(event as Parameters<typeof shell.applyTranscript>[0]);
    expect(shell.capture.liveSegments('c1').map(item => item.text)).toEqual(['临时字幕']);
    expect(shell.capture.liveSegments('c2')).toEqual([]);
    expect(changed).toHaveBeenCalled();
    shell.close();
    expect(shell.capture.liveSegments('c1')).toEqual([]);
  });

  it('hides the class and what was said in it when an upload is the first to learn that it was deleted', async () => {
    const { state, id, host } = server();
    await start(id, host);
    await waitFor(() => expect(input.opened).toBe(1));
    await act(async () => {
      FakeSocket.all[0]!.open();
      FakeSocket.all[0]!.push({ protocol_version: 1, type: 'transcript.partial', sent_at: at, connection_seq: 1, data: { class_session_id: id, stream_id: 's', segment_id: crypto.randomUUID(), sequence: 0, audio_offset_ms: 0, status: 'partial', text: '临时字幕', provider_request_id: null, revision: 1 } });
    });
    await screen.findByText('临时字幕');
    state.deleted = true;
    await act(() => input.deliver!(new Uint8Array(32000)));
    await waitFor(() => expect(screen.queryByText('临时字幕')).toBeNull(), { timeout: 3000 });
    await waitFor(() => expect(document.body.textContent).not.toContain('合成课堂'), { timeout: 3000 });
    expect(screen.queryByTestId('capture-bar')).toBeNull();
  });

  it('says why transcription stopped and goes on with it only when asked', async () => {
    const { state, id, host } = server();
    state.quota = true;
    await start(id, host);
    await waitFor(() => expect(input.opened).toBe(1));
    await act(() => input.deliver!(new Uint8Array(32000)));
    const banner = await screen.findByTestId('transcription-blocked', {}, { timeout: 3000 });
    expect(banner.textContent).toContain('额度已用完');
    const asked = () => state.calls.filter(call => call.path.endsWith('/asr-streams')).length;
    expect(asked()).toBe(1);
    state.quota = false;
    fireEvent.click(within(banner).getByRole('button', { name: '继续转写' }));
    await waitFor(() => expect(asked()).toBe(2), { timeout: 3000 });
    await waitFor(() => expect(screen.queryByTestId('transcription-blocked')).toBeNull());
  });

  it('leaves the account when an upload is the first to learn that the session is over', async () => {
    const { state, id, host } = server();
    await start(id, host);
    await waitFor(() => expect(input.opened).toBe(1));
    expect(host.onSessionEnded).not.toHaveBeenCalled();
    state.signedOut = true;
    await act(() => input.deliver!(new Uint8Array(32000)));
    await waitFor(() => expect(host.onSessionEnded).toHaveBeenCalled(), { timeout: 3000 });
  });

  it('INT fix: a workspace replaced between preparing a chunk and its upload sends nothing more', async () => {
    const { state, id, host } = server();
    await start(id, host);
    await waitFor(() => expect(input.opened).toBe(1));
    state.replaceOnChunk = true;
    await act(() => input.deliver!(new Uint8Array(32000)));
    await waitFor(() => expect(state.calls.some(call => call.path.endsWith('/audio-chunks'))).toBe(true), { timeout: 3000 });
    const after = state.calls.length;
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
    expect(state.calls.slice(after)).toEqual([]);
    expect(state.calls.some(call => call.method === 'PUT')).toBe(false);
  });

  it('closes the input when the signed-in session ends', async () => {
    const { id, host } = server();
    const view = await start(id, host);
    await waitFor(() => expect(input.opened).toBe(1));
    view.unmount();
    await waitFor(() => expect(input.closed).toBe(1));
    const leave = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leave);
    expect(leave.defaultPrevented).toBe(false);
  });
});
