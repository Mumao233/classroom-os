// @vitest-environment jsdom
import { Blob as TestBlob } from 'node:buffer';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';
import { AppDataProvider, type AppData } from '../src/features/data';
import { NoteTransfer } from '../src/pages/settings/NoteTransfer';
import { noteFile, readTextNote, TransferError } from '../src/pages/settings/note-transfer';
import type { components } from '../src/generated/openapi';

type S = components['schemas'];
const at = '2026-12-14T00:00:00Z';
const course = { id: crypto.randomUUID(), name: '示例课程' };
const room = { id: crypto.randomUUID(), course_id: course.id, title: '示例课堂', created_at: at, deleted_at: null };
const note = { id: crypto.randomUUID(), class_session_id: room.id, kind: 'note', latest_personal_revision_id: crypto.randomUUID(),
  title: '合成笔记', created_at: at, source_status: 'unchanged' } as S['ReviewDocument'];
const text = '中文\r\n<img src="https://example.invalid/test"> \t\n**原文**  ';
const version = { id: crypto.randomUUID(), document_id: note.id, kind: 'personal', revision: 4,
  body_markdown: text, personal_note: '补充', created_at: at } as S['ReviewRevision'];

function file(value: string | number[], name = '合成.md') {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : Uint8Array.from(value);
  return { size: bytes.length, name, async arrayBuffer() { return bytes.buffer; } } as File;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup() {
  const api = {
    allCourses: async () => ({ items: [course] }), allClassSessions: async () => ({ items: [room] }),
    reviewLibrary: async () => ({ items: [] }), classSession: vi.fn(async () => room), course: vi.fn(async () => course),
    createPersonalNote: vi.fn<AppData['api']['createPersonalNote']>(async () => note),
  };
  const classroom = createViewerClassroomShell('example');
  const app = { accountKey: 'student:session', api, online: true, classroom } as unknown as AppData;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const mount = () => render(createElement(MemoryRouter, null,
    createElement(QueryClientProvider, { client }, createElement(AppDataProvider, { value: app, children: createElement(NoteTransfer) }))));
  const ui = mount();
  return { api, classroom, mount, ui };
}

const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
async function prepare() {
  await screen.findByRole('option', { name: /示例课堂/ });
  fireEvent.change(screen.getByLabelText('导入或导出的课堂'), { target: { value: room.id } });
  fireEvent.change(screen.getByLabelText('本地文件'), { target: { files: [file(text)] } });
  fireEvent.change(await screen.findByLabelText('新笔记标题'), { target: { value: note.title } });
  await click('核对导入');
}

describe('PR-08c personal note transfers in the invited beta', () => {
  it('accepts UTF-8 and an initial BOM, preserving whitespace, markup and Unicode scalars', async () => {
    expect(await readTextNote(file('\ufeff' + text, 'note.TXT'))).toBe(text);
    const long = '🦉'.repeat(120_000);
    expect(await readTextNote(file(long, 'x.markdown'))).toBe(long);
  });

  it('rejects binary, malformed, oversized and empty files before any network operation', async () => {
    for (const item of [file('data', 'x.md.exe'), file('  \n'), file([0xc0, 0xaf]), file('A\0B'),
      file('x'.repeat(120_001)), file('🦉'.repeat(120_001))]) {
      await expect(readTextNote(item)).rejects.toThrow(TransferError);
    }
  });

  it('previews text without evaluating HTML, and cancellation preserves the unsubmitted draft', async () => {
    const f = setup();
    await prepare();
    await click('取消');
    const preview = screen.getByTestId('note-preview');
    expect(preview.textContent).toBe(text);
    expect(preview.querySelector('img')).toBeNull();
    expect(f.api.createPersonalNote).not.toHaveBeenCalled();
    expect(f.classroom.drafts.pendingEdits()).toBe(1);
  });

  it('rejects a changed destination before posting any note text', async () => {
    const f = setup();
    await prepare();
    f.api.classSession.mockResolvedValueOnce({ ...room, course_id: crypto.randomUUID() });
    await click('确认导入为新笔记');
    await screen.findByRole('alert');
    expect(f.api.createPersonalNote).not.toHaveBeenCalled();
    expect(screen.getByTestId('note-preview').textContent).toBe(text);
  });

  it('leaving while rechecking a target cancels the write and retains the preview', async () => {
    const f = setup();
    await prepare();
    let answer!: (value: typeof room) => void;
    f.api.classSession.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    await click('确认导入为新笔记');
    f.ui.unmount();
    await act(async () => { answer(room); });
    f.mount();
    await screen.findByTestId('note-preview');
    expect(f.api.createPersonalNote).not.toHaveBeenCalled();
  });

  it('replays a lost response with both original identifiers across navigation and no changed fields', async () => {
    const f = setup();
    await prepare();
    f.api.createPersonalNote.mockRejectedValueOnce(new Error('simulated dropped response'));
    await click('确认导入为新笔记');
    await screen.findByRole('alert');
    f.ui.unmount();
    f.mount();
    await waitFor(() => expect((screen.getByRole('button', { name: '核对原请求' }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText('新笔记标题') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('导入或导出的课堂') as HTMLSelectElement).disabled).toBe(true);
    await click('核对原请求');
    await click('使用原请求重试');
    expect((await screen.findByRole('link', { name: '打开新笔记' })).getAttribute('href')).toBe('/review/items/' + note.id);
    expect(f.api.createPersonalNote).toHaveBeenCalledTimes(2);
    const [first, second] = f.api.createPersonalNote.mock.calls;
    expect(first).toEqual(second);
    expect(first).toEqual([{ title: note.title, class_session_id: room.id, body_markdown: text, draft_id: expect.any(String) }, expect.any(String)]);
    expect(first[0].draft_id).toBe(first[1]);
    expect(f.classroom.drafts.pendingEdits()).toBe(0);
  });

  it('downloads only the selected original version or annotation, with no title or metadata added', async () => {
    vi.stubGlobal('Blob', TestBlob);
    const api = { reviewDocument: async () => note, reviewRevision: async () => version };
    for (const part of ['md', 'txt', 'annotation'] as const) {
      const item = await noteFile(api, room.id, note, version, part, new AbortController().signal);
      expect(await item.blob.text()).toBe(part === 'annotation' ? version.personal_note : text);
      expect(item.name).toMatch(part === 'md' ? /\.md$/ : /\.txt$/);
      expect(item.name).not.toContain(note.title);
    }
  });

  it('fails closed for substituted revisions, wrong classrooms, generated content and session changes', async () => {
    const controller = new AbortController();
    const api = { reviewDocument: async () => note, reviewRevision: vi.fn(async () => version) };
    await expect(noteFile(api, 'another-class', note, version, 'txt', controller.signal)).rejects.toThrow();
    expect(api.reviewRevision).not.toHaveBeenCalled();
    for (const change of [{ document_id: 'other' }, { body_markdown: 'changed' }, { kind: 'ai_candidate' as const }]) {
      api.reviewRevision.mockResolvedValueOnce({ ...version, ...change });
      await expect(noteFile(api, room.id, note, version, 'txt', controller.signal)).rejects.toThrow();
    }
    api.reviewRevision.mockImplementationOnce(async () => { controller.abort(); return version; });
    await expect(noteFile(api, room.id, note, version, 'txt', controller.signal)).rejects.toThrow();
  });
});
