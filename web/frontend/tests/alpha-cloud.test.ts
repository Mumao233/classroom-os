// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { cloudHost, createAlphaCloudClient, resolveCloudUrl, type CloudOffer, type CloudChange } from '../src/api/alpha-cloud';
import { AdminApi } from '../src/pages/admin/AdminApi';
import { AppDataProvider, type AppData } from '../src/features/data';
import { createCaptionStream } from '../src/capture/alpha-stream';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';
import { createLocalRecordingRoom, LocalRecordingHost, LocalRecordingPanel } from '../src/capture/LocalRecordingPanel';
import { createMicrophoneSource } from '../src/capture/microphone-source';
import type { CaptureSource } from '../src/capture/session';

vi.hoisted(() => { vi.stubEnv('MODE', 'alpha'); });
vi.mock('../src/capture/microphone-source', () => ({ createMicrophoneSource: vi.fn() }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetAllMocks(); });
afterAll(() => { vi.unstubAllEnvs(); });

const classId = crypto.randomUUID(), streamId = crypto.randomUUID();
const prefix = '/api/web/v1/alpha-cloud';
const streamPath = prefix + '/streams/' + streamId;
const asrUrl = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const aiUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
const config = { configured: true, revision: 2, model: 'fun-asr-realtime', host: 'dashscope.aliyuncs.com', api_url: null };
const aiConfig = { ...config, model: 'qwen-plus' };
const offer: CloudOffer = { classId, config, confirmed: true };
const consent = { class_session_id: classId, consent: 'alpha-cloud-v2', host: config.host, model: config.model, revision: 2, confirmed: true };
const result = { partial: '暂定', finals: ['已确认的第一句', '仅供核对的第二句'] };

function service(admin = false) {
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  const flags = { configured: true, frameStatus: 200, tail: Promise.resolve(), tailPartial: '', reasoning: undefined as string | undefined };
  const status = {
    asr: { ...config, api_url: admin ? asrUrl : null },
    ai: { ...aiConfig, api_url: admin ? aiUrl : null },
  };
  const send = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : (init?.body as Uint8Array | undefined)?.slice();
    const headers = new Headers(init?.headers);
    const path = String(url);
    calls.push({ url: path, method: init!.method!, headers, body });
    if (path === prefix + '/status') return Response.json({ ...status, asr: { ...status.asr, configured: flags.configured } });
    if (path === prefix + '/configuration') return Response.json({
      ...status, [body.kind]: { configured: body.key !== null, model: body.model, revision: body.revision + 1,
        host: new URL(body.api_url).hostname, api_url: body.api_url },
    });
    if (path === prefix + '/open') return Response.json({ stream_id: streamId });
    if (path.startsWith(streamPath + '/frames/')) return Response.json(result, { status: flags.frameStatus });
    if (path === streamPath + '/finish') {
      await flags.tail;
      return Response.json({ partial: flags.tailPartial, finals: ['尾句'] });
    }
    if (path === streamPath + '/abort') return Response.json({ accepted: true });
    if (path === prefix + '/ask') return Response.json({ answer: '这是合成回答。', reasoning_content: flags.reasoning });
    throw new Error('unexpected request');
  });
  return { calls, send, flags, status, api: createAlphaCloudClient(() => 'tab', send) };
}

function panel(account?: { role: 'student' | 'admin'; mfa_enabled: boolean }) {
  const backend = service(account?.role === 'admin');
  vi.stubGlobal('fetch', backend.send);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:synthetic'; }
    static revokeObjectURL() {}
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const inputs: Parameters<CaptureSource>[0][] = [];
  vi.mocked(createMicrophoneSource).mockImplementation(prompt => async (append, scope) => {
    let level = 0;
    inputs.push(bytes => {
      level = Math.abs(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt16(0, true)) / 32768;
      return append(bytes);
    });
    prompt(scope, () => {}, () => {});
    return { readLevel: () => level, failed: () => false, async stop() { await append(new Uint8Array([1, 2])); } };
  });
  const room = createLocalRecordingRoom(createViewerClassroomShell('device'));
  type Host = Parameters<typeof LocalRecordingHost>[0];
  const session = { csrf_token: 'tab', session_id: 'session', user: { id: 'owner' }, device_id: 'device' } as Host['session'];
  const client: Host['client'] = {
    csrf: 'tab', holds: () => true,
    subscribeSession(listener) { listener(session); return () => {}; },
  };
  const children = account ? createElement(QueryClientProvider, { client: new QueryClient() },
    createElement(AppDataProvider, {
      value: { online: true, accountKey: 'admin-test', api: { me: async () => account } } as unknown as AppData,
      children: createElement(AdminApi),
    })) : createElement(LocalRecordingPanel, { classId, title: '合成课堂', disabled: false });
  const sessionEvents = { verify: vi.fn(), ended: vi.fn() };
  const tree = (locked: boolean) => createElement(MemoryRouter, null, createElement(LocalRecordingHost, {
    room, client, session, locked, children, sessionEvents,
  }));
  const rendered = render(tree(false));
  return { ...backend, room, inputs, sessionEvents, lock: () => rendered.rerender(tree(true)) };
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (name: string) => act(async () => { fireEvent.click(button(name)); });
const choose = async () => {
  await click('录音并实时转写');
  await screen.findByRole('dialog', { name: '本次云端实时转写' });
  expect(button('允许本次开麦并转写').disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('我已获发言者许可，同意本次实时转写'));
  await click('允许本次开麦并转写');
};

describe('Alpha cloud calls require a fresh user decision', () => {
  it('honours a queued opt-out even if another tab has already re-enabled background recording', async () => {
    let hidden = false;
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => hidden ? 'hidden' : 'visible');
    const key = 'classroom-os.background.v1.' + createHash('sha256').update('background:v1:owner').digest('hex');
    const env = panel();
    try {
      await click('录音并实时转写');
      fireEvent.click(await screen.findByLabelText(/允许本次在后台继续向/));
      fireEvent.click(screen.getByLabelText('我已获发言者许可，同意本次实时转写'));
      await click('允许本次开麦并转写');
      await act(async () => { await env.inputs[0](new Uint8Array(32000)); });
      await waitFor(() => expect(env.room.localRecorder.snapshot().cloud).toBe('streaming'));
      hidden = true;
      fireEvent(document, new Event('visibilitychange'));
      localStorage.setItem(key, '0');
      const next = '1:' + crypto.randomUUID();
      localStorage.setItem(key, next);
      fireEvent(window, new StorageEvent('storage', { key: key + '-peer', newValue: '0' }));
      expect(env.room.localRecorder.snapshot().phase).toBe('recording');
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key, newValue: '0' }));
        window.dispatchEvent(new StorageEvent('storage', { key, oldValue: '0', newValue: next }));
      });
      expect(env.room.localRecorder.snapshot()).toMatchObject({
        phase: 'paused', cloud: 'interrupted', bytes: 32000, background: false, cloudBackground: false,
      });
      hidden = false;
      fireEvent(document, new Event('visibilitychange'));
      await act(async () => { await env.inputs[0](new Uint8Array(32000)); });
      expect(env.inputs).toHaveLength(1);
      expect(env.calls.filter(call => call.url.startsWith(streamPath + '/frames/'))).toHaveLength(1);
      expect(env.calls.filter(call => call.url === streamPath + '/abort')).toHaveLength(1);
    } finally { localStorage.removeItem(key); }
  });

  it.each([true, false])('continues local sound but sends hidden frames only under this explicit grant (%s)', async allowed => {
    let hidden = false;
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => hidden ? 'hidden' : 'visible');
    const env = panel();
    await click('录音并实时转写');
    const extra = await screen.findByLabelText(/允许本次在后台继续向 dashscope.aliyuncs.com/);
    expect((extra as HTMLInputElement).checked).toBe(false);
    if (allowed) fireEvent.click(extra);
    expect(button('允许本次开麦并转写').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('我已获发言者许可，同意本次实时转写'));
    await click('允许本次开麦并转写');
    const frames = () => env.calls.filter(call => call.url.startsWith(streamPath + '/frames/'));
    const push = () => act(async () => { await env.inputs[0](new Uint8Array(32000)); });
    await push();
    await waitFor(() => expect(env.room.localRecorder.snapshot().cloud).toBe('streaming'));
    const before = frames().length;
    expect(before).toBeGreaterThan(0);
    hidden = true;
    fireEvent(document, new Event('visibilitychange'));
    await push();
    expect(env.room.localRecorder.snapshot().bytes).toBe(64000);
    expect(frames().length > before).toBe(allowed);
    fireEvent(window, new Event('offline'));
    const stopped = frames().length;
    hidden = false;
    fireEvent(document, new Event('visibilitychange'));
    await push();
    expect(frames()).toHaveLength(stopped);
    expect(env.calls.filter(call => call.url === prefix + '/open')).toHaveLength(1);
    await click('停止录音');
  });

  it.each([401, 403])('reports a refused status to the session host without opening a stream (%i)', async status => {
    const env = panel();
    env.send.mockResolvedValueOnce(Response.json({}, { status }));
    await click('录音并实时转写');
    expect(env.sessionEvents.ended).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    expect(env.sessionEvents.verify).toHaveBeenCalledTimes(status === 403 ? 1 : 0);
    expect(env.inputs).toHaveLength(0);
    expect(env.send).toHaveBeenCalledOnce();
  });

  it('ignores refusals belonging to a previous session or cancelled request', async () => {
    let token = 'first';
    const controller = new AbortController();
    const events = { verify: vi.fn(), ended: vi.fn() };
    const send = vi.fn(async () => {
      if (token === 'first') token = 'second';
      else controller.abort();
      return Response.json({}, { status: 401 });
    });
    const api = createAlphaCloudClient(() => token, send, events);
    await expect(api.status(controller.signal)).rejects.toMatchObject({ kind: 'stale' });
    await expect(api.status(controller.signal)).rejects.toMatchObject({ kind: 'stale' });
    expect(events.ended).not.toHaveBeenCalled();
    expect(events.verify).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('matches v2 Unicode limits on both sides of a single question', async () => {
    const env = service();
    const signal = new AbortController().signal;
    const input = { ...offer, config: aiConfig };
    const question = '𠮷'.repeat(512), context = '🎵'.repeat(4000);
    for (const [q, c] of [[question + '？', context], [question, context + '。'], ['  ', ''], ['问题', '\u0000'], ['\ud800', '']]) {
      await expect(env.api.ask(input, q, c, signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    }
    expect(env.send).not.toHaveBeenCalled();
    await env.api.ask(input, question, context, signal);
    expect(env.calls[0].body).toMatchObject({ question, context });
    expect(env.send).toHaveBeenCalledOnce();
  });

  it('rejects malformed or oversized replies without replay or partial results', async () => {
    const env = service();
    const signal = new AbortController().signal;
    const item = { answer: '合成文本' };
    const badAnswers = [
      Response.json(item, { status: 202 }), new Response(JSON.stringify(item)), Response.json({ answer: '字'.repeat(16385) }),
      new Response('{', { headers: { 'Content-Type': 'application/json' } }), Response.json({ answer: '\udfff' }),
    ];
    for (const response of badAnswers) {
      env.send.mockResolvedValueOnce(response);
      await expect(env.api.ask({ ...offer, config: aiConfig }, '问题', '', signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    }
    const badBatches = [
      { partial: '字'.repeat(8193), finals: [] }, { partial: '', finals: Array(129).fill('字') },
      { partial: '', finals: ['定稿', '  '] }, { partial: '', finals: ['🎵'.repeat(8193)] },
      { partial: '', finals: ['𠮷'.repeat(8192), '字'.repeat(8192), '多'] },
    ];
    for (const batch of badBatches) {
      env.send.mockResolvedValueOnce(Response.json(batch));
      await expect(env.api.finish(streamId, signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    }
    expect(env.send).toHaveBeenCalledTimes(badAnswers.length + badBatches.length);
  });

  it('decodes multi-byte text split between chunks and respects the exact receipt limit', async () => {
    const env = service();
    const signal = new AbortController().signal;
    const receipt = { partial: '', finals: ['𠮷'.repeat(8192), '字'.repeat(8192)] };
    const bytes = new TextEncoder().encode(JSON.stringify(receipt));
    const split = bytes.indexOf(0xf0) + 1;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    });
    env.send.mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'application/json' } }));
    await expect(env.api.finish(streamId, signal)).resolves.toEqual(receipt);
    expect(env.send).toHaveBeenCalledOnce();
  });

  it('stops reading an oversized JSON response before parsing, even without Content-Length', async () => {
    const env = service();
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(131_072).fill(32));
        controller.enqueue(new TextEncoder().encode('{"answer":"合成回答"}'));
      },
      cancel,
    });
    env.send.mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'application/json' } }));
    const request = env.api.ask({ ...offer, config: aiConfig }, '问题', '', new AbortController().signal);
    await expect(request).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(env.send).toHaveBeenCalledOnce();
  });

  it('drops a trailing preview even if a previous server returns it with the final caption', async () => {
    const env = panel();
    env.flags.tailPartial = '不应保留的暂定字幕';
    await choose();
    await act(async () => env.inputs[0](new Uint8Array(32000)));
    await screen.findByText('已确认的第一句');
    await click('停止录音');
    await screen.findByText('尾句');
    const view = env.room.localRecorder.snapshot();
    expect(view.cloud).toBe('finished');
    expect(view.partial).toBe('');
    expect(view.captions.at(-1)).toBe('尾句');
    expect(view.captionGroups.at(-1)?.last).toBe(view.captions.length - 1);
    expect(document.body.textContent).not.toContain(env.flags.tailPartial);
    act(() => env.room.localRecorder.clear());
    expect(env.room.localRecorder.snapshot().captionGroups).toEqual([]);
  });

  it('shows the actual recipient at confirmation and during use, and binds the original choice to each send', async () => {
    const env = panel();
    const asr = { ...config, model: 'speech/v3', host: 'speech.example.com' };
    const ai = { ...aiConfig, model: 'qa:3.1', host: 'chat.example.com' };
    env.status.asr = asr;
    env.status.ai = ai;
    await click('录音并实时转写');
    expect(screen.getByRole('dialog').textContent).toContain(asr.host);
    expect(screen.getByRole('dialog').textContent).toContain(asr.model);
    expect(screen.getByRole('dialog').textContent).not.toContain('百炼');
    env.status.asr = { ...asr, host: 'replacement.example.com', revision: 3 };
    fireEvent.click(screen.getByLabelText('我已获发言者许可，同意本次实时转写'));
    await click('允许本次开麦并转写');
    await act(async () => env.inputs[0](new Uint8Array(32000)));
    await screen.findByText('已确认的第一句');
    expect(env.calls[1].body).toEqual({ ...consent, host: asr.host, model: asr.model });
    expect(screen.getByText(/本次转写由/).textContent).toContain(asr.host + ' · ' + asr.model);
    await click('停止录音');
    fireEvent.change(screen.getByLabelText('提问内容'), { target: { value: '请解释' } });
    await click('核对发送内容');
    expect(screen.getByRole('dialog').textContent).toContain(ai.host);
    expect(screen.getByRole('dialog').textContent).toContain(ai.model);
    env.status.ai = { ...ai, host: 'replacement.example.com', revision: 3 };
    await click('确认发送');
    await screen.findByText('这是合成回答。');
    expect(env.calls.at(-1)?.body).toEqual({ ...consent, model: ai.model, host: ai.host, question: '请解释', context: '' });
    expect(screen.getByText(/AI 可能出错/).textContent).toContain(ai.host + ' · ' + ai.model);
  });

  it('requires a host even from old servers and rejects mismatched URL and consent host', async () => {
    const env = service();
    const signal = new AbortController().signal;
    for (const fields of [{ host: undefined }, { host: 'localhost' }, { api_url: 'wss://another.example.com/v2' }]) {
      env.send.mockResolvedValueOnce(Response.json({ asr: { ...config, ...fields }, ai: aiConfig }));
      await expect(env.api.status(signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    }
    expect(env.send.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('keeps provider notes collapsed per turn, renders only text and never re-sends on toggle', async () => {
    const env = panel();
    const ask = async (text: string) => {
      fireEvent.change(screen.getByLabelText('提问内容'), { target: { value: text } });
      await click('核对发送内容');
      await click('确认发送');
    };
    env.flags.reasoning = '<b>模拟分析</b>';
    await ask('第一次');
    const first = screen.getByText('思考过程');
    const panelOne = first.closest('details')!;
    expect(panelOne.open).toBe(false);
    expect(screen.getByText('这是合成回答。').closest('details')).toBeNull();
    expect(panelOne.querySelector('b')).toBeNull();
    fireEvent.click(first);
    expect(panelOne.open).toBe(true);
    expect(panelOne.textContent).toContain(env.flags.reasoning);
    env.flags.reasoning = '第二次分析';
    await ask('第二次');
    expect(panelOne.open).toBe(true);
    expect(screen.getByText('第二次分析').closest('details')?.open).toBe(false);
    fireEvent.click(first);
    expect(panelOne.open).toBe(false);
    env.flags.reasoning = undefined;
    await ask('第三次');
    expect(screen.getAllByText('思考过程')).toHaveLength(2);
    expect(env.calls).toHaveLength(6);
    expect(env.calls.at(-1)?.body).toEqual({ ...consent, model: aiConfig.model, question: '第三次', context: '' });
  });

  it('requires a final answer and bounds separately returned reasoning text', async () => {
    const env = service();
    for (const reply of [{ reasoning_content: '未完成' }, { answer: '答', reasoning_content: ['分析'] },
      { answer: '答', reasoning_content: '长'.repeat(16_385) }]) {
      env.send.mockResolvedValueOnce(Response.json(reply));
      await expect(env.api.ask({ ...offer, config: aiConfig }, '问题', '', new AbortController().signal))
        .rejects.toMatchObject({ kind: 'invalid_response' });
    }
    expect(env.send).toHaveBeenCalledTimes(3);
  });

  it('does not open the microphone on cancel or send anything for a local recording', async () => {
    const env = panel();
    expect(env.calls).toEqual([]);
    await click('录音并实时转写');
    await click('取消');
    expect(env.inputs).toHaveLength(0);
    await click('开始录音');
    await click('允许本次使用麦克风');
    await act(async () => env.inputs[0](new Uint8Array(32000)));
    await click('停止录音');
    expect(env.calls.map(call => call.url)).toEqual([prefix + '/status']);
    expect(screen.getByRole('link', { name: '下载 WAV' })).toBeTruthy();
  });

  it('does not open an unconfigured stream or start on a refused microphone grant', async () => {
    const env = panel();
    env.flags.configured = false;
    await click('录音并实时转写');
    await screen.findByText(/实时转写尚未配置/);
    expect(env.inputs).toHaveLength(0);
    env.flags.configured = true;
    vi.mocked(createMicrophoneSource).mockReturnValueOnce(async () => { throw new Error('denied'); });
    await choose();
    await screen.findByText(/未能开启麦克风/);
    expect(env.calls.some(call => call.method === 'POST')).toBe(false);
  });

  it('streams raw mono PCM in order, finishes the tail on pause and asks again to resume', async () => {
    const env = panel();
    await choose();
    const bytes = new Uint8Array(32000).fill(7);
    await act(async () => env.inputs[0](bytes));
    await screen.findByText('已确认的第一句');
    expect(bytes.every(byte => !byte)).toBe(true);
    await click('暂停');
    await screen.findByText('尾句');
    expect(env.calls.map(call => call.url)).toEqual([prefix + '/status', prefix + '/open',
      streamPath + '/frames/0', streamPath + '/frames/1', streamPath + '/finish']);
    expect(env.calls[1].body).toEqual(consent);
    expect(env.calls[2].headers.get('Content-Type')).toBe('application/octet-stream');
    expect((env.calls[2].body as Uint8Array).length).toBe(32000);
    expect((env.calls[2].body as Uint8Array)[0]).toBe(7);
    expect(env.calls[3].body).toEqual(new Uint8Array([1, 2]));
    expect(env.calls[4].body).toEqual({});
    expect(env.calls.every(call => call.headers.get('X-CSRF-Token') === 'tab')).toBe(true);
    const keys = env.calls.slice(1).map(call => call.headers.get('Idempotency-Key'));
    expect(keys.every(key => key && /^[0-9a-f-]{36}$/.test(key))).toBe(true);
    expect(new Set(keys).size).toBe(4);
    await click('继续录音并转写');
    expect(button('允许本次开麦并转写').disabled).toBe(true);
    expect(env.inputs).toHaveLength(1);
  });

  it.each(['live', 'paused', 'cancel'])('waits for the last caption before classroom navigation from %s', async mode => {
    const env = panel();
    const recorder = env.room.localRecorder;
    let release!: () => void;
    env.flags.tail = new Promise<void>(resolve => { release = resolve; });
    await choose();
    await act(async () => env.inputs[0](new Uint8Array(32000).fill(12)));
    await screen.findByText('已确认的第一句');
    expect(recorder.snapshot().captionTimes).toEqual([1, 1]);
    expect(recorder.readLevel()).toBeGreaterThan(0);
    if (mode === 'paused') await click('暂停');
    const closed = vi.fn();
    let leaving!: Promise<void>;
    await act(async () => { leaving = recorder.finishClass(classId).then(closed); });
    expect(recorder.readLevel()).toBe(0);
    await waitFor(() => expect(env.calls.at(-1)?.url).toBe(streamPath + '/finish'));
    expect(closed).not.toHaveBeenCalled();
    await act(async () => {
      if (mode === 'cancel') recorder.stopSending();
      release();
      await leaving;
    });
    expect(closed).toHaveBeenCalledWith(mode !== 'cancel');
    expect(recorder.snapshot().captions.includes('尾句')).toBe(mode !== 'cancel');
    expect(env.calls.filter(c => c.url.endsWith('/abort'))).toHaveLength(mode === 'cancel' ? 1 : 0);
    expect(recorder.snapshot().url).toBeTruthy();
  });

  it.each([409, 429, 502, 503])('stops cloud sends on HTTP %i without losing the local WAV', async status => {
    const env = panel();
    env.flags.frameStatus = status;
    await choose();
    await act(async () => env.inputs[0](new Uint8Array(32000)));
    await screen.findByText(/本机录音仍在继续/);
    await act(async () => env.inputs[0](new Uint8Array(32000)));
    await click('停止录音');
    expect(env.room.localRecorder.snapshot().bytes).toBe(64002);
    expect(env.calls.filter(call => call.url.includes('/frames/'))).toHaveLength(1);
    expect(env.calls.at(-1)?.url).toBe(streamPath + '/abort');
    expect(screen.getByRole('link', { name: '下载 WAV' })).toBeTruthy();
  });

  it.each(['offline', 'lock', 'leave', 'clear'])('aborts without replay on %s', async reason => {
    const env = panel();
    await choose();
    await act(async () => env.inputs[0](new Uint8Array(32000)));
    await screen.findByText('已确认的第一句');
    await act(async () => {
      if (reason === 'lock') env.lock();
      if (reason === 'leave') env.room.localRecorder.leave(classId);
      if (reason === 'clear') env.room.localRecorder.clear();
      if (reason === 'offline') window.dispatchEvent(new Event('offline'));
    });
    await act(async () => env.inputs[0](new Uint8Array(32000)));
    expect(env.calls.filter(call => call.url.includes('/frames/'))).toHaveLength(1);
    expect(env.calls.at(-1)?.url).toBe(streamPath + '/abort');
  });

  it('sends only explicitly selected text after review, then clears the question context', async () => {
    const env = panel();
    await choose();
    await act(async () => env.inputs[0](new Uint8Array(32000)));
    await screen.findByText('已确认的第一句');
    await click('停止录音');
    await screen.findByText('尾句');
    fireEvent.click(screen.getAllByRole('button', { name: '加入提问' })[0]);
    const question = screen.getByLabelText('提问内容') as HTMLTextAreaElement;
    const context = screen.getByLabelText('补充材料（可选）') as HTMLTextAreaElement;
    expect(context.value).toBe('已确认的第一句');
    fireEvent.change(question, { target: { value: '解释这句话' } });
    await click('核对发送内容');
    expect(screen.getByRole('dialog').textContent).not.toContain('仅供核对的第二句');
    await click('取消');
    expect(env.calls.some(call => call.url.endsWith('/ask'))).toBe(false);
    await click('核对发送内容');
    await click('确认发送');
    await screen.findByText('这是合成回答。');
    expect(env.calls.at(-1)?.body).toEqual({ ...consent, model: aiConfig.model, question: '解释这句话', context: '已确认的第一句' });
    expect(context.value).toBe('');
    expect(question.value).toBe('');
    expect(button('核对发送内容').disabled).toBe(true);
  });

  it('bounds pending frames even if opening stalls and discards a late stream', async () => {
    const env = service();
    let resolve!: (id: string) => void;
    const open = vi.fn(() => new Promise<string>(ok => { resolve = ok; }));
    const notify = vi.fn();
    const task = createCaptionStream({ api: { ...env.api, open }, offer }, () => true, notify);
    for (let i = 0; i < 20; i++) task.append(new Uint8Array(32000));
    expect(open).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ status: 'interrupted' }));
    resolve(streamId);
    await waitFor(() => expect(env.calls.map(call => call.url)).toEqual([streamPath + '/abort']));
  });

  it('wipes the pending PCM copy immediately on cancel even when the transport does not settle', async () => {
    const env = service();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const frame = vi.fn<typeof env.api.frame>(async () => { await pending; return result; });
    const abort = vi.fn(async () => {});
    const notify = vi.fn();
    const task = createCaptionStream({ api: { ...env.api, frame, abort }, offer }, () => true, notify);
    const source = new Uint8Array(3200).fill(7);
    task.append(source);
    await waitFor(() => expect(frame).toHaveBeenCalledOnce());
    task.append(source);
    const [, , copy, signal] = frame.mock.calls[0];
    expect(copy[0]).toBe(7);
    task.abort();
    expect(signal.aborted).toBe(true);
    expect(copy.every(byte => byte === 0)).toBe(true);
    expect(source[0]).toBe(7);
    release();
    await frame.mock.results[0].value;
    expect(abort).toHaveBeenCalledExactlyOnceWith(streamId);
    expect(frame).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'interrupted' }));
  });

  it('rejects missing session credentials, invalid lengths and replaced sessions without retrying', async () => {
    let csrf: string | null = null;
    const send = vi.fn(async () => { csrf = 'changed'; return Response.json({ answer: '不可显示' }); });
    const api = createAlphaCloudClient(() => csrf, send);
    const signal = new AbortController().signal;
    await expect(api.status(signal)).rejects.toMatchObject({ kind: 'stale' });
    csrf = 'tab';
    await expect(api.ask(offer, 'x'.repeat(513), '', signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(api.ask(offer, '提问', 'x'.repeat(4001), signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(api.frame(streamId, 0, new Uint8Array(3), signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(send).not.toHaveBeenCalled();
    await expect(api.ask({ ...offer, config: aiConfig }, '提问', '', signal)).rejects.toMatchObject({ kind: 'stale' });
    expect(send).toHaveBeenCalledOnce();
  });
});

describe('Alpha administrator settings', () => {
  it('rejects mismatched totals, repeated pages and incomplete receipts without turning missing token counts into zero', async () => {
    const month = '2026-12';
    const row = { day: month + '-01', user_id: crypto.randomUUID(), email: null, kind: 'ai', model: 'model-a',
      requests: 1, reported: 0, missing: 1, pending: 0, input_tokens: null, output_tokens: null, total_tokens: null, asr_seconds: null };
    const signal = new AbortController().signal;
    const page = { month, items: [row], next_cursor: null };
    const valid = createAlphaCloudClient(() => 'tab', async () => Response.json(page));
    await expect(valid.usage(month, signal)).resolves.toEqual([row]);
    for (const bad of [
      { ...page, month: '2026-11' }, { ...page, items: [{ ...row, total_tokens: 0 }] },
      { ...page, items: [{ ...row, reported: 1, missing: 0, input_tokens: 8, output_tokens: 4, total_tokens: 20 }] },
      { ...page, next_cursor: '20261201' + 'a'.repeat(64) },
    ]) {
      const send = vi.fn(async () => Response.json(bad));
      const api = createAlphaCloudClient(() => 'tab', send);
      await expect(api.usage(month, signal)).rejects.toMatchObject({ kind: 'invalid_response' });
      expect(send).toHaveBeenCalledTimes(bad.next_cursor ? 2 : 1);
    }
  });
  const synthetic = 'sk-' + 'X._-'.repeat(5);
  const change: CloudChange = {
    kind: 'ai', model: 'qwen-flash', revision: 2, api_url: aiUrl, price_confirmed: false,
    key: synthetic, password: 'synthetic', mfa_code: '012345',
  };
  const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
  it('checks the session on a rejected configuration proof without signing out or resending', async () => {
    const events = { verify: vi.fn(), ended: vi.fn() };
    const send = vi.fn(async () => Response.json({}, { status: 401 }));
    const api = createAlphaCloudClient(() => 'tab', send, events);
    await expect(api.configure(change, new AbortController().signal)).rejects.toMatchObject({ kind: 'http', status: 401 });
    expect(events.verify).toHaveBeenCalledOnce();
    expect(events.ended).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
  });

  const proof = () => {
    fireEvent.change(input('管理员当前密码'), { target: { value: change.password } });
    fireEvent.change(input('验证器中的 6 位验证码'), { target: { value: change.mfa_code } });
  };
  const paste = (field: HTMLInputElement, text: string) => fireEvent.paste(field, { clipboardData: { getData: () => text } });

  it('previews the actual DeepSeek URL and saves a single masked key with the reviewed endpoint', async () => {
    const env = panel({ role: 'admin', mfa_enabled: true });
    await screen.findByRole('button', { name: '修改 AI 问答' });
    await click('修改 AI 问答');
    const model = 'deepseek-flash', url = 'https://api.deepseek.com', api_url = url + '/chat/completions';
    fireEvent.change(input('API URL'), { target: { value: url } });
    fireEvent.change(input('模型名称'), { target: { value: model } });
    expect(input('API URL').value).toBe(url);
    expect(screen.getByText(api_url).closest('#cloud-protocol')).toBeTruthy();
    const key = input('新的 API Key');
    expect(paste(key, '  ' + synthetic + '\r\n')).toBe(false);
    expect(key.value).toBe(synthetic);
    fireEvent.click(screen.getByRole('checkbox', { name: /我已核实/ }));
    proof();
    await click('验证并保存');
    await screen.findByText(/尚未验证接口可用性/);
    expect(env.calls.map(call => call.url)).toEqual([prefix + '/status', prefix + '/configuration']);
    expect(env.calls[1].body).toEqual({ ...change, model, api_url, price_confirmed: true });
    expect(document.body.innerHTML).not.toContain(synthetic);
    expect(key.value).toBe('');
  });

  it('allows single-line paste before validation and locates errors without discarding the edit', async () => {
    const env = panel({ role: 'admin', mfa_enabled: true });
    await screen.findByRole('button', { name: '修改 AI 问答' });
    await click('修改 AI 问答');
    const key = input('新的 API Key'), url = input('API URL');
    for (const value of ['https://localhost', 'https://api.deepseek.com/anthropic']) {
      fireEvent.change(url, { target: { value } });
      expect(paste(key, synthetic)).toBe(false);
      expect(key.value).toBe(synthetic);
      await click('验证并保存');
      expect(url.getAttribute('aria-invalid')).toBe('true');
      expect(key.value).toBe(synthetic);
    }
    fireEvent.change(url, { target: { value: aiUrl } });
    expect(key.value).toBe('');
    expect(paste(key, 'sk-')).toBe(false);
    expect(key.value).toBe('sk-');
    await click('验证并保存');
    expect(key.getAttribute('aria-invalid')).toBe('true');
    expect(key.value).toBe('sk-');
    fireEvent.input(key, { target: { value: synthetic } });
    expect(key.getAttribute('aria-invalid')).toBe('false');
    expect(paste(key, synthetic + '\n' + synthetic)).toBe(false);
    expect(key.value).toBe(synthetic);
    proof();
    await click('验证并保存');
    expect(screen.getByRole('alert').textContent).toContain('换行');
    expect(env.calls).toHaveLength(1);
  });

  it('replaces only the selected characters on a keyboard paste and leaves inaccessible clipboard data to native paste', async () => {
    const env = panel({ role: 'admin', mfa_enabled: true });
    await screen.findByRole('button', { name: '修改实时转写' });
    await click('修改实时转写');
    const key = input('新的 API Key');
    expect(paste(key, 'sk-aBC')).toBe(false);
    key.setSelectionRange(3, 4);
    expect(paste(key, '._-')).toBe(false);
    expect(key.value).toBe('sk-._-BC');
    expect(paste(key, '')).toBe(true);
    expect(paste(key, 'x'.repeat(513))).toBe(false);
    expect(key.value).toBe('sk-._-BC');
    expect(env.calls).toHaveLength(1);
  });

  it('reads only on click, replaces the masked key without submitting, and handles clipboard denial', async () => {
    const readText = vi.fn().mockResolvedValueOnce(synthetic + '\n').mockRejectedValueOnce(new Error('denied'));
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { readText } } }));
    const env = panel({ role: 'admin', mfa_enabled: true });
    await screen.findByRole('button', { name: '修改 AI 问答' });
    await click('修改 AI 问答');
    const key = input('新的 API Key');
    fireEvent.input(key, { target: { value: 'prior' } });
    expect(readText).not.toHaveBeenCalled();
    await click('粘贴 API Key');
    expect(readText).toHaveBeenCalledOnce();
    expect(key.value).toBe(synthetic);
    expect(key.type).toBe('password');
    expect(document.body.innerHTML).not.toContain(synthetic);
    await click('粘贴 API Key');
    expect(screen.getByRole('alert').textContent).toContain('无法读取剪贴板');
    expect(key.value).toBe(synthetic);
    expect(env.calls).toHaveLength(1);
  });

  it.each(['address', 'model', 'input', 'cancel', 'hide'])('discards a late clipboard read after %s', async reason => {
    let resolve!: (value: string) => void;
    const readText = () => new Promise<string>(done => { resolve = done; });
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { readText } } }));
    const env = panel({ role: 'admin', mfa_enabled: true });
    await screen.findByRole('button', { name: '修改实时转写' });
    await click('修改实时转写');
    const key = input('新的 API Key');
    await click('粘贴 API Key');
    expect((button('验证并保存') as HTMLButtonElement).disabled).toBe(true);
    if (reason === 'address') fireEvent.change(input('API URL'), { target: { value: 'wss://voice.example.org/ws' } });
    if (reason === 'model') fireEvent.change(input('模型名称'), { target: { value: 'updated' } });
    if (reason === 'input') fireEvent.input(key, { target: { value: 'newer' } });
    if (reason === 'cancel') await click('取消');
    if (reason === 'hide') fireEvent(window, new Event('pagehide'));
    await act(async () => { resolve(synthetic); });
    expect(key.value).toBe(reason === 'input' ? 'newer' : '');
    expect(env.calls).toHaveLength(1);
  });

  it('only completes HTTPS host inputs and the documented DeepSeek v1 base', () => {
    for (const base of ['https://api.deepseek.com', 'https://api.deepseek.com/v1', 'https://chat.example.org']) {
      for (const suffix of ['', '/']) expect(resolveCloudUrl('ai', base + suffix)).toBe(base + '/chat/completions');
    }
    for (const url of ['https://chat.example.org/v1', aiUrl, 'https://api.deepseek.com/chat/completions',
      'https://api.deepseek.com/anthropic', 'https://api.deepseek.com//', 'https://user@api.deepseek.com',
      'https://api.deepseek.com:443', 'https://localhost', 'https://127.0.0.1', 'http://api.deepseek.com',
      'https://api.deepseek.com?x=y', 'https://api.deepseek.com/v1#frag']) expect(resolveCloudUrl('ai', url)).toBe(url);
    expect(resolveCloudUrl('asr', 'wss://api.deepseek.com')).toBe('wss://api.deepseek.com');
  });

  it.each([
    { kind: 'asr' as const, buttonName: '修改实时转写', url: 'wss://speech.example.com/speech/v1', model: 'org/speech-2' },
    { kind: 'ai' as const, buttonName: '修改 AI 问答', url: 'https://qa.example.com/v1/chat/completions', model: 'provider/qa:v1' },
  ])('edits the URL, model and fresh key separately for $kind and only submits to this site', async ({ kind, buttonName, url, model }) => {
    const env = panel({ role: 'admin', mfa_enabled: true });
    await screen.findByRole('button', { name: buttonName });
    await click(buttonName);
    const field = input('新的 API Key');
    expect(field.value).toBe('');
    fireEvent.change(field, { target: { value: synthetic } });
    proof();
    fireEvent.change(input('API URL'), { target: { value: url } });
    expect(field.value).toBe('');
    expect(input('管理员当前密码').value).toBe('');
    expect(input('验证器中的 6 位验证码').value).toBe('');
    const box = screen.getByRole('checkbox', { name: /我已核实/ }) as HTMLInputElement;
    fireEvent.click(box);
    fireEvent.change(input('模型名称'), { target: { value: model } });
    expect(box.checked).toBe(false);
    const key = 'sample-Api.Key_/~+987=';
    fireEvent.change(field, { target: { value: key } });
    proof();
    await click('验证并保存');
    expect(env.calls).toHaveLength(1);
    fireEvent.click(box);
    await click('验证并保存');
    await screen.findByText(/尚未验证接口可用性/);
    expect(env.calls.map(call => call.url)).toEqual([prefix + '/status', prefix + '/configuration']);
    expect(env.calls[1].body).toEqual({ ...change, kind, model, key, api_url: url, price_confirmed: true });
    expect(document.body.innerHTML).not.toContain(key);
    expect(screen.getByText(url)).toBeTruthy();
    await click(buttonName);
    expect(input('API URL').value).toBe(url);
    expect(input('模型名称').value).toBe(model);
    expect(input('新的 API Key').value).toBe('');
    fireEvent.change(input('新的 API Key'), { target: { value: key } });
    await click('恢复百炼默认值');
    expect(input('API URL').value).toBe(kind === 'ai' ? aiUrl : asrUrl);
    expect(input('模型名称').value).toBe(kind === 'ai' ? aiConfig.model : config.model);
    expect(input('新的 API Key').value).toBe('');
    expect(screen.queryByRole('checkbox')).toBeNull();
    await click('取消');
    expect(env.calls).toHaveLength(2);
  });

  it('requires the exact secure protocol, public hostname and complete path', () => {
    expect(cloudHost('ai', aiUrl)).toBe(aiConfig.host);
    expect(cloudHost('asr', asrUrl)).toBe(config.host);
    for (const url of [
      'http://example.com/v1', 'wss://example.com/v1', 'https://example.com', 'https://example.com/', 'https://example.com/v1/',
      'https://example.com/../v1', 'https://example.com/v1/./chat', 'https://example.com/v1//chat', 'https://example.com/%2e%2e/chat',
      'https://user@example.com/v1', 'https://example.com:443/v1', 'https://example.com/x?q=1', 'https://example.com/v1#f',
      'https://localhost/v1', 'https://127.0.0.1/v1', 'https://[::1]/v1', 'https://app.local/v1',
      'https://metadata.google.internal/v1', 'https://UPPER.example.com/v1', 'https://example.com/' + 'x'.repeat(500),
    ]) expect(cloudHost('ai', url)).toBeNull();
  });

  it.each([
    { role: 'student' as const, mfa_enabled: true, testId: 'admin-denied' },
    { role: 'admin' as const, mfa_enabled: false, testId: 'admin-mfa-required' },
  ])('checks the role and MFA before showing controls or reading status ($testId)', async account => {
    const env = panel(account);
    await screen.findByTestId(account.testId);
    expect(env.calls).toHaveLength(0);
    expect(screen.queryByRole('link', { name: 'API 设置' })).toBeNull();
  });

  it('requires a new proof for each save and confirmed disable, never testing the provider', async () => {
    const env = panel({ role: 'admin', mfa_enabled: true });
    await screen.findByRole('region', { name: 'AI 问答' });
    await click('修改 AI 问答');
    expect(input('API URL').value).toBe(aiUrl);
    expect(input('模型名称').value).toBe('qwen-plus');
    fireEvent.change(input('模型名称'), { target: { value: change.model } });
    const key = input('新的 API Key');
    expect(key.type).toBe('password');
    expect(key.form).toBeNull();
    expect(key.getAttribute('autocomplete')).toBe('off');
    fireEvent.change(key, { target: { value: synthetic } });
    await click('验证并保存');
    expect(env.calls).toHaveLength(1);
    proof();
    await click('验证并保存');
    await screen.findByText(/尚未验证接口可用性/);
    expect(key.value).toBe('');
    expect(env.calls[1].body).toEqual(change);
    expect(document.body.innerHTML).not.toContain(synthetic);
    await click('禁用 AI 问答');
    await click('确认禁用 AI 问答');
    expect(env.calls).toHaveLength(2);
    proof();
    await click('确认禁用 AI 问答');
    await screen.findByText('AI 问答已禁用。');
    expect(env.calls[2].body).toEqual({ ...change, key: null, revision: 3 });
    expect(env.calls.map(call => call.url)).toEqual([prefix + '/status', prefix + '/configuration', prefix + '/configuration']);
    for (const call of env.calls.slice(1)) {
      expect(call.method).toBe('POST');
      expect(call.headers.get('X-CSRF-Token')).toBe('tab');
      expect(call.headers.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    }
    expect(env.calls[1].headers.get('Idempotency-Key')).not.toBe(env.calls[2].headers.get('Idempotency-Key'));
  });

  it('forgets sensitive input on lock and never resubmits an unconfirmed change', async () => {
    const env = panel({ role: 'admin', mfa_enabled: true });
    await screen.findByRole('region', { name: '实时转写' });
    await click('修改实时转写');
    const key = input('新的 API Key');
    fireEvent.change(key, { target: { value: synthetic } });
    proof();
    env.send.mockResolvedValueOnce(Response.json({ error: synthetic }, { status: 503 }));
    await click('验证并保存');
    await screen.findByText(/未收到保存确认/);
    expect(document.body.innerHTML).not.toContain(synthetic);
    expect(key.value).toBe('');
    await click('重新读取配置');
    await click('修改实时转写');
    const replacement = input('新的 API Key');
    expect(replacement.value).toBe('');
    fireEvent.change(replacement, { target: { value: synthetic } });
    env.lock();
    expect(screen.queryByRole('dialog')).toBeNull();
    // mockResolvedValueOnce bypasses the handler's own request log.
    const writes = env.send.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(prefix + '/configuration');
  });

  it('rejects invalid selections, malformed keys and invalid proof without sending them', async () => {
    const env = service();
    const signal = new AbortController().signal;
    for (const fields of [
      { key: synthetic + ' ' }, { key: synthetic + '\n' }, { key: 'sk-sp-' + synthetic },
      { key: synthetic + '/+=' }, { key: 'sk-' + 'A'.repeat(510) }, { key: 'sk-' + 'A'.repeat(12) },
      { model: 'custom-model' }, { model: '😀', price_confirmed: true }, { model: 'x'.repeat(129), price_confirmed: true },
      { model: synthetic, price_confirmed: true }, { api_url: 'https://example.com/' + synthetic, price_confirmed: true },
      { api_url: 'https://api.example.com/v1/chat/completions' }, { api_url: asrUrl, price_confirmed: true },
      { mfa_code: '12345' }, { password: '' }, { revision: -1 },
    ]) await expect(env.api.configure({ ...change, ...fields }, signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(env.calls).toHaveLength(0);
    for (const size of [16, 512]) {
      const key = 'sk-' + 'A'.repeat(size - 3);
      const saved = await env.api.configure({ ...change, key }, signal);
      expect(saved.ai).toEqual({ ...aiConfig, api_url: aiUrl, revision: 3, model: change.model });
    }
  });
});
