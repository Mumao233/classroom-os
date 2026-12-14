// @vitest-environment jsdom
import { createElement } from 'react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createAlphaCloudClient, type CloudOffer, type CloudChange } from '../src/api/alpha-cloud';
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
const config = { configured: true, revision: 2, model: 'fun-asr-realtime' };
const aiConfig = { ...config, model: 'qwen-plus' };
const offer: CloudOffer = { classId, config, confirmed: true };
const consent = { class_session_id: classId, consent: 'alpha-cloud-v1', model: config.model, revision: 2, confirmed: true };
const result = { partial: '暂定', finals: ['已确认的第一句', '仅供核对的第二句'] };

function service() {
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  const flags = { configured: true, frameStatus: 200 };
  const send = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : (init?.body as Uint8Array | undefined)?.slice();
    const headers = new Headers(init?.headers);
    const path = String(url);
    calls.push({ url: path, method: init!.method!, headers, body });
    if (path === prefix + '/status') return Response.json({ asr: { ...config, configured: flags.configured }, ai: aiConfig });
    if (path === prefix + '/configuration') return Response.json({
      asr: config, ai: { configured: body.key !== null, model: body.model, revision: body.revision + 1 },
    });
    if (path === prefix + '/open') return Response.json({ stream_id: streamId });
    if (path.startsWith(streamPath + '/frames/')) return Response.json(result, { status: flags.frameStatus });
    if (path === streamPath + '/finish') return Response.json({ partial: '', finals: ['尾句'] });
    if (path === streamPath + '/abort') return Response.json({ accepted: true });
    if (path === prefix + '/ask') return Response.json({ answer: '这是合成回答。' });
    throw new Error('unexpected request');
  });
  return { calls, send, flags, api: createAlphaCloudClient(() => 'tab', send) };
}

function panel(account?: { role: 'student' | 'admin'; mfa_enabled: boolean }) {
  const backend = service();
  vi.stubGlobal('fetch', backend.send);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:synthetic'; }
    static revokeObjectURL() {}
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const inputs: Parameters<CaptureSource>[0][] = [];
  vi.mocked(createMicrophoneSource).mockImplementation(prompt => async (append, scope) => {
    inputs.push(append);
    prompt(scope, () => {}, () => {});
    return { failed: () => false, async stop() { await append(new Uint8Array([1, 2])); } };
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
  const tree = (locked: boolean) => createElement(MemoryRouter, null, createElement(LocalRecordingHost, {
    room, client, session, locked, children,
  }));
  const rendered = render(tree(false));
  return { ...backend, room, inputs, lock: () => rendered.rerender(tree(true)) };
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
    await click('确认发送给百炼');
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
  const synthetic = 'sk-' + 'X._-'.repeat(5);
  const change: CloudChange = {
    kind: 'ai', model: 'qwen-flash', revision: 2, key: synthetic, password: 'synthetic', mfa_code: '012345',
  };
  const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
  const proof = () => {
    fireEvent.change(input('管理员当前密码'), { target: { value: change.password } });
    fireEvent.change(input('验证器中的 6 位验证码'), { target: { value: change.mfa_code } });
  };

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
    await click('替换AI 问答密钥');
    const key = input('新的 API Key');
    expect(key.type).toBe('password');
    expect(key.form).toBeNull();
    expect(key.getAttribute('autocomplete')).toBe('off');
    fireEvent.change(key, { target: { value: synthetic } });
    fireEvent.change(input('模型'), { target: { value: change.model } });
    await click('验证并保存');
    expect(env.calls).toHaveLength(1);
    proof();
    await click('验证并保存');
    await screen.findByText(/尚未验证接口可用性/);
    expect(key.value).toBe('');
    expect(env.calls[1].body).toEqual(change);
    expect(document.body.innerHTML).not.toContain(synthetic);
    await click('禁用AI 问答');
    await click('确认禁用AI 问答');
    expect(env.calls).toHaveLength(2);
    proof();
    await click('确认禁用AI 问答');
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
    await click('替换实时转写密钥');
    const key = input('新的 API Key');
    fireEvent.change(key, { target: { value: synthetic } });
    proof();
    env.send.mockResolvedValueOnce(Response.json({ error: synthetic }, { status: 503 }));
    await click('验证并保存');
    await screen.findByText(/未收到保存确认/);
    expect(document.body.innerHTML).not.toContain(synthetic);
    expect(key.value).toBe('');
    await click('重新读取配置');
    await click('替换实时转写密钥');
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

  it('refuses unsupported models, malformed keys and invalid proof without sending them', async () => {
    const env = service();
    const signal = new AbortController().signal;
    for (const fields of [
      { key: synthetic + ' ' }, { key: synthetic + '\n' }, { key: 'sk-sp-' + synthetic },
      { key: synthetic + '/+=' }, { key: 'sk-' + 'A'.repeat(510) }, { key: 'sk-' + 'A'.repeat(12) },
      { model: config.model }, { mfa_code: '12345' }, { password: '' }, { revision: -1 },
    ]) await expect(env.api.configure({ ...change, ...fields }, signal)).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(env.calls).toHaveLength(0);
    for (const size of [16, 512]) {
      const key = 'sk-' + 'A'.repeat(size - 3);
      const saved = await env.api.configure({ ...change, key }, signal);
      expect(saved.ai).toEqual({ configured: true, revision: 3, model: change.model });
    }
  });
});
