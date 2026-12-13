// Supplemental PR-12a evidence only. Never reserve, seal or score this run in the 40-case campaign.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { acceptance, accounts, check, login, origin, person, register, step, visit } from '../int4/stack.mjs';
import { allRows } from '../int6/pages.mjs';

const prefix = '/api/web/v1';
const synthetic = process.env;
const server = { timeout: 60_000 };
const stamp = randomBytes(6).toString('hex');
const learner = { email: 'learner-' + stamp + '@int4.example.test', password: randomBytes(24).toString('base64url') };
const name = { semester: '合成学期 ' + stamp, course: '合成课程 ' + stamp, classroom: '合成课堂 ' + stamp, prompt: '合成问题 ' + stamp + '？' };
const subtitle = '合成课堂字幕。', answer = '合成课堂回答。', summary = '用于验证结构化总结与版本流程的合成内容。';
const report = { workPackage: 'PR-12a', counted: false, flowSnapshots: [], denials: [] };
// The composition checks may have just consumed the admin's TOTP counter.
const nextCounter = (Math.floor(Date.now() / 30_000) + 1) * 30_000;
const button = (page, text) => page.getByRole('button', { name: text, exact: true });
const finals = page => page.getByTestId('transcript-timeline').locator('li[data-status="final"]');
const session = page => read(page, '/auth/session');
const shape = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const hex = id => id.replaceAll('-', '');

function write(data, who) {
  const headers = { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Idempotency-Key': randomUUID() };
  if (who) headers['X-CSRF-Token'] = who.csrf_token;
  return { method: 'POST', headers, data };
}

// API probes use the real browser cookie jar and the guest's CA. No redirects or raw URLs in diagnostics.
async function request(page, path, status, options = {}) {
  const target = new URL(prefix + path, origin);
  check(target.origin === origin && target.pathname.startsWith(prefix + '/'), 'unexpected request target');
  const response = await page.context().request.fetch(target.href, { ...options, maxRedirects: 0, timeout: 15_000 })
    .catch(() => { throw new Error('the loopback request failed'); });
  check(response.status() === status, 'expected HTTP ' + status + ', received ' + response.status());
  return response;
}

async function read(page, path, options) {
  return (await request(page, path, 200, options)).json();
}

function list(page, path, options) {
  return allRows(url => read(page, url), path, options);
}

function observe(page, path, status, method = 'POST') {
  return page.waitForResponse(r => r.request().method() === method && r.url() === origin + prefix + path, server)
    .then(response => {
      check(response.status() === status, 'unexpected browser response ' + response.status());
      return response;
    });
}

async function until(page, test, detail) {
  for (const deadline = Date.now() + server.timeout; Date.now() < deadline; await page.waitForTimeout(500)) {
    if (await test()) return;
  }
  check(false, detail);
}

const initial = { capture: 'idle', upload: 'pending', asr: 'idle', ai: 'idle', sync: 'synced' };
const paused = { ...initial, capture: 'paused', upload: 'durable', asr: 'succeeded' };
const finished = { ...paused, capture: 'ended', ai: 'succeeded' };
const names = { capture: '录音', upload: '上传', asr: '转写', ai: 'AI', sync: '同步' };
function matches(flows, expected) {
  return Object.keys(flows).length === 5 && Object.keys(initial).every(key => [expected[key]].flat().includes(flows[key]));
}

async function flows(page, data, stage, expected) {
  step(stage);
  const strip = page.getByTestId('classroom-flows');
  await strip.waitFor();
  await until(page, async () => {
    const items = await strip.locator('span[data-flow][data-state]').evaluateAll(nodes =>
      nodes.map(n => [n.dataset.flow, n.dataset.state, n.textContent.trim()]));
    check(items.length === 5 && items.every(([key, , text]) => text.includes(names[key] + '：')), 'missing flow label');
    const ui = Object.fromEntries(items.map(([key, value]) => [key, value]));
    const current = await read(page, data.path);
    check(current.id === data.id && current.course_id === data.course && current.title === name.classroom, 'wrong classroom');
    // The live runtime and the server can be at different points in the same in-flight upload or ASR window.
    if (!matches(ui, expected) || !matches(current.flows, expected)) return false;
    if (expected === finished) {
      check(current.capture_ended_at && current.effective_capture_ms > 0 && !current.known_gap_count && !current.unknown_gap_count,
        'capture did not end cleanly');
    }
    report.flowSnapshots.push({ stage, ui, server: current.flows });
    return true;
  }, 'the five independent states did not reach the required checkpoint');
}

async function prepare(page) {
  step('new-semester-course-class');
  await visit(page, '/semesters/new');
  await page.getByLabel('学期名称（必填）', { exact: true }).fill(name.semester);
  await button(page, '保存').click();
  await page.waitForURL(/\/courses\?semester=/);
  const semester = new URL(page.url()).searchParams.get('semester');
  check(shape.test(semester), 'missing semester');
  await visit(page, '/courses/new?semester=' + semester);
  await page.getByLabel('课程名称（必填）', { exact: true }).fill(name.course);
  await button(page, '创建课程').click();
  await page.waitForURL(/\/courses\/[0-9a-f-]{36}\/overview/);
  const course = page.url().match(/courses\/([0-9a-f-]{36})/)[1];
  await page.getByRole('heading', { level: 1, name: name.course }).waitFor();
  await visit(page, '/classrooms?course=' + course, '课堂');
  await page.getByLabel('课堂标题', { exact: true }).fill(name.classroom);
  await page.getByLabel('语言', { exact: true }).selectOption('zh');
  await button(page, '创建并进入准备').click();
  await page.waitForURL(/\/classrooms\/[0-9a-f-]{36}\/live/);
  const id = page.url().match(/classrooms\/([0-9a-f-]{36})/)[1];
  await page.getByTestId('capture-consents').waitFor();
  return { semester, course, id, path: '/class-sessions/' + id, view: '/classrooms/' + id, tasks: '/tasks?class_session_id=' + id };
}

async function confirmPlan(page) {
  const dialog = page.getByTestId('plan-dialog');
  await dialog.getByLabel(/确认把上述内容发送给/).check();
  const partial = dialog.getByLabel(/我知道材料不完整/);
  if (await partial.count()) await partial.check();
  await button(dialog, '确认发送').click();
  await dialog.waitFor({ state: 'detached' });
}

async function capture(page, data) {
  await flows(page, data, 'ready', initial);
  step('consent-and-synthetic-capture');
  check(await button(page, '开始采集').isDisabled(), 'capture lacks consent gate');
  await page.getByLabel(/我已了解以上用途/).check();
  await button(page, '开始采集').click();
  await page.getByTestId('transcript-timeline').locator('li[data-status="partial"]').first().waitFor(server);
  await flows(page, data, 'recording', { ...initial, capture: 'recording', upload: ['uploading', 'durable'],
    asr: ['streaming', 'catching_up', 'draining', 'succeeded'] });
  await page.waitForTimeout(5000);
  await button(page, '暂停').click();
  await finals(page).filter({ hasText: subtitle }).first().waitFor(server);
  await flows(page, data, 'paused', paused);
  const before = await finals(page).count();
  step('resume-mark-and-ask');
  await button(page, '继续').click();
  await page.getByTestId('capture-phase').filter({ hasText: '采集中' }).waitFor(server);
  await button(page, '重点').click();
  await page.getByText(/^已标记重点/).waitFor();
  // Repeated synthetic sentences may require an explicit partial-scope confirmation.
  page.expected = (url, status) => status === 409 && url.pathname === prefix + data.path + '/generation-plans';
  await page.getByLabel(/^向 AI 提问/).fill(name.prompt);
  await button(page, '准备发送').click();
  await confirmPlan(page);
  page.expected = undefined;
  await page.getByRole('list', { name: '本节课的问题' }).getByText(answer).waitFor(server);
  step('stop-and-wait-for-durable-results');
  await button(page, '结束课堂').click();
  await page.waitForURL(/\/processing$/);
  await page.getByTestId('leave-safe').waitFor(server);
  await until(page, async () => {
    const asr = (await list(page, data.tasks)).filter(t => t.kind === 'asr_live');
    return asr.length > 0 && asr.every(t => t.state === 'succeeded') && (await read(page, data.path)).flows.asr === 'succeeded';
  }, 'no completed ASR tasks');
  const recorded = await record(page, data);
  check(recorded.length > before, 'no formal subtitle after resuming');
  return recorded;
}

async function record(page, data) {
  await visit(page, data.view + '/record', name.classroom);
  await finals(page).filter({ hasText: subtitle }).first().waitFor();
  for (const text of ['重点', name.prompt, answer]) {
    await page.locator('#main-content').getByText(text, { exact: true }).first().waitFor();
  }
  return finals(page).allInnerTexts();
}

async function adopt(page, data) {
  step('summary-and-adoption');
  await visit(page, data.view + '/processing', name.classroom);
  await button(page, '生成课堂总结…').click(server);
  await confirmPlan(page);
  await page.getByTestId('candidate-ready').waitFor(server);
  await page.getByRole('link', { name: '查看候选', exact: true }).click();
  await page.getByTestId('class-review-list').getByRole('link', { name: '打开', exact: true }).first().click();
  await page.getByTestId('candidate-warning').waitFor();
  await page.getByTestId('reader').getByText(summary).first().waitFor();
  await button(page.getByTestId('version-list'), '采用此版本').first().click();
  await page.getByTestId('document-state').filter({ hasText: '已有采用版本' }).waitFor();
  return new URL(page.url()).pathname;
}

async function records(page, data, stage) {
  await visit(page, data.view + '/processing', name.classroom);
  await page.getByTestId('candidate-ready').waitFor(server);
  await page.getByTestId('processing-headline').filter({ hasText: '五项处理均已完成。' }).waitFor(server);
  await page.getByTestId('leave-safe').waitFor(server);
  await flows(page, data, stage, finished);
  const semester = await read(page, '/semesters/' + data.semester);
  const course = await read(page, '/courses/' + data.course);
  check(semester.id === data.semester && semester.name === name.semester && course.id === data.course &&
    course.name === name.course && course.semester_id === semester.id, 'course or semester changed');

  const marks = await list(page, data.path + '/marks');
  check(marks.length === 1 && marks[0].class_session_id === data.id && marks[0].kind === 'important' &&
    shape.test(marks[0].id), 'mark missing');
  const manifests = await list(page, data.path + '/audio-manifests', { key: 'capture_epoch_id' });
  check(manifests.length && manifests.at(-1).sealed && manifests.every(m => m.class_session_id === data.id &&
    m.durable_ranges.length && !m.missing_ranges.length && !m.unknown_provider_ranges.length), 'incomplete audio manifest');
  // Force a traversal even on a fast guest. A completed class has at least ASR, QA and summary.
  const tasks = await list(page, data.tasks, { limit: 2 });
  const asr = tasks.filter(t => t.kind === 'asr_live');
  check(asr.length && tasks.every(t => t.class_session_id === data.id && t.state === 'succeeded'), 'missing or unfinished class work');
  const children = new Set(tasks.flatMap(t => (t.batch_tasks ?? []).filter(b => b.task_id !== t.id).map(b => b.task_id)));
  function root(kind) {
    const rows = tasks.filter(t => t.kind === kind && !children.has(t.id));
    check(rows.length === 1 && shape.test(rows[0].result_id), 'expected one successful root task of kind ' + kind);
    return rows[0];
  }
  const qa = root('ai_question'), generated = root('review_summary');
  const question = await read(page, '/questions/' + qa.result_id);
  check(question.id === qa.result_id && question.task_id === qa.id && question.class_session_id === data.id &&
    question.question === name.prompt && question.answer_markdown === answer && question.state === 'succeeded', 'unrelated answer');
  const doc = await read(page, '/review-documents/' + generated.result_id);
  check(doc.id === generated.result_id && doc.class_session_id === data.id && doc.kind === 'summary' &&
    shape.test(doc.adopted_revision_id), 'adopted summary not found');
  const revision = await read(page, '/review-revisions/' + doc.adopted_revision_id);
  check(revision.id === doc.adopted_revision_id && revision.kind === 'ai_candidate' && revision.document_id === doc.id &&
    revision.generation_task_id === generated.id && revision.body_markdown.includes(summary), 'wrong revision adopted');
  return { mark: marks[0].id, manifests, asr: asr.map(task => task.id).sort(), question: question.id,
    qa: qa.id, generated: generated.id, doc: doc.id, revision: revision.id, body: revision.body_markdown };
}

function downloadPath(issued, asset) {
  const path = prefix + '/media/' + asset + '/content?ticket=';
  check(issued.requires_session && issued.download_path.startsWith(path) &&
    /^[A-Za-z0-9_-]{43}$/.test(issued.download_path.slice(path.length)) &&
    Date.parse(issued.expires_at) > Date.now(), 'invalid or expired media access');
  return issued.download_path.slice(prefix.length);
}

const range = { headers: { Range: 'bytes=0-0' } };

async function denied(label, page, path, status, secrets, options) {
  const response = await request(page, path, status, options);
  const detail = await response.json();
  check(detail.error?.code && !secrets.some(secret => JSON.stringify(detail).includes(secret)), 'private error response');
  report.denials.push({ label, status: response.status() });
}

async function exported(page, second, who, data, known, secrets) {
  step('csrf-and-account-export');
  await visit(page, '/settings/data');
  const panel = page.getByTestId('data-export');
  await panel.getByLabel('范围', { exact: true }).selectOption('account');
  await panel.getByLabel('格式', { exact: true }).selectOption('json');
  const body = { scope: 'account', scope_id: who.user.id, format: 'json', include_audio: false, allow_missing: false,
    confirmed_audio_privacy: false };
  await denied('missing-csrf', page, '/exports', 403, secrets, write(body));
  const [created] = await Promise.all([observe(page, '/exports', 202), button(panel, '生成导出文件').click()]);
  check(equal(created.request().postDataJSON(), body), 'wrong export request');
  const job = await created.json();
  const download = button(panel, '下载');
  await download.waitFor(server);
  const task = await read(page, '/tasks/' + job.id);
  check(task.id === job.id && task.kind === 'export' && task.state === 'succeeded' && shape.test(task.result_id) &&
    task.provider_outcome === 'not_submitted' && task.may_have_charged === false, 'unexpected export task');
  const access = '/media/' + task.result_id + '/access';
  step('download-and-compare');
  const [file, issued] = await Promise.all([page.waitForEvent('download', server), observe(page, access, 200), download.click()]);
  const bytes = await readFile(await file.path());
  const digest = createHash('sha256').update(bytes).digest('hex');
  check(digest === await issued.headerValue('X-Archive-SHA256') &&
    bytes.length === Number(await issued.headerValue('X-Archive-Length')), 'archive differs from server metadata');
  const exported = JSON.parse(bytes.toString('utf8'));
  check(exported.schema_version === 1 && exported.classrooms.length === 1, 'wrong export scope');
  const result = exported.classrooms[0];
  check(result.id === hex(data.id) && result.title === name.classroom && result.web_transcript.some(t => t.text === subtitle) &&
    result.web_notes.some(n => n.id === hex(known.doc) && n.body === known.body) &&
    !result.web_media.length && !Object.hasOwn(result, 'audio') && !Object.hasOwn(result, 'questions') &&
    !JSON.stringify(result).includes(name.prompt) && !JSON.stringify(result).includes(answer), 'export contents disagree');
  report.export = { length: bytes.length, hashMatches: true, classes: exported.classrooms.length,
    officialSegments: result.web_transcript.length, summaryMatches: true };
  const firstTicket = await issued.json();
  const path = downloadPath(firstTicket, task.result_id);
  await denied('other-session-ticket', second, path, 403, [...secrets, path.split('ticket=')[1]], range);
  await request(page, path, 206, range);
  return { task: task.id, asset: task.result_id, access, body, firstByte: bytes[0] };
}

async function isolation(role, data, known, file, secrets) {
  step(role + '-isolation');
  const other = await person(role);
  if (role === 'admin' && Date.now() < nextCounter) await other.waitForTimeout(nextCounter - Date.now() + 100);
  await login(other, accounts[role]);
  const who = await session(other);
  check(who.user.role === role && who.user.id === accounts[role].id, 'wrong comparison account');
  if (role === 'admin') await read(other, '/admin/health');
  const paths = {
    semester: '/semesters/' + data.semester, course: '/courses/' + data.course, classroom: data.path,
    question: '/questions/' + known.question, document: '/review-documents/' + known.doc,
    revision: '/review-revisions/' + known.revision, task: '/tasks/' + file.task,
  };
  for (const [key, path] of Object.entries(paths)) {
    await denied(role + '-' + key, other, path, 404, secrets);
  }
  await denied(role + '-ticket', other, file.access, 404, secrets, write({}, who));
  await denied(role + '-export', other, '/exports', 404, secrets, write(file.body, who));
  return other;
}

async function confirmErasure(page, submit, owner, secrets) {
  // Clearing the local session can render the heading before settle() checks the cookie.
  // Only the first session GET issued by this page after the deletion receipt may return 401.
  let accepted = false, probe;
  const mark = response => {
    if (response.url() === origin + prefix + '/me/delete' && response.request().method() === 'POST' &&
        response.status() === 202) accepted = true;
  };
  const bind = request => {
    if (accepted && !probe && request.method() === 'GET' && request.url() === origin + prefix + '/auth/session' &&
        request.frame() === page.mainFrame()) probe = request;
  };
  page.on('response', mark);
  page.on('request', bind);
  page.expected = (_url, status, request) => status === 401 && !!probe && request === probe;
  try {
    const [proof, deletion, checkSession] = await Promise.all([
      observe(page, '/auth/reauth', 200), observe(page, '/me/delete', 202),
      page.waitForResponse(response => response.request() === probe, server), submit.click(),
    ]);
    const operation = proof.request().postDataJSON().operation;
    const receipt = await deletion.json();
    check(operation.purpose === 'deleteAccount' && operation.target.kind === 'account' && operation.target.id === owner &&
      receipt.scope_type === 'account' && receipt.scope_id === owner, 'wrong account deletion binding');
    const detail = await checkSession.json();
    check(checkSession.status() === 401 && detail.error?.code === 'UNAUTHENTICATED' &&
      !secrets.some(secret => JSON.stringify(detail).includes(secret)), 'wrong browser session after deletion');
    await page.getByRole('heading', { name: '登录课间', exact: true }).waitFor();
    await page.getByLabel('邮箱', { exact: true }).waitFor();
    await button(page, '继续').waitFor();
    return { reauth: proof.status(), accepted: deletion.status(), browserSession: checkSession.status() };
  } finally {
    page.expected = undefined;
    page.off('request', bind);
    page.off('response', mark);
  }
}

async function erase(page, second, firstSession, secondSession, data, file, secrets) {
  step('preview-and-confirm');
  await second.goto('about:blank');
  await page.goto(origin + '/account/security');
  const current = await session(page);
  check(current.user.id === firstSession.user.id && current.session_id === firstSession.session_id &&
    current.user.email === learner.email && current.user.role === 'student', 'refusing to delete a different account');
  const [response] = await Promise.all([
    observe(page, '/me/deletion-preview', 200, 'GET'), button(page, '查看注销影响').click(),
  ]);
  const preview = await response.json();
  check(preview.scope_type === 'account' && preview.scope_id === current.user.id &&
    preview.class_session_count === 1 && preview.media_bytes > 0, 'unexpected deletion scope');
  await page.getByText(/将停用 1 节课堂，删除/).waitFor();
  const submit = button(page, '注销账户');
  check(await submit.isDisabled(), 'account deletion without acknowledgement');
  await page.getByLabel('我了解注销后无法恢复').check();
  check(await submit.isDisabled(), 'account deletion without password');
  await page.getByRole('heading', { name: '验证敏感操作' }).locator('..').getByLabel('当前密码', { exact: true }).fill(learner.password);

  step('old-session-positive-controls');
  // Freeze both cookie jars in memory. Reinstall the originals for each post-deletion probe.
  const original = await page.context().cookies(origin);
  const other = await second.context().cookies(origin);
  const held = await person('held');
  await held.context().addCookies(original);
  check((await session(held)).session_id === current.session_id &&
    (await session(second)).session_id === secondSession.session_id, 'missing old session control');
  await read(second, data.path);
  await read(second, '/tasks/' + file.task);
  const issued = await read(second, file.access, write({}, secondSession));
  const path = downloadPath(issued, file.asset);
  const bytes = await (await request(second, path, 206, range)).body();
  check(bytes.length === 1 && bytes[0] === file.firstByte, 'second session did not read the same archive');

  step('account-erasure');
  const confirmation = await confirmErasure(page, submit, current.user.id, secrets);
  step('revocation-of-both-sessions-and-live-ticket');
  await denied('deleted-first-session', held, '/auth/session', 401, secrets);
  for (const [kind, url] of Object.entries({ ticket: path, session: '/auth/session', classroom: data.path, task: '/tasks/' + file.task })) {
    await second.context().addCookies(other);
    await denied('deleted-second-' + kind, second, url, 401, [...secrets, path.split('ticket=')[1]], kind === 'ticket' ? range : {});
    if (kind === 'ticket') check(Date.parse(issued.expires_at) > Date.now(), 'ticket expired before the revocation check');
  }
  report.deletion = { classes: preview.class_session_count, mediaBytes: preview.media_bytes,
    ...confirmation, oldSessions: 2, priorRange: 206, liveTicketDenied: true };
}

await acceptance(report, async () => {
  step('check-test-instance');
  check(synthetic.INT3_VMWARE_GUEST === '1' && synthetic.VITE_CAPTURE_SOURCE === 'synthetic' &&
    synthetic.VITE_ACCOUNT_DELETION === 'enabled' && !synthetic.VITE_OFFLINE &&
    /^https:\/\/127\.0\.0\.1:\d+$/.test(origin) && basename(synthetic.INT3_RUNTIME_CONFIG) === 'pr12a-identity.json' &&
    accounts.student.email === 'student@int3.example.test' && accounts.admin.email === 'admin@int3.example.test',
  'the private synthetic guest is required');
  const config = JSON.parse(await readFile(synthetic.INT3_RUNTIME_CONFIG, 'utf8'));
  check(config.origin === origin && config.environment === 'synthetic' && config.features.account_deletion === true &&
    !config.features.trust_device && !config.features.cache_recovery, 'unexpected guest flags');
  const page = await person('first');
  try {
    step('register');
    await register(page, learner);
    step('student-login');
    await login(page, learner);
    const who = await session(page);
    check(who.user.role === 'student' && who.user.email === learner.email && shape.test(who.user.id) &&
      ![accounts.admin.id, accounts.student.id].includes(who.user.id), 'expected the newly verified learner');
    await denied('learner-admin', page, '/admin/health', 403, [who.csrf_token, learner.password]);
    const data = await prepare(page);
    const firstRecord = await capture(page, data);
    const reviewPath = await adopt(page, data);
    const known = await records(page, data, 'first-finished');
    await page.getByTestId('classroom-flows').screenshot({ path: join(synthetic.INT3_EVIDENCE_DIR, 'acceptance-flows.png') });

    step('second-browser');
    const second = await person('second');
    await login(second, learner);
    const also = await session(second);
    check(also.user.id === who.user.id && also.session_id !== who.session_id && also.device_id !== who.device_id &&
      shape.test(also.device_id) && shape.test(also.session_id), 'not a second session and device of this learner');
    check(equal(await record(second, data), firstRecord), 'formal subtitles differ across devices');
    check(equal(await records(second, data, 'second-finished'), known), 'persisted results differ across devices');
    await visit(second, reviewPath);
    await second.getByTestId('document-state').filter({ hasText: '已有采用版本' }).waitFor();
    await second.getByTestId('reader').getByText(summary).first().waitFor();
    report.crossDevice = { sameLearner: true, distinctSession: true, distinctDevice: true, officialSubtitles: firstRecord.length,
      completedAsr: known.asr.length, durableManifests: known.manifests.length, markMatches: true,
      questionMatches: true, adoptedRevisionMatches: true };
    const secrets = [learner.email, learner.password, who.user.id, who.csrf_token, also.csrf_token,
      ...Object.values(name), data.semester, data.course, data.id, subtitle, answer, summary,
      known.mark, known.question, known.qa, known.generated, known.doc, known.revision, ...known.asr];
    const file = await exported(page, second, who, data, known, secrets);
    secrets.push(file.asset, file.task);
    const other = await isolation('student', data, known, file, secrets);
    const admin = await isolation('admin', data, known, file, secrets);
    await erase(page, second, who, also, data, file, secrets);
    step('other-accounts-intact');
    check((await session(other)).user.id === accounts.student.id && (await session(admin)).user.id === accounts.admin.id,
      'another account was affected by deletion');
    check(report.denials.length === 26 && new Set(report.denials.map(item => item.label)).size === 26,
      'missing or duplicate denial checks');
  } catch (error) {
    // Never archive credentials, an invitation or a verification fragment from a failed form.
    await page.close().catch(() => {});
    if (error.name === 'Error' && /^[a-zA-Z0-9 ,.-]{1,100}$/.test(error.message)) throw error;
    throw new Error('see the failed step and sanitized browser observations');
  }
});
