import { AuthError, SessionClient } from '../api/auth-client';
import type { components } from '../generated/openapi';

type S = components['schemas'];
export type Session = S['SessionContext'];
export type Group = 'semester' | 'course' | 'lesson';
export type Note = S['ReviewDocument'];
export type Catalog = {
  semesters: S['Semester'][];
  courses: S['Course'][];
  lessons: S['ClassSession'][];
  notes: Note[];
};
export type Selection = { semester?: string; course?: string; lesson?: string; note?: string };
export type Page = {
  catalog: Catalog;
  semester?: S['Semester'];
  course?: S['Course'];
  lesson?: S['ClassSession'];
  note?: Note;
  content?: S['ReviewRevision'];
};
type Row = { id: string; revision: number; updated_at: string };

function requireValue(ok: unknown): asserts ok {
  if (!ok) throw new AuthError('OUTPUT_INVALID');
}

function checkRow<T extends Row>(row: T) {
  requireValue(row && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(row.id)
    && Number.isSafeInteger(row.revision) && row.revision > 0 && Number.isFinite(Date.parse(row.updated_at)));
  return row;
}

function pick<T extends Row>(rows: T[], id?: string) {
  if (!id) return rows[0];
  const selected = rows.find(row => row.id === id);
  requireValue(selected);
  return selected;
}

const current = <T extends Row>(rows: T[], row: T) => [row, ...rows.filter(item => item.id !== row.id)];

export class Notebook {
  readonly auth: SessionClient;
  private passwordRequired = false;
  private lastEditCheck = -Infinity;

  constructor() {
    this.auth = new SessionClient(async (input, init) => {
      const path = String(input);
      // The server also checks the session token on every catalog GET. An old
      // tab must not read through a new account's cookie, even during a race.
      if (init?.method === 'GET' && !path.startsWith('/api/web/v1/auth/')) {
        if (!this.auth.signedIn || !this.auth.csrf || this.passwordRequired) throw new AuthError('STALE_ACCOUNT');
        init = { ...init, headers: { 'X-CSRF-Token': this.auth.csrf } };
      }
      const response = await fetch(input, { ...init, signal: AbortSignal.timeout(30_000) });
      if (path === '/api/web/v1/auth/session' && response.ok) {
        const flag = response.headers.get('X-Password-Change-Required');
        requireValue(flag === '0' || flag === '1');
        this.passwordRequired = flag === '1';
      }
      return response;
    });
  }

  async start(result?: S['LoginResult']) {
    const session = await this.auth.bootstrap();
    if (result && (!session || result.state !== 'authenticated' || result.user.id !== session.user.id
      || result.device_id !== session.device_id || result.csrf_token !== session.csrf_token)) throw new AuthError('STALE_ACCOUNT');
    if (!session) return null;
    if (session.user.role === 'admin' && !session.user.mfa_enabled) throw new AuthError('STALE_ACCOUNT');
    this.lastEditCheck = -Infinity;
    return { session, required: this.passwordRequired };
  }

  async validate(session: Session, required: boolean) {
    const answer = await this.auth.request<Session>('/auth/session');
    this.match(session, required, answer);
  }

  // A rejected password write unpublishes the local session even when the
  // server kept it. Re-establish only that exact authenticated context.
  async resumeAfterRejection(session: Session, required: boolean) {
    this.match(session, required, await this.auth.currentSession());
  }

  private match(session: Session, required: boolean, answer: Session | null) {
    if (!this.auth.holds(session) || !answer || answer.session_id !== session.session_id
      || answer.user?.id !== session.user.id || answer.device_id !== session.device_id
      || answer.user.role !== session.user.role || answer.user.mfa_enabled !== session.user.mfa_enabled
      || answer.csrf_token !== session.csrf_token || this.passwordRequired !== required) {
      throw new AuthError('STALE_ACCOUNT');
    }
  }

  // GET /me is a CSRF-bound business read. Unlike the session check it counts
  // as activity. Only a foreground administrator actually editing can cause it.
  async onInput(session: Session, event: Pick<Event, 'isTrusted'>) {
    if (!event.isTrusted || document.hidden || session.user.role !== 'admin') return false;
    if (!this.auth.holds(session) || this.passwordRequired || this.auth.csrf !== session.csrf_token) {
      throw new AuthError('STALE_ACCOUNT');
    }
    const now = performance.now();
    if (now - this.lastEditCheck < 120_000) return false;
    this.lastEditCheck = now;
    const me = await this.auth.request<S['User']>('/me');
    if (!this.auth.holds(session) || me?.id !== session.user.id || me.role !== 'admin' || !me.mfa_enabled) {
      throw new AuthError('STALE_ACCOUNT');
    }
    return true;
  }

  private async rows<T extends Row>(path: string, query: Record<string, string> = {}) {
    const items: T[] = [];
    const params = new URLSearchParams({ ...query, limit: '100' });
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const page = await this.auth.request<{ items: T[]; next_cursor: string | null }>(path + '?' + params);
      requireValue(page && Array.isArray(page.items));
      for (const item of page.items) items.push(checkRow(item));
      const next = page.next_cursor;
      if (next === null) return items.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
      requireValue(typeof next === 'string' && next.length > 0 && next.length <= 512 && !seen.has(next));
      seen.add(next);
      params.set('cursor', next);
    }
    throw new AuthError('OUTPUT_INVALID');
  }

  async load() {
    const [semesters, courses, lessons, notes] = await Promise.all([
      this.rows<S['Semester']>('/semesters'), this.rows<S['Course']>('/courses', { archived: 'false' }),
      this.rows<S['ClassSession']>('/class-sessions'), this.rows<Note>('/review-documents', { kind: 'note' }),
    ]);
    const catalog = {
      semesters: semesters.filter(item => !item.archived),
      courses: courses.filter(item => !item.archived),
      lessons: lessons.filter(item => !item.deleted_at),
      notes: notes.filter(item => item.kind === 'note' && item.latest_personal_revision_id),
    };
    // Return to the most recently edited personal note without storing the
    // previous user's course, note text or selection on the device.
    for (const note of catalog.notes) {
      const lesson = catalog.lessons.find(item => item.id === note.class_session_id);
      const course = catalog.courses.find(item => item.id === lesson?.course_id);
      if (course && lesson && catalog.semesters.some(item => item.id === course.semester_id)) {
        return this.open(catalog, { semester: course.semester_id, course: course.id, lesson: lesson.id, note: note.id });
      }
    }
    return this.open(catalog, {});
  }

  async open(catalog: Catalog, selected: Selection): Promise<Page> {
    const semester = pick(catalog.semesters, selected.semester);
    const course = pick(catalog.courses.filter(item => item.semester_id === semester?.id), selected.course);
    const lesson = pick(catalog.lessons.filter(item => item.course_id === course?.id), selected.lesson);
    const note = pick(catalog.notes.filter(item => item.class_session_id === lesson?.id), selected.note);
    const page = { catalog, semester, course, lesson };
    if (!note) return page;
    const doc = checkRow(await this.auth.request<Note>('/review-documents/' + note.id));
    requireValue(doc.id === note.id && doc.class_session_id === lesson?.id && doc.kind === 'note' && doc.latest_personal_revision_id);
    const content = checkRow(await this.auth.request<S['ReviewRevision']>('/review-revisions/' + encodeURIComponent(doc.latest_personal_revision_id)));
    requireValue(content.id === doc.latest_personal_revision_id && content.document_id === doc.id
      && content.kind === 'personal' && typeof content.body_markdown === 'string' && typeof content.personal_note === 'string');
    return { ...page, catalog: { ...catalog, notes: current(catalog.notes, doc) }, note: doc, content };
  }

  async create(page: Page, group: Group, name: string, key: string): Promise<Page> {
    const { catalog, semester, course } = page;
    if (group === 'semester') {
      const row = checkRow(await this.auth.request<S['Semester']>('/semesters', { name } satisfies S['SemesterCreate'], { key }));
      return { catalog: { ...catalog, semesters: current(catalog.semesters, row) }, semester: row };
    }
    requireValue(semester);
    if (group === 'course') {
      const row = checkRow(await this.auth.request<S['Course']>('/courses', { name, semester_id: semester.id } satisfies S['CourseCreate'], { key }));
      requireValue(row.semester_id === semester.id);
      return { catalog: { ...catalog, courses: current(catalog.courses, row) }, semester, course: row };
    }
    requireValue(course);
    const body: S['ClassSessionCreate'] = { course_id: course.id, title: name };
    const row = checkRow(await this.auth.request<S['ClassSession']>('/class-sessions', body, { key }));
    requireValue(row.course_id === course.id);
    return { catalog: { ...catalog, lessons: current(catalog.lessons, row) }, semester, course, lesson: row };
  }

  async save(page: Page, title: string, body: string, key: string, draft: string): Promise<Page> {
    const { catalog, semester, course, lesson, note, content } = page;
    requireValue(semester && course && lesson);
    let doc: Note;
    let savedId: string | null;
    if (!note) {
      const payload: S['ReviewDocumentCreate'] = { class_session_id: lesson.id, title, body_markdown: body, draft_id: draft };
      doc = checkRow(await this.auth.request<Note>('/review-documents', payload, { key }));
      savedId = doc.latest_personal_revision_id;
      requireValue(doc.class_session_id === lesson.id && doc.kind === 'note' && savedId);
    } else {
      requireValue(content && note.latest_personal_revision_id === content.id);
      const payload: S['PersonalRevisionWrite'] = { base_revision: note.revision, base_content_revision_id: content.id,
        draft_id: draft, body_markdown: body, personal_note: content.personal_note };
      const saved = checkRow(await this.auth.request<S['ReviewRevision']>('/review-documents/' + note.id + '/personal-revisions', payload, { key }));
      requireValue(saved.document_id === note.id && saved.kind === 'personal' && saved.body_markdown === body);
      savedId = saved.id;
      doc = note;
    }
    // Re-read the actual document revision and exact stored content. If the
    // response is lost, the UI keeps both IDs for an explicit, identical retry.
    let fresh: Page;
    try {
      fresh = await this.open({ ...catalog, notes: current(catalog.notes, doc) },
        { semester: semester.id, course: course.id, lesson: lesson.id, note: doc.id });
    } catch (error) {
      if (error instanceof AuthError && (error.status === 401 || error.status === 403
        || error.code === 'STALE_ACCOUNT' || error.code === 'AUTH_CONTEXT_EXPIRED')) throw error;
      // Even a definitive read rejection (for example, 429) says nothing
      // about the preceding successful write. Preserve the original intent.
      throw new AuthError('RESULT_UNKNOWN');
    }
    if (fresh.content?.id !== savedId || fresh.content.body_markdown !== body) throw new AuthError('REVISION_CONFLICT', 409);
    return fresh;
  }
}
