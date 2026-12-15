// @vitest-environment jsdom
import { Blob as TestBlob } from 'node:buffer';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createViewerClassroomShell } from '../src/app/viewer-classroom';
import { downloadBlob } from '../src/app/download';
import { AppDataProvider, type AppData } from '../src/features/data';
import { NoteTransfer } from '../src/pages/settings/NoteTransfer';
import { DataExport } from '../src/pages/settings/DataExport';
import { noteFile, readTextNote, TransferError } from '../src/pages/settings/note-transfer';
import { bodyProblem, titleProblem } from '../src/domain/personal-note';
import { codePointLength } from '../src/domain/text-limits';
import { NewNote } from '../src/pages/review/ClassReview';
import { ApiClientError } from '../src/api/client';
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

describe('temporary browser download URLs', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it.each(['timer', 'pagehide', 'unmount', 'rejected'])('releases a URL once on %s', cause => {
    vi.useFakeTimers();
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:synthetic'; }
      static revokeObjectURL = revoke;
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('合成.txt');
      expect(this.href).toBe('blob:synthetic');
      if (cause === 'rejected') throw new Error('download declined');
    });
    const request = () => downloadBlob(new Blob(['示例']), '合成.txt', 30_000);
    if (cause === 'rejected') expect(request).toThrow('download declined');
    else {
      const release = request();
      vi.advanceTimersByTime(29_999);
      expect(revoke).not.toHaveBeenCalled();
      if (cause === 'timer') vi.advanceTimersByTime(1);
      if (cause === 'pagehide') window.dispatchEvent(new Event('pagehide'));
      if (cause === 'unmount') release();
      expect(revoke).toHaveBeenCalledOnce();
      release();
    }
    window.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(60_000);
    expect(click).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:synthetic');
  });
});

describe('study export selection and download lifetime', () => {
  const second = { ...room, id: crypto.randomUUID(), title: '另一节课堂' };
  const task = { id: crypto.randomUUID(), kind: 'export', state: 'succeeded', result_id: 'file', created_at: at };
  const mount = () => {
    const accountKey = 'synthetic:export';
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const api = {
      me: async () => ({ id: 'student' }),
      allCourses: async () => ({ items: [course], next_cursor: null }),
      allClassSessions: async () => ({ items: [room, second], next_cursor: null }),
      allTasks: async () => ({ items: [task], next_cursor: null }),
      createExport: vi.fn(), exportFile: vi.fn<AppData['api']['exportFile']>(),
    };
    const app = { api, accountKey, online: true } as unknown as AppData;
    const view = render(createElement(QueryClientProvider, { client },
      createElement(AppDataProvider, { value: app, children: createElement(DataExport) })));
    return { client, accountKey, api, view };
  };

  it('pins the initial classroom across reordering and requires a choice if that classroom disappears', async () => {
    const f = mount();
    await screen.findByRole('option', { name: /另一节课堂/ });
    const select = screen.getByLabelText('课堂') as HTMLSelectElement;
    expect(select.value).toBe(room.id);
    const update = (items: typeof room[]) => act(() => {
      f.client.setQueryData(['account', f.accountKey, 'class-sessions', 'all'], { items, next_cursor: null });
    });
    update([second, room]);
    await waitFor(() => expect(select.options[0].value).toBe(second.id));
    expect(select.value).toBe(room.id);
    update([second]);
    await screen.findByRole('option', { name: /原选择已不可用/ });
    expect(select.value).toBe('');
    expect((screen.getByRole('button', { name: '生成导出文件' }) as HTMLButtonElement).disabled).toBe(true);
    expect(f.api.createExport).not.toHaveBeenCalled();
  });

  it('requires a new choice if the explicitly selected classroom disappears', async () => {
    const f = mount();
    await screen.findByRole('option', { name: /另一节课堂/ });
    const select = screen.getByLabelText('课堂') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: second.id } });
    expect(select.value).toBe(second.id);
    act(() => {
      f.client.setQueryData(['account', f.accountKey, 'class-sessions', 'all'], { items: [room], next_cursor: null });
    });
    await screen.findByRole('option', { name: /原选择已不可用/ });
    expect(select.value).toBe('');
    expect((screen.getByRole('button', { name: '生成导出文件' }) as HTMLButtonElement).disabled).toBe(true);
    expect(f.api.createExport).not.toHaveBeenCalled();
  });

  it('retains the request key when a successful-looking receipt is for another kind of task', async () => {
    const f = mount();
    f.api.createExport.mockResolvedValueOnce({ ...task, kind: 'import' }).mockResolvedValueOnce(task);
    await screen.findByRole('option', { name: /示例课堂/ });
    await click('生成导出文件');
    expect((await screen.findByRole('alert')).textContent).toContain('无法识别');
    expect(screen.queryByText(/已开始生成/)).toBeNull();
    await click('生成导出文件');
    await screen.findByText(/已开始生成/);
    expect(f.api.createExport.mock.calls[0][0]).toMatchObject({ scope: 'class_session', scope_id: room.id });
    expect(f.api.createExport.mock.calls[1]).toEqual(f.api.createExport.mock.calls[0]);
  });

  it.each(['exit', 'removed'] as const)('aborts a pending download on %s and ignores its late result', async reason => {
    const f = mount();
    let finish!: (result: { name: string; blob: Blob }) => void;
    f.api.exportFile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const create = vi.fn(() => 'blob:synthetic');
    vi.stubGlobal('URL', class extends URL { static createObjectURL = create; });
    await click('下载');
    const signal = f.api.exportFile.mock.calls[0][1];
    expect(signal.aborted).toBe(false);
    if (reason === 'exit') f.view.unmount();
    else act(() => {
      f.client.setQueryData(['account', f.accountKey, 'export-tasks'], { items: [], next_cursor: null });
    });
    await waitFor(() => expect(signal.aborted).toBe(true));
    await act(async () => {
      finish({ name: 'test.zip', blob: new Blob(['example']) });
      await f.api.exportFile.mock.results[0].value;
    });
    expect(create).not.toHaveBeenCalled();
  });
});

function setup(view: 'transfer' | 'draft' = 'transfer') {
  const api = {
    allCourses: async () => ({ items: [course] }), allClassSessions: async () => ({ items: [room] }),
    reviewLibrary: async () => ({ items: [] }), classSession: vi.fn(async () => room), course: vi.fn(async () => course),
    createPersonalNote: vi.fn<AppData['api']['createPersonalNote']>(async () => note),
  };
  const classroom = createViewerClassroomShell('example');
  const app = { accountKey: 'student:session', api, online: true, classroom } as unknown as AppData;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const mount = () => render(createElement(MemoryRouter, null,
    createElement(QueryClientProvider, { client }, createElement(AppDataProvider, { value: app,
      children: view === 'draft' ? createElement(NewNote, { classId: room.id }) : createElement(NoteTransfer) }))));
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

describe('personal note drafts shared by classroom and review', () => {
  const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement | HTMLTextAreaElement;
  const edit = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

  it('keeps an uncertain draft after a mismatched receipt and a refused replay, including across navigation', async () => {
    const f = setup('draft');
    f.api.createPersonalNote.mockResolvedValueOnce({ ...note, class_session_id: crypto.randomUUID() })
      .mockRejectedValueOnce(new ApiClientError('http', 409));
    edit('标题', note.title);
    edit('内容', '需要保存的正文');
    await click('保存笔记');
    await screen.findByRole('alert');
    expect(screen.queryByText('笔记已保存。')).toBeNull();
    expect(f.classroom.drafts.pendingEdits()).toBe(1);
    f.ui.unmount();
    f.mount();
    await click('使用原请求重试');
    await waitFor(() => expect(f.api.createPersonalNote).toHaveBeenCalledTimes(2));
    expect(field('内容').value).toBe('需要保存的正文');
    await click('使用原请求重试');
    await screen.findByText('笔记已保存。');
    const [first, second, third] = f.api.createPersonalNote.mock.calls;
    expect(first).toEqual(second);
    expect(second).toEqual(third);
    expect(first[0].draft_id).toBe(first[1]);
    expect(field('内容').value).toBe('');
    expect(f.classroom.drafts.pendingEdits()).toBe(0);
  });

  it('does not clear a later edit when the first classroom save arrives on the review page', async () => {
    const f = setup('draft');
    let finish!: (result: typeof note) => void;
    f.api.createPersonalNote.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    edit('标题', note.title);
    edit('内容', '旧正文');
    const form = screen.getByRole('form', { name: '新建个人笔记' });
    act(() => { fireEvent.submit(form); fireEvent.submit(form); });
    await waitFor(() => expect(f.api.createPersonalNote).toHaveBeenCalledOnce());
    f.ui.unmount();
    f.mount();
    expect((screen.getByRole('button', { name: '正在保存…' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(screen.getByRole('form', { name: '新建个人笔记' }));
    expect(f.api.createPersonalNote).toHaveBeenCalledOnce();
    edit('内容', '修改后的正文');
    await act(async () => { finish(note); await f.api.createPersonalNote.mock.results[0].value; });
    expect(field('内容').value).toBe('修改后的正文');
    expect(f.classroom.drafts.pendingEdits()).toBe(1);
    await click('保存笔记');
    await screen.findByText('笔记已保存。');
    const [first, second] = f.api.createPersonalNote.mock.calls;
    expect(second[1]).not.toEqual(first[1]);
    expect(second[0].body_markdown).toBe('修改后的正文');
  });

  it.each(['lost', 'refused'] as const)('preserves both drafts after a %s save while editing on another page', async outcome => {
    const f = setup('draft');
    let fail!: (reason: unknown) => void;
    f.api.createPersonalNote.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    edit('标题', '原稿');
    edit('内容', text);
    await click('保存笔记');
    await waitFor(() => expect(f.api.createPersonalNote).toHaveBeenCalledOnce());
    f.ui.unmount();
    const other = f.mount();
    edit('标题', '后续草稿');
    edit('内容', '新正文');
    await act(async () => {
      fail(outcome === 'lost' ? new Error('simulated lost receipt') : new ApiClientError('http', 422));
      await f.api.createPersonalNote.mock.results[0].value.catch(() => {});
    });
    const warning = outcome === 'lost' ? /上一份笔记保存结果待核对/ : /上一份笔记被拒绝/;
    await screen.findByText(warning);
    other.unmount();
    f.mount();
    await screen.findByText(warning);
    expect(f.api.createPersonalNote).toHaveBeenCalledOnce();
    expect(field('标题').value).toBe('后续草稿');
    expect(field('内容').value).toBe('新正文');
    await click(outcome === 'lost' ? '用原请求重试上一份笔记' : '重新提交上一份笔记');
    await screen.findByText('上一份笔记已保存。');
    const [first, replay] = f.api.createPersonalNote.mock.calls;
    expect(replay[0].title).toBe(first[0].title);
    expect(replay[0].body_markdown).toBe(first[0].body_markdown);
    expect(replay[0].draft_id).toBe(replay[1]);
    if (outcome === 'lost') expect(replay).toEqual(first);
    else expect(replay[1]).not.toBe(first[1]);
    expect(screen.queryByText(warning)).toBeNull();
    expect(field('标题').value).toBe('后续草稿');
    expect(field('内容').value).toBe('新正文');
    expect(f.classroom.drafts.pendingEdits()).toBe(1);
    await click('保存笔记');
    await screen.findByText('笔记已保存。');
    expect(f.api.createPersonalNote.mock.calls[2][0].body_markdown).toBe('新正文');
    expect(f.classroom.drafts.pendingEdits()).toBe(0);
  });

  it('does not reinstate an outstanding note when a cleared session receives a late refusal', async () => {
    const f = setup('draft');
    let fail!: () => void;
    f.api.createPersonalNote.mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new ApiClientError('http', 422));
    }));
    edit('标题', '原稿');
    edit('内容', '旧正文');
    await click('保存笔记');
    await waitFor(() => expect(f.api.createPersonalNote).toHaveBeenCalledOnce());
    f.ui.unmount();
    f.classroom.drafts.clear();
    await act(async () => {
      fail();
      await f.api.createPersonalNote.mock.results[0].value.catch(() => {});
    });
    f.mount();
    expect(f.classroom.drafts.get(room.id, 'new-note-intent')).toBe('');
    expect(f.classroom.drafts.pendingEdits()).toBe(0);
    expect(field('标题').value).toBe('');
    expect(field('内容').value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(f.api.createPersonalNote).toHaveBeenCalledOnce();
  });

  it('counts by code point and enforces the same limits on keyboard submission', async () => {
    const f = setup('draft');
    const title = '𠮷'.repeat(200);
    expect(bodyProblem('🦉'.repeat(120_000))).toBe('');
    expect(bodyProblem('🦉'.repeat(120_001))).not.toBe('');
    edit('标题', title + '字');
    edit('内容', '合成正文');
    fireEvent.submit(screen.getByRole('form', { name: '新建个人笔记' }));
    expect(field('标题').value).toBe(title + '字');
    expect(f.api.createPersonalNote).not.toHaveBeenCalled();
    edit('标题', title);
    await click('保存笔记');
    await screen.findByText('笔记已保存。');
    expect(f.api.createPersonalNote.mock.calls[0][0].title).toBe(title);
  });
});

describe('PR-08c personal note transfers in the invited beta', () => {
  it('accepts UTF-8 and an initial BOM, preserving whitespace, markup and Unicode scalars', async () => {
    expect(await readTextNote(file('\ufeff' + text, 'note.TXT'))).toBe(text);
    const long = '🦉'.repeat(120_000);
    expect(await readTextNote(file(long, 'x.markdown'))).toBe(long);
    expect(codePointLength(long)).toBe(120_000);
    expect(codePointLength('中𠮷文\r\n')).toBe(5);
  });

  it('keeps a valid Unicode title intact and declines malformed text before confirmation', () => {
    expect(titleProblem('𠮷'.repeat(200))).toBe('');
    for (const title of ['\0', '不完整\udfff', '\ud800', '𠮷'.repeat(201)]) {
      expect(titleProblem(title)).not.toBe('');
    }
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

  it.each(['read', 'error'])('does not restore a cleared import after a late file %s', async result => {
    const f = setup();
    await screen.findByRole('option', { name: /示例课堂/ });
    fireEvent.change(screen.getByLabelText('导入或导出的课堂'), { target: { value: room.id } });
    const source = file(text);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const slow = { ...source, async arrayBuffer() {
      await pending;
      if (result === 'error') throw new Error('read interrupted');
      return source.arrayBuffer();
    } };
    fireEvent.change(screen.getByLabelText('本地文件'), { target: { files: [slow] } });
    expect(screen.getByText('正在读取本地文件…')).toBeTruthy();
    act(() => f.classroom.drafts.clear());
    await act(async () => { finish(); await pending; });
    expect(screen.queryByTestId('note-preview')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(f.classroom.drafts.pendingEdits()).toBe(0);
    expect(f.api.createPersonalNote).not.toHaveBeenCalled();
  });

  it('keeps the full title for correction and counts supplementary Unicode characters once', async () => {
    const f = setup();
    await prepare();
    await click('取消');
    const field = screen.getByLabelText('新笔记标题') as HTMLInputElement;
    const title = '𠮷'.repeat(200);
    fireEvent.change(field, { target: { value: title + '字' } });
    expect(field.value).toBe(title + '字');
    expect((screen.getByRole('button', { name: '核对导入' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: title } });
    await click('核对导入');
    expect(screen.getByRole('dialog').textContent).toContain(title);
    expect(f.api.createPersonalNote).not.toHaveBeenCalled();
  });

  it('retains the original import intent if the revision receipt is incomplete', async () => {
    const f = setup();
    await prepare();
    f.api.createPersonalNote.mockResolvedValueOnce({ ...note, latest_personal_revision_id: 'incomplete' });
    await click('确认导入为新笔记');
    await screen.findByRole('alert');
    expect(screen.getByTestId('note-preview').textContent).toBe(text);
    expect(f.api.createPersonalNote).toHaveBeenCalledOnce();
    await click('核对原请求');
    await click('使用原请求重试');
    await screen.findByText('打开新笔记');
    const [first, retry] = f.api.createPersonalNote.mock.calls;
    expect(first).toEqual(retry);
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
