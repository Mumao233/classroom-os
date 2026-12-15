// @vitest-environment jsdom
/** INT-2 owner decision B (2026-12-05): a course or semester deletion names the classrooms moved out of it that close with its material. */
import { createElement } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it } from 'vitest';
import { AppDataProvider, type AppData } from '../src/features/data';
import { DeleteDialog } from '../src/pages/courses/DeleteDialog';
import type { components } from '../src/generated/openapi';

type S = components['schemas'];
type Moved = S['DeletionPreview']['moved_class_sessions'];
afterEach(cleanup);

const COURSE = 'c0000000-0000-4000-8000-000000000001';
const OTHER = 'c0000000-0000-4000-8000-000000000002';

function show(kind: 'course' | 'semester', moved: Moved) {
  const preview: S['DeletionPreview'] = {
    scope_type: kind, scope_id: COURSE, revision: 3, class_session_count: 1, media_bytes: 0,
    confirmation_token: 'synthetic-token', expires_at: '2026-12-05T00:10:00Z', ...(moved ? { moved_class_sessions: moved } : {}),
  };
  const api = { courseDeletionPreview: async () => preview, semesterDeletionPreview: async () => preview };
  const value = { api, accountKey: 'acct', online: true, now: () => Date.now(), capture: {}, localRisk: {}, dataSourceLabel: null } as unknown as AppData;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const dialog = createElement(DeleteDialog, { open: true, onOpenChange: () => {}, target: { kind, id: COURSE, name: '合成范围', revision: 3 }, destinations: [], onDeleted: () => {} });
  render(createElement(QueryClientProvider, { client }, createElement(MemoryRouter, null, createElement(AppDataProvider, { value, children: dialog }))));
}

it.each(['course', 'semester'] as const)('a %s deletion names the moved-out classrooms that close with it', async kind => {
  show(kind, [
    { id: 'a0000000-0000-4000-8000-000000000001', title: '合成移出一', course_id: OTHER },
    { id: 'a0000000-0000-4000-8000-000000000002', title: '合成移出二', course_id: OTHER },
  ]);
  const note = await screen.findByTestId('delete-moved');
  expect(note.textContent).toContain('以下 2 节课堂已移到其他课程');
  expect(note.textContent).toContain('录音和图片不会随本次删除清理');
  expect(within(note).getAllByRole('listitem').map(item => item.textContent)).toEqual(['合成移出一', '合成移出二']);
  // Not counted in the classrooms deleted here.
  expect(screen.getByTestId('delete-impact').textContent).toContain('1 节');
});

it.each([[undefined], [[]]] as [Moved][])('no note when nothing moved out (%j)', async moved => {
  show('course', moved);
  await screen.findByTestId('delete-impact');
  expect(screen.queryByTestId('delete-moved')).toBeNull();
});
