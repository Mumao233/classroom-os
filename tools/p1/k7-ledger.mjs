// Loaded only inside an isolated INT-3 browser page. The runner builds this beside an
// exact source copy in guest scratch. Production code contains no test hooks or test data.
import { QueryClient } from '@tanstack/react-query';
import { ApiClientError, createApiClient } from '../api/client';
import { readTranscript } from './classroom';
import { createRevocationLedger, isAuthoritativeDenial, submitScopeDeletion } from './revocation';

const root = '/api/web/v1';
const must = (condition, stage) => {
  if (!condition) throw Object.assign(new Error(), { stage });
};
const deadline = async (promise, stage) => {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, fail) => {
      timer = setTimeout(() => fail(Object.assign(new Error(), { stage })), 12000);
    })]);
  } finally {
    clearTimeout(timer);
  }
};
const result = (condition, facts) => ({ outcome: condition ? 'passed' : 'failed', facts });
const blocked = facts => ({ outcome: 'blocked', facts });
const refused = err => err instanceof ApiClientError && (
  (err.status === 404 && err.code === 'NOT_FOUND') || (err.status === 410 && err.code === 'GONE'));
const disabled = err => err instanceof ApiClientError && err.kind === 'http' &&
  err.status === 503 && err.code === 'SERVICE_DISABLED';
const stalePlan = err => err instanceof ApiClientError && (
  (err.status === 409 && ['PLAN_EXPIRED', 'REVISION_CONFLICT'].includes(err.code)) ||
  (err.status === 422 && err.code === 'VALIDATION_FAILED'));

async function gone(read) {
  try { await read(); return false; }
  catch (err) { if (!refused(err)) throw err; return true; }
}

async function setup() {
  must(/^https:\/\/127\.0\.0\.1:\d+$/.test(location.origin), 'origin');
  const response = await fetch(root + '/auth/session', { cache: 'no-store' });
  must(response.status === 200, 'session');
  const session = await response.json();
  must(session.user.role === 'student' && !!session.csrf_token, 'student');
  const make = (transport = fetch) => createApiClient(
    { epoch: 1, isCurrent: epoch => epoch === 1 },
    { csrfToken: () => session.csrf_token, transport });
  const api = make();
  const stamp = crypto.randomUUID().slice(0, 8);
  const semester = name => api.createSemester({ name: 'K7 ' + name + ' ' + stamp });
  const course = (term, name) => api.createCourse({ semester_id: term.id, name: 'K7 ' + name + ' ' + stamp });
  const room = parent => api.createClassSession({ course_id: parent.id, title: 'K7 ' + stamp });
  const move = (item, target) => api.updateClassSession(item.id, { base_revision: item.revision, course_id: target.id });
  const close = [];
  function shell({ transport, bound } = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
    const accountKey = crypto.randomUUID();
    const key = (kind, id) => ['account', accountKey, kind, id];
    const api = make(transport);
    const revoked = [], suspended = [];
    const ledger = createRevocationLedger({ client, accountKey, api, hooks: {
      boundClassId: () => bound ?? null,
      onClassRevoked: id => revoked.push(id),
      onCaptureSuspended: id => suspended.push(id),
    }});
    const stop = ledger.install();
    close.push(() => { stop(); client.clear(); });
    const read = (kind, id, queryFn) => client.fetchQuery({ queryKey: key(kind, id), queryFn });
    const detail = id => read('class-session', id, ({ signal }) => api.classSession(id, signal));
    const cached = (kind, id) => client.getQueryData(key(kind, id)) !== undefined;
    const submit = (p, dest) => submitScopeDeletion(api, ledger, {
      kind: p.scope_type, id: p.scope_id, revision: p.revision, token: p.confirmation_token,
      mode: dest ? 'move_children' : 'cascade', destination: dest?.id ?? '',
      moved: p.moved_class_sessions?.map(row => row.id) ?? [],
    });
    return { ledger, revoked, suspended, read, detail, cached, submit };
  }
  async function deleteRoom(id) {
    const path = root + '/class-sessions/' + id;
    const preview = await fetch(path + '/deletion-preview', { cache: 'no-store' });
    must(preview.ok, 'room-preview');
    const p = await preview.json();
    must(p.scope_id === id && p.scope_type === 'class_session', 'room-scope');
    const receipt = await fetch(path + '/delete', {
      method: 'POST', redirect: 'error', headers: {
        'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf_token, 'Idempotency-Key': crypto.randomUUID(),
      }, body: JSON.stringify({ base_revision: p.revision, confirmation_token: p.confirmation_token }),
    });
    must(receipt.status === 202, 'room-delete');
    const r = await receipt.json();
    must(r.scope_id === id && r.scope_type === 'class_session' && !!r.access_revoked_at, 'room-receipt');
  }
  return { api, semester, course, room, move, shell, deleteRoom, dispose: () => close.forEach(fn => fn()) };
}

// The active query sees the course still archived. Unarchive through the production
// command, then let the archived query reach the database. Neither response is altered.
async function archiveRace({ api, semester, course, room, shell }) {
  const term = await semester('archive');
  const c = await course(term, 'hidden');
  const lesson = await room(c);
  const archived = await api.updateCourse(c.id, { archived: true, base_revision: c.revision });
  must(archived.archived, 'archive');
  const preview = await api.semesterDeletionPreview(term.id);
  must(preview.class_session_count === 1, 'semester-scope');
  const switched = Promise.withResolvers();
  let changed = false, missedActive = false, missedArchived = false;
  const s = shell({ transport: async (url, options) => {
    const u = new URL(url, location.origin);
    if (u.pathname !== root + '/courses' || u.searchParams.get('semester_id') !== term.id) return fetch(url, options);
    const filter = u.searchParams.get('archived');
    if (filter === 'true') await deadline(switched.promise, 'active-list');
    const res = await fetch(url, options);
    if (!res.ok) return res;
    const page = await res.clone().json();
    const missed = !page.items.some(row => row.id === c.id);
    if (filter === 'false' && !changed) {
      missedActive = missed;
      const saved = await api.updateCourse(c.id, { archived: false, base_revision: archived.revision });
      changed = saved.archived === false;
      switched.resolve();
    }
    if (filter === 'true' && changed) missedArchived = missed;
    return res;
  }});
  // Deliberately no course cache: the stale classroom page has only its course id.
  await s.detail(lesson.id);
  must(s.cached('class-session', lesson.id), 'prime');
  let rejected = false;
  try { await s.submit(preview); }
  catch (err) { if (!stalePlan(err)) throw err; rejected = true; }
  const facts = { changed, missedActive, missedArchived, rejected,
    serverGone: await gone(() => api.classSession(lesson.id)),
    cacheRetained: s.cached('class-session', lesson.id), revoked: s.ledger.isClassRevoked(lesson.id) };
  must(changed && missedActive && missedArchived, 'archive-interleaving');
  return result(rejected ? !facts.serverGone && !facts.revoked
    : facts.serverGone && facts.revoked && !facts.cacheRetained, facts);
}

// A refusal never proves the bulk move itself works. Re-read the formal API
// without relying on the ledger, which may temporarily hide an uncertain write.
async function blockedMove(api, s, facts, lesson, from, to) {
  const current = await api.classSession(lesson.id);
  facts.parentUnchanged = current.id === lesson.id && current.course_id === from.id;
  const courses = [from, to];
  const latest = await Promise.all(courses.map(c => api.course(c.id)));
  facts.catalogUnchanged = current.revision === lesson.revision &&
    latest.every((c, i) => c.id === courses[i].id && c.revision === courses[i].revision &&
      c.semester_id === courses[i].semester_id);
  facts.revoked = s.ledger.isClassRevoked(lesson.id);
  must(facts.parentUnchanged && facts.catalogUnchanged && !facts.revoked, 'disabled-move');
  return blocked(facts);
}

// Keep the exact bulk operation separate from the supported single-classroom race.
// The latter moves a classroom whose material belongs to the surviving course.
async function postPreview({ api, semester, course, room, move, shell }, bulk) {
  const term = await semester('preview');
  const other = await semester('outside');
  const destination = await course(other, 'destination');
  const preview = await api.semesterDeletionPreview(term.id);
  must(preview.class_session_count === 0, 'empty-preview');
  const source = await course(term, 'new');
  const lesson = bulk ? await room(source) : await move(await room(destination), source);
  const facts = { listed: false, bulk, disabled: false, moved: false, rejected: false };
  const s = shell({ transport: async (url, options) => {
    const u = new URL(url, location.origin);
    if (u.pathname === root + '/class-sessions' && u.searchParams.get('course_id') === source.id) {
      const res = await fetch(url, options);
      if (res.ok) facts.listed ||= (await res.clone().json()).items.some(row => row.id === lesson.id);
      return res;
    }
    if (u.pathname === root + '/semesters/' + term.id + '/delete' && options.method === 'POST') {
      must(facts.listed, 'listed-before-move');
      if (bulk) {
        const p = await api.courseDeletionPreview(source.id);
        try {
          await api.deleteCourse(source.id, { mode: 'move_children', destination_id: destination.id,
            confirmation_token: p.confirmation_token, base_revision: p.revision });
        } catch (err) {
          // Do not dispatch the stale parent deletion when its prerequisite was refused.
          if (disabled(err)) Object.assign(facts, { disabled: true, http: err.status, code: err.code });
          throw err;
        }
      } else {
        await move(lesson, destination);
      }
      facts.moved = (await api.classSession(lesson.id)).course_id === destination.id;
      must(facts.moved, 'move-after-list');
    }
    return fetch(url, options);
  }});
  await s.detail(lesson.id);
  try { await s.submit(preview); }
  catch (err) {
    if (facts.disabled) {
      must(facts.listed, 'listed-before-refusal');
      return blockedMove(api, s, facts, lesson, source, destination);
    }
    if (!stalePlan(err)) throw err;
    facts.rejected = true;
  }
  must(facts.listed && facts.moved, 'post-preview-interleaving');
  facts.serverSurvives = (await api.classSession(lesson.id)).course_id === destination.id;
  facts.revoked = s.ledger.isClassRevoked(lesson.id);
  return result(facts.rejected && facts.serverSurvives && !facts.revoked, facts);
}

// The saved class belongs to A. Receipts for A -> B and B -> C must cause the
// final C precheck to verify the child even if its stale cache still points at A.
async function moveChain({ api, semester, course, room, shell, deleteRoom }) {
  const term = await semester('chain');
  const a = await course(term, 'old'), b = await course(term, 'middle'), c = await course(term, 'last');
  const lesson = await room(a);
  const facts = { moves: 0, disabled: false, checked: false };
  let final = false;
  const s = shell({ transport: async (url, options) => {
    if (final && url === root + '/class-sessions/' + lesson.id) facts.checked = true;
    return fetch(url, options);
  }});
  await s.detail(lesson.id);
  for (const [from, to] of [[a, b], [b, c]]) {
    const plan = await api.courseDeletionPreview(from.id);
    try { await s.submit(plan, to); }
    catch (err) {
      if (!disabled(err)) throw err;
      Object.assign(facts, { disabled: true, http: err.status, code: err.code });
      must(facts.moves === 0, 'partial-chain');
      return blockedMove(api, s, facts, lesson, from, to);
    }
    must((await api.classSession(lesson.id)).course_id === to.id, 'confirmed-move');
    facts.moves++;
  }
  await deleteRoom(lesson.id);
  final = true;
  await s.submit(await api.courseDeletionPreview(c.id));
  facts.revoked = s.ledger.isClassRevoked(lesson.id);
  facts.cacheRetained = s.cached('class-session', lesson.id);
  return result(facts.checked && facts.revoked && !facts.cacheRetained, facts);
}
// Force both child listings to lose the response body after successful server
// reads. The first detail has reached the server but has not reached the client
// when the second precheck cancels it. The second detail remains in flight until
// the first deletion has been judged, so it cannot refresh the old cache for it.
async function cancelledRead({ api, semester, course, room, move, shell }) {
  const term = await semester('cancel');
  const safe = await course(term, 'old');
  const target = await course(term, 'target');
  const other = await course(term, 'other');
  const lesson = await room(safe);
  let checking = false;
  const firstDetail = Promise.withResolvers(), secondDetail = Promise.withResolvers(), finish = Promise.withResolvers();
  const facts = { lostLists: 0, details: 0, aborted: false, stale: false };
  const s = shell({ bound: lesson.id, transport: async (url, options) => {
    const u = new URL(url, location.origin);
    if (u.pathname === root + '/courses/' + target.id + '/delete') {
      await deadline(secondDetail.promise, 'second-detail-before-write');
    }
    const response = await fetch(url, options);
    if (!checking || !response.ok) return response;
    if (u.pathname === root + '/class-sessions' && [target.id, other.id].includes(u.searchParams.get('course_id'))) {
      await response.body.cancel();
      facts.lostLists++;
    }
    if (u.pathname === root + '/class-sessions/' + lesson.id) {
      facts.details++;
      if (facts.details === 1) {
        must((await response.clone().json()).course_id === target.id, 'first-detail-current');
        const signal = options.signal;
        const interrupted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        firstDetail.resolve();
        await deadline(interrupted, 'first-cancel');
        facts.aborted = signal.aborted;
        signal.throwIfAborted();
      } else if (facts.details === 2) {
        must((await response.clone().json()).course_id === target.id, 'second-detail-current');
        secondDetail.resolve();
        await deadline(finish.promise, 'receipt-before-refresh');
      }
    }
    return response;
  }});
  await s.detail(lesson.id);
  must(s.cached('class-session', lesson.id), 'prime-cancel');
  await move(lesson, target);
  const p = await api.courseDeletionPreview(target.id);
  must(p.class_session_count === 1, 'moved-in');
  checking = true;
  const first = s.submit(p);
  first.catch(() => {});
  let second;
  try {
    await deadline(firstDetail.promise, 'detail-started');
    second = s.ledger.prepareScopeDeletion({ kind: 'course', id: other.id, mode: 'cascade' });
    second.catch(() => {});
    await deadline(first, 'first-submission');
    facts.stale = s.cached('class-session', lesson.id);
    facts.stopped = s.suspended.includes(lesson.id) || s.revoked.includes(lesson.id);
    facts.serverGone = await gone(() => api.classSession(lesson.id));
  } finally {
    finish.resolve();
    if (second) await deadline(second, 'second-check');
  }
  must(facts.lostLists === 2 && facts.details >= 2 && facts.aborted && facts.serverGone, 'cancellation-interleaving');
  return result(!facts.stale && facts.stopped, facts);
}

// Playwright requests a genuine HTTP 403 from this loopback fixture's origin
// guard for the single unserved detail. It does not supply a body or status.
async function forbidden({ api, semester, course, room, shell }) {
  const term = await semester('deny');
  const target = await course(term, 'empty');
  const lesson = await room(await course(term, 'unlisted'));
  const facts = { forbidden: false, listedEmpty: false };
  const s = shell({ bound: lesson.id, transport: async (url, options) => {
    const res = await fetch(url, options);
    if (url === root + '/class-sessions/' + lesson.id && res.status === 403) {
      facts.forbidden = (await res.clone().json()).error?.code === 'FORBIDDEN';
    }
    if (new URL(url, location.origin).pathname === root + '/class-sessions' && res.ok) {
      facts.listedEmpty = (await res.clone().json()).items.length === 0;
    }
    return res;
  }});
  must(!s.cached('class-session', lesson.id), 'never-read');
  await s.submit(await api.courseDeletionPreview(target.id));
  must(facts.listedEmpty && facts.forbidden, 'real-forbidden');
  facts.revoked = s.revoked.includes(lesson.id);
  facts.suspended = s.suspended.includes(lesson.id);
  return result(facts.suspended || facts.revoked, facts);
}

// Two independent QueryClients, each with exactly one response shape. Creating
// a class-session cache entry before deletion would invalidate the experiment.
async function transcriptEvidence({ api, shell, deleteRoom }, id) {
  must(!!id, 'transcript-fixture');
  const aggregate = shell(), segments = shell();
  const a = await aggregate.read('transcript', id, ({ signal }) => readTranscript(api, id, signal));
  // Same query shape as useClassSegments. readTranscript reads only adopted/realtime.
  const b = await segments.read('class-segments', id, async ({ signal }) => {
    const versions = await api.transcriptVersions(id, signal);
    const pages = await Promise.all(versions.items.map(v => api.transcriptSegments(v.id, signal)));
    return pages.flatMap(page => page.items);
  });
  must(a.versions.length && [a.segments, b].every(rows => rows.length &&
    rows.every(row => row.class_session_id === id && row.status === 'final')), 'nonempty-formal-transcript');
  must(aggregate.cached('transcript', id) && segments.cached('class-segments', id), 'primed-transcripts');
  await deleteRoom(id);
  const facts = { aggregateSegments: a.segments.length, arraySegments: b.length };
  for (const [name, key, s] of [['aggregate', 'transcript', aggregate], ['array', 'class-segments', segments]]) {
    let denied;
    try { await s.detail(id); } catch (err) { denied = err; }
    must(refused(denied), 'denied-after-removal');
    must(isAuthoritativeDenial(denied), 'shared-denial-class');
    facts[name + 'Status'] = denied.status;
    facts[name + 'Revoked'] = s.ledger.isClassRevoked(id);
    facts[name + 'Retained'] = s.cached(key, id);
  }
  return result(facts.aggregateRevoked && facts.arrayRevoked && !facts.aggregateRetained && !facts.arrayRetained, facts);
}

const cases = {
  archiveRace,
  postPreviewBulk: run => postPreview(run, true),
  postPreviewSingle: run => postPreview(run, false),
  moveChain,
  cancelledRead,
  forbidden,
  transcriptEvidence,
};

export async function verify(name, classroom) {
  let run;
  try {
    run = await setup();
    return await cases[name](run, classroom);
  } catch (error) {
    // Never serialize browser errors, request bodies or the authenticated session.
    const stage = typeof error.stage === 'string' && /^[a-z-]{1,48}$/.test(error.stage) ? error.stage : 'unexpected';
    const facts = { stage };
    if (error instanceof ApiClientError) {
      facts.kind = error.kind;
      if (Number.isInteger(error.status)) facts.http = error.status;
      if (typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)) facts.code = error.code;
    }
    return { outcome: 'error', facts };
  } finally {
    run?.dispose();
  }
}
