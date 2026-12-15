// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';
import { createElement as h } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createApiClient } from '../src/api/client';
import { AppDataProvider, type AppData } from '../src/features/data';
import { SlidesPanel } from '../src/pages/classroom/SlidesPanel';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

type Stage = 'create' | 'upload' | 'verify' | 'attach' | 'change';
type Intercept = (stage: Stage, receipt: object) => Promise<Response> | undefined;

function mount(intercept?: Intercept, filename = 'board.png') {
  vi.stubGlobal('crypto', webcrypto);
  const create = vi.fn(() => 'blob:synthetic');
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  const classId = crypto.randomUUID();
  const id = crypto.randomUUID(), asset = crypto.randomUUID();
  const upload = { id, asset_id: asset, upload_path: '/api/web/v1/media/uploads/' + id + '/content', state: 'staging' };
  const file = new File([new Uint8Array([1, 2, 3])], filename, { type: 'image/png' });
  const read = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer);
  Object.defineProperty(file, 'arrayBuffer', { value: read });
  const writes: { stage: Stage; signal?: AbortSignal | null; body?: Record<string, unknown> }[] = [];
  let slide: Record<string, unknown> | undefined;
  const transport: typeof fetch = async (input, init) => {
    if (init?.method === 'GET') return Response.json({ items: slide ? [slide] : [], next_cursor: null });
    const reply = (stage: Stage, receipt: object) => {
      writes.push({ stage, signal: init?.signal, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      return intercept?.(stage, receipt) ?? Response.json(receipt);
    };
    const url = String(input);
    if (url.endsWith('/media/uploads')) return reply('create', upload);
    if (url === upload.upload_path) return reply('upload', { ...upload, state: 'uploaded' });
    const body: Record<string, unknown> = JSON.parse(String(init?.body));
    if (url.endsWith('/complete')) return reply('verify', { ...body, id: asset, class_session_id: classId, kind: 'slide', mime_type: file.type, state: 'available' });
    if (url.endsWith('/slides')) {
      slide = { ...body, id: crypto.randomUUID(), version_id: crypto.randomUUID(), class_session_id: classId, removed: false, rotation: '0', revision: 1 };
      return reply('attach', slide);
    }
    if (init?.method === 'PATCH' && slide) {
      const delta = body.rotate === 'left' ? -90 : body.rotate === 'right' ? 90 : 0;
      slide = { ...slide, version_id: crypto.randomUUID(), revision: Number(body.base_revision) + 1,
        removed: body.removed ?? false, rotation: String((Number(slide.rotation) + delta + 360) % 360) };
      return reply('change', slide);
    }
    throw new Error('Unexpected request');
  };
  const api = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const panel = (online = true, readOnly = false, revoked = false) => {
    const value = { api, accountKey: 'synthetic', online, revocation: { isClassRevoked: () => revoked } } as unknown as AppData;
    return h(QueryClientProvider, { client }, h(AppDataProvider, { value, children: h(SlidesPanel, { classId, positionMs: 5000, readOnly }) }));
  };
  const view = render(panel());
  const paste = () => fireEvent.paste(screen.getByTestId('slides-panel'), { clipboardData: { files: [file] } });
  return { ...view, writes, file, read, create, revoke, panel, paste };
}

it('shares one upload across paste and file input, rejects offline paste, and releases a removed preview once', async () => {
  const f = mount();
  await screen.findByText('还没有课件图片。');
  f.rerender(f.panel(false));
  f.paste();
  expect(f.read).not.toHaveBeenCalled();
  f.rerender(f.panel());
  fireEvent.change(screen.getByLabelText(/添加课件图片/), { target: { files: [f.file] } });
  f.paste();
  await screen.findByText('board');
  expect(f.read).toHaveBeenCalledOnce();
  expect(f.writes.map(write => write.stage)).toEqual(['create', 'upload', 'verify', 'attach']);
  expect(f.create).toHaveBeenCalledExactlyOnceWith(f.file);
  expect(f.container.querySelector('img')?.getAttribute('src')).toBe('blob:synthetic');
  fireEvent.click(screen.getByRole('button', { name: '向右旋转' }));
  await screen.findByText(/旋转 90°/);
  expect(f.revoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '移除' }));
  await screen.findByText(/已移除 1 张图片/);
  f.unmount();
  expect(f.revoke).toHaveBeenCalledExactlyOnceWith('blob:synthetic');
});

it('preserves complete characters in generated image names and supports both rotation directions', async () => {
  const title = '图'.repeat(159) + '𠮷';
  const filename = title + '画'.repeat(39) + '📚';
  const f = mount(undefined, filename + '末.png');
  f.paste();
  await screen.findByText(title);
  expect(f.writes[0].body?.filename).toBe(filename);
  expect(f.writes[3].body?.title).toBe(title);
  fireEvent.click(screen.getByRole('button', { name: '向左旋转' }));
  await screen.findByText(/旋转 270°/);
  fireEvent.click(screen.getByRole('button', { name: '向右旋转' }));
  await screen.findByText(/旋转 0°/);
  expect(f.revoke).not.toHaveBeenCalled();
});

it.each([{ rotation: '0' }, { version_id: '' }, { title: '另一张' }, { start_ms: 0 }])('never announces a rotation for a mismatched change receipt %j', async mismatch => {
  const f = mount((stage, receipt) => {
    if (stage === 'change') return Promise.resolve(Response.json({ ...receipt, ...mismatch }));
  });
  f.paste();
  await screen.findByText('board');
  fireEvent.click(screen.getByRole('button', { name: '向右旋转' }));
  expect((await screen.findByRole('alert')).textContent).toContain('无法识别');
  expect(screen.queryByText(/已向右旋转/)).toBeNull();
  expect(f.revoke).not.toHaveBeenCalled();
});

it.each(['create', 'upload', 'verify', 'attach'] as const)('does not advance after a mismatched %s receipt', async stop => {
  const f = mount((stage, receipt) => {
    if (stage === stop) return Promise.resolve(Response.json({ ...receipt, state: 'rejected', class_session_id: crypto.randomUUID() }));
  });
  f.paste();
  expect((await screen.findByRole('alert')).textContent).toContain('无法识别');
  expect(f.writes.at(-1)?.stage).toBe(stop);
  expect(f.create).not.toHaveBeenCalled();
});

it.each([
  ['upload', 'offline'], ['verify', 'read-only'], ['attach', 'revoked'], ['attach', 'unmount'],
] as const)('cancels %s on %s and ignores a late reply even from a transport that continues', async (stop, reason) => {
  let finish!: () => void;
  const f = mount((stage, receipt) => {
    if (stage === stop) return new Promise(resolve => { finish = () => resolve(Response.json(receipt)); });
  });
  f.paste();
  await waitFor(() => expect(f.writes.at(-1)?.stage).toBe(stop));
  if (reason === 'unmount') f.unmount();
  else f.rerender(f.panel(reason !== 'offline', reason === 'read-only', reason === 'revoked'));
  expect(f.writes.at(-1)?.signal?.aborted).toBe(true);
  await act(async () => { finish(); });
  expect(f.writes.at(-1)?.stage).toBe(stop);
  expect(f.create).not.toHaveBeenCalled();
  expect(screen.queryByText(/已添加「/)).toBeNull();
});

it('releases a visible preview on close, and keeps a successful write when the local preview cannot be made', async () => {
  const f = mount();
  f.paste();
  await screen.findByText('board');
  f.unmount();
  expect(f.revoke).toHaveBeenCalledExactlyOnceWith('blob:synthetic');
  const next = mount();
  next.create.mockImplementationOnce(() => { throw new Error('Unavailable'); });
  next.paste();
  await screen.findByText(/已添加「board」/);
  await screen.findByText('预览不可用');
  expect(screen.queryByRole('alert')).toBeNull();
});
