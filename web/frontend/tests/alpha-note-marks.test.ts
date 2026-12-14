// @vitest-environment jsdom
import { createHash, webcrypto } from 'node:crypto';
import { createElement as h, type ReactElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createApiClient } from '../src/api/client';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';
import { AppDataProvider, type AppData } from '../src/features/data';
import type { components } from '../src/generated/openapi';
import { ClassroomMark, NoteTitle, RevisionMark } from '../src/pages/review/NoteMarks';
import { ReviewReader } from '../src/pages/review/ReviewReader';

vi.hoisted(() => vi.stubEnv('MODE', 'alpha'));
beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });
afterAll(() => { vi.unstubAllEnvs(); });

type S = components['schemas'];
const dates = { created_at: '2026-12-14T00:00:00Z', updated_at: '2026-12-14T00:00:00Z' };
const doc: S['ReviewDocument'] = {
  ...dates, id: crypto.randomUUID(), class_session_id: crypto.randomUUID(), kind: 'note', title: '课堂笔记',
  revision: 4, adopted_revision_id: null, latest_personal_revision_id: crypto.randomUUID(),
  candidate_revision_ids: [], understood: false, source_status: 'unchanged',
};
const first: S['ReviewRevision'] = {
  ...dates, id: crypto.randomUUID(), revision: 1, document_id: doc.id, kind: 'personal', parent_revision_id: null,
  source_snapshot_id: null, raw_output_ref: null, structured_content: null, personal_note: '',
  body_markdown: '原稿  🦉\n\n中英 mixed  ',
};
const latest = { ...first, id: doc.latest_personal_revision_id!, revision: 3, body_markdown: '最新个人稿内容' };
const anchor: S['MarkAnchor'] = { kind: 'review_revision', document_id: doc.id, revision_id: first.id,
  content_sha256: createHash('sha256').update(first.body_markdown).digest('hex') };
const mark: S['Mark'] = { ...dates, id: crypto.randomUUID(), revision: 5, class_session_id: doc.class_session_id,
  kind: 'unclear', anchor, note: '重看证明', understood: false };

function fixture(reply: typeof fetch) {
  const classroom = createViewerClassroomShell('test');
  const requests: { url: string; method: string; body: unknown; key: string | null; csrf: string | null }[] = [];
  const api = createApiClient({ epoch: 1, isCurrent: epoch => epoch === 1 }, {
    csrfToken: () => 'tab-csrf',
    transport: async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({ url: String(input), method: init!.method!, body: init?.body && JSON.parse(String(init.body)),
        csrf: headers.get('X-CSRF-Token'), key: headers.get('Idempotency-Key') });
      return reply(input, init);
    },
  });
  const app = { accountKey: 'student:session', api, classroom, online: true } as unknown as AppData;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = (children: ReactElement, online = true) => h(MemoryRouter, null,
    h(QueryClientProvider, { client }, h(AppDataProvider, { value: { ...app, online }, children })));
  return { view, requests, drafts: classroom.drafts };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const revisionForm = (revision = first, select = vi.fn()) => h(RevisionMark, { doc, revision, revisions: [first, latest], select });

describe('invited Alpha note versions and classroom marks', () => {
  it('pins a mark to the selected immutable revision and retries an uncertain write after navigation', async () => {
    let lost = true;
    const f = fixture(async () => {
      if (lost) { lost = false; throw new TypeError('response lost'); }
      return Response.json(mark, { status: 201 });
    });
    const one = render(f.view(revisionForm()));
    click('没懂');
    fill('标记备注（可选）', mark.note);
    expect(f.drafts.pendingEdits(doc.class_session_id)).toBe(1);
    click('保存标记');
    await screen.findByRole('button', { name: '重试原请求' });
    one.unmount();
    const select = vi.fn();
    const two = render(f.view(revisionForm(latest, select)));
    expect(screen.queryByText('重试原请求')).toBeNull();
    click('返回标记所在版本');
    expect(select).toHaveBeenCalledWith(first.id);
    two.rerender(f.view(revisionForm(first), false));
    expect((screen.getByRole('button', { name: '重试原请求' }) as HTMLButtonElement).disabled).toBe(true);
    two.rerender(f.view(revisionForm(first)));
    expect((screen.getByLabelText('标记备注（可选）') as HTMLTextAreaElement).disabled).toBe(true);
    click('重试原请求');
    await screen.findByText('标记已保存');
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0]).toEqual(f.requests[1]);
    expect(f.requests[0]).toMatchObject({ method: 'POST', url: `/api/web/v1/class-sessions/${doc.class_session_id}/marks`,
      csrf: 'tab-csrf', key: expect.any(String), body: { kind: 'unclear', note: mark.note, anchor } });
    expect(f.drafts.pendingEdits()).toBe(0);
    expect(JSON.stringify(localStorage)).not.toContain(mark.note);
  });

  it('keeps important marks unsaved on an inconsistent receipt and never recreates a cleared draft', async () => {
    let finish!: (value: Response) => void;
    const f = fixture(async () => new Promise<Response>(resolve => { finish = resolve; }));
    render(f.view(revisionForm()));
    click('重点'); click('保存标记');
    await waitFor(() => expect(f.requests).toHaveLength(1));
    expect(f.requests[0].body).toEqual({ kind: 'important', note: '', anchor });
    finish(Response.json({ ...mark, kind: 'important', anchor: { ...anchor, revision_id: latest.id } }));
    await screen.findByRole('button', { name: '重试原请求' });
    expect(f.drafts.pendingEdits()).toBe(1);
    click('重试原请求');
    await waitFor(() => expect(f.requests).toHaveLength(2));
    f.drafts.clear();
    finish(Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }));
    await waitFor(() => expect(screen.queryByLabelText('标记备注（可选）')).toBeNull());
    expect(f.drafts.pendingEdits()).toBe(0);
  });

  it('edits only metadata, preserves a title across navigation and requires explicit conflict review', async () => {
    let firstWrite = true;
    const f = fixture(async () => {
      if (firstWrite) { firstWrite = false; return Response.json({ error: { code: 'REVISION_CONFLICT' } }, { status: 409 }); }
      return Response.json({ ...doc, revision: 6, title: '期末复习' });
    });
    const one = render(f.view(h(NoteTitle, { doc })));
    click('修改标题'); fill('笔记标题', '期末复习'); click('保存标题');
    await screen.findByRole('button', { name: '重新读取' });
    one.unmount();
    render(f.view(h(NoteTitle, { doc: { ...doc, revision: 5, title: '其他设备的标题' } })));
    expect((screen.getByLabelText('笔记标题') as HTMLInputElement).value).toBe('期末复习');
    click('保存标题');
    expect(f.requests).toHaveLength(1);
    click('基于最新版本继续编辑'); click('保存标题');
    await screen.findByText('标题已保存');
    expect(f.requests.map(item => item.body)).toEqual([{ base_revision: 4, title: '期末复习' }, { base_revision: 5, title: '期末复习' }]);
    expect(f.requests[1]).toMatchObject({ method: 'PATCH', url: `/api/web/v1/review-documents/${doc.id}` });
    expect(f.requests[1].key).not.toBe(f.requests[0].key);
    expect(f.drafts.pendingEdits()).toBe(0);
  });

  it('retains a cleared note and sends only the edited fields, even when another device changed understanding', async () => {
    const f = fixture(async () => Response.json({ ...mark, revision: 7, note: '', understood: true }));
    const view = render(f.view(h(ClassroomMark, { mark })));
    click('编辑标记'); fill('标记备注', '');
    expect(f.drafts.pendingEdits()).toBe(1);
    view.rerender(f.view(h(ClassroomMark, { mark: { ...mark, revision: 6, understood: true } })));
    click('基于最新版本继续编辑'); click('保存修改');
    await screen.findByText('标记已更新');
    expect(f.requests[0]).toMatchObject({ url: `/api/web/v1/marks/${mark.id}`, method: 'PATCH', csrf: 'tab-csrf' });
    expect(f.requests[0].body).toEqual({ base_revision: 6, note: '' });
    expect(f.drafts.pendingEdits()).toBe(0);
    click('编辑标记');
    fireEvent.click(screen.getByLabelText('已理解此标记'));
    click('保存修改');
    await screen.findByText('标记已更新');
    expect(f.requests[1].body).toEqual({ base_revision: 6, understood: false });
  });

  it.each([true, false])('opens only the marked revision when available=%s', async available => {
    const f = fixture(async input => {
      const url = String(input).split('?')[0];
      if (url.endsWith('/revisions')) return Response.json({ items: available ? [latest, first] : [latest], next_cursor: null });
      if (url.endsWith('/review-documents/' + doc.id)) return Response.json(doc);
      return Response.json({});
    });
    render(f.view(h(Routes, null,
      h(Route, { path: '/', element: h(ClassroomMark, { mark }) }),
      h(Route, { path: '/review/items/:documentId', element: h(ReviewReader) }))));
    fireEvent.click(screen.getByRole('link', { name: '查看标记版本' }));
    if (available) expect((await screen.findByTestId('reader')).textContent).toContain('原稿');
    else {
      await screen.findByText(/标记所在版本暂不可用/);
      expect(screen.queryByTestId('reader')).toBeNull();
      expect(screen.queryByText('保存标记')).toBeNull();
    }
    expect(screen.queryByText(latest.body_markdown)).toBeNull();
    expect(f.requests.every(item => item.method === 'GET')).toBe(true);
  });
});
