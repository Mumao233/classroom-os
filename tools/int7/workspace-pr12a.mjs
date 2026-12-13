// PR-12a. Explicit synthetic guest entry. One fresh student and context for each end-to-end journey.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openWorkspace } from './workspace-session.mjs';

const prefix = '/api/web/v1';
const security = '/account/security';
const button = (page, name) => page.getByRole('button', { name, exact: true });
const byId = (page, name) => page.getByTestId(name);
const documentPath = run => '/review-documents/' + run.doc.id;
const note = run => run.api(documentPath(run));
const read = async (run, id = run.doc.id) => {
  await run.spa('/review/items/' + id);
  await run.expect(byId(run.page, 'reader')).toBeVisible();
  await run.expect(byId(run.page, 'edit-personal')).toBeEnabled();
};
const edit = async (run, body) => {
  await byId(run.page, 'edit-personal').click();
  await run.page.locator('#personal-body').fill(body);
};
const response = (page, path, method = 'POST') => page.waitForResponse(r =>
  new URL(r.url()).pathname === prefix + path && r.request().method() === method);
async function save(run, status = 201) {
  const [answer] = await Promise.all([
    response(run.page, documentPath(run) + '/personal-revisions'),
    button(run.page, '保存为个人稿').click(),
  ]);
  assert.equal(answer.status(), status);
  if (status !== 201) return;
  await run.expect(byId(run.page, 'review-notice')).toContainText('个人稿已保存为新版本');
  await run.expect(byId(run.page, 'edit-personal')).toBeVisible();
  return answer.json();
}

async function peer(run, act) {
  const other = await run.browser.newContext({ baseURL: run.origin, locale: 'zh-CN' });
  try {
    other.setDefaultTimeout(15_000);
    const page = await other.newPage();
    await page.goto(security);
    await page.getByLabel('邮箱', { exact: true }).fill(run.email);
    await page.getByLabel('密码', { exact: true }).fill(run.password);
    await button(page, '继续').click();
    await run.expect(button(page, '查看设备')).toBeVisible();
    const me = await other.request.get(prefix + '/auth/session');
    assert.equal(me.status(), 200);
    const session = await me.json();
    assert.equal(session.user.id, run.session.user.id);
    assert.notEqual(session.session_id, run.session.session_id);
    assert.ok(session.device_id && run.session.device_id);
    assert.notEqual(session.device_id, run.session.device_id);
    return await act(other, page, session);
  } finally {
    await other.close();
  }
}

function passwordField(page) {
  return page.getByRole('heading', { name: '验证敏感操作' }).locator('..').getByLabel('当前密码', { exact: true });
}

async function revokePeer(run) {
  await peer(run, async (other, page, session) => {
    const list = button(run.page, '查看登录会话');
    await list.click();
    const remote = run.page.getByRole('listitem').filter({ hasText: '其他会话' });
    await run.expect(remote).toHaveCount(1);
    await run.expect(list).toBeEnabled();
    await passwordField(run.page).fill(run.password);
    const [answer] = await Promise.all([
      response(run.page, '/me/sessions/' + session.session_id + '/revoke'), button(remote, '撤销').click(),
    ]);
    assert.ok(answer.ok());
    assert.equal((await other.request.get(prefix + '/auth/session')).status(), 401);
    await page.reload();
    await run.expect(page.getByRole('heading', { name: '登录课间' })).toBeVisible();
    assert.equal((await run.api('/auth/session')).session_id, run.session.session_id);
    await read(run);
  });
}

async function logoutAll(run) {
  await peer(run, async (other, page) => {
    await passwordField(run.page).fill(run.password);
    const [answer] = await Promise.all([
      response(run.page, '/auth/logout-all'), button(run.page, '退出全部会话').click(),
    ]);
    assert.ok(answer.ok());
    await run.expect(run.page.getByRole('heading', { name: '登录课间' })).toBeVisible();
    for (const context of [run.context, other]) {
      assert.equal((await context.request.get(prefix + '/auth/session')).status(), 401);
    }
    await page.goto('/review/items/' + run.doc.id);
    await run.expect(page.getByRole('heading', { name: '登录课间' })).toBeVisible();
    await run.expect(page.locator('body')).not.toContainText(run.seedBody);
  });
}

async function changePassword(run) {
  const replacement = 'Synthetic-Aa9-' + randomUUID();
  const previous = run.session;
  await passwordField(run.page).fill(run.password);
  await run.page.getByLabel('新密码', { exact: true }).fill(replacement);
  const [reauth, changed] = await Promise.all([
    response(run.page, '/auth/reauth'), response(run.page, '/auth/password/change'),
    button(run.page, '更改密码').click(),
  ]);
  assert.equal(reauth.status(), 200);
  assert.ok(changed.ok());
  await run.expect(run.page.getByRole('heading', { name: '登录课间' })).toBeVisible();
  assert.equal((await run.context.request.get(prefix + '/auth/session')).status(), 401);
  await run.signInAgain(replacement);
  assert.equal(run.session.user.id, previous.user.id);
  assert.notEqual(run.session.session_id, previous.session_id);
  await read(run);
  await run.expect(byId(run.page, 'reader')).toContainText(run.seedBody);
}

async function csrfLogout(run) {
  // Same-origin control on this student's synthetic account. No token is stored in evidence.
  const denied = await run.page.evaluate(async path => {
    const reply = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json',
      'Idempotency-Key': crypto.randomUUID() }, body: '{}' });
    return reply.status;
  }, prefix + '/auth/logout');
  assert.equal(denied, 403);
  assert.equal((await run.api('/auth/session')).session_id, run.session.session_id);
  const [logout] = await Promise.all([response(run.page, '/auth/logout'), button(run.page, '退出当前会话').click()]);
  assert.equal(logout.status(), 200);
  await run.expect(run.page.getByRole('heading', { name: '登录课间' })).toBeVisible();
  assert.equal((await run.context.request.get(prefix + '/auth/session')).status(), 401);
}

async function overview(run) {
  const room = await run.api('/class-sessions/' + run.doc.class_session_id);
  await run.spa('/courses/' + room.course_id + '/overview');
  await run.expect(byId(run.page, 'course-detail')).toHaveAttribute('data-course-id', room.course_id);
  return '/courses/' + room.course_id;
}

async function archiveRoundTrip(run) {
  const course = await overview(run);
  const before = await run.api(course);
  assert.equal(before.archived, false);
  for (const archived of [true, false]) {
    const [answer] = await Promise.all([response(run.page, course, 'PATCH'),
      button(run.page, archived ? '归档' : '取消归档').click()]);
    assert.equal(answer.status(), 200);
    await run.page.reload();
    await run.expect(button(run.page, archived ? '取消归档' : '归档')).toBeVisible();
    const current = await run.api(course);
    assert.equal(current.archived, archived);
    assert.equal(current.revision, before.revision + (archived ? 1 : 2));
    assert.equal(current.class_session_count, 1);
    assert.equal((await note(run)).latest_personal_revision_id, run.doc.latest_personal_revision_id);
  }
  await read(run);
  await run.expect(byId(run.page, 'reader')).toContainText(run.seedBody);
}

async function cascade(run) {
  await run.page.goto('/dashboard');
  const home = byId(run.page, 'dashboard');
  const entry = byId(run.page, 'continue');
  await run.expect(home).toContainText('Synthetic course');
  await run.expect(entry.locator('a[href*="' + run.doc.class_session_id + '"],a[href*="' + run.doc.id + '"]').first()).toBeVisible();
  // An idle dashboard does not probe reachability. Trigger a fresh application read,
  // then return to the already loaded dashboard without reloading the page.
  const query = 'offline-dashboard-probe';
  const isProbe = req => {
    const url = new URL(req.url());
    return req.method() === 'GET' && url.origin === run.origin && url.pathname === prefix + '/courses'
      && url.searchParams.get('q') === query;
  };
  await run.context.setOffline(true);
  try {
    const [failed] = await Promise.all([
      run.page.waitForEvent('requestfailed', { predicate: isProbe }),
      run.spa('/courses?q=' + query),
    ]);
    assert.match(failed.failure()?.errorText, /INTERNET_DISCONNECTED/);
    await run.expect(byId(run.page, 'offline-banner')).toBeVisible();
    await run.spa('/dashboard');
    await run.expect(home).toContainText('Synthetic course');
    await run.expect(home).toContainText('首页只显示本次已读取的课程与课堂元数据');
    await run.expect(home).toContainText('离线时不能新建课程');
  } finally {
    await run.context.setOffline(false);
  }
  await run.expect(home).not.toContainText('离线时不能新建课程');
  const course = await overview(run);
  await button(run.page, '删除…').click();
  await run.expect(byId(run.page, 'delete-impact')).toContainText('1 节');
  await button(run.page, '取消').click();
  await run.expect(byId(run.page, 'delete-dialog')).toHaveCount(0);
  assert.equal((await note(run)).id, run.doc.id);
  await button(run.page, '删除…').click();
  await run.expect(byId(run.page, 'delete-impact')).toContainText('1 节');
  await run.expect(run.page.getByLabel('连同其中的课堂一并删除')).toBeChecked();
  const [answer] = await Promise.all([
    response(run.page, course + '/delete'), button(run.page, '确认删除').click(),
  ]);
  assert.equal(answer.status(), 202);
  await run.page.waitForURL(url => url.pathname === '/courses');
  await run.page.goto('/dashboard');
  await run.expect(entry).toHaveAttribute('data-kind', 'new');
  await run.expect(entry.getByRole('link', { name: /创建第一门课程/ })).toBeVisible();
  for (const id of [course.slice('/courses/'.length), run.doc.class_session_id, run.doc.id]) {
    await run.expect(home.locator('a[href*="' + id + '"]')).toHaveCount(0);
  }
  await run.shot('dashboard-after-delete');
  for (const path of [course, '/class-sessions/' + run.doc.class_session_id, documentPath(run)]) {
    const result = await run.context.request.get(prefix + path);
    assert.ok([404, 410].includes(result.status()));
    assert.ok(!(await result.text()).includes(run.seedBody));
  }
  await run.page.goto('/review/items/' + run.doc.id);
  await run.expect(run.page.getByRole('main').getByRole('alert')).toContainText(/已被删除|不存在/);
  await run.expect(run.page.locator('body')).not.toContainText(run.seedBody);
}

async function compareVersions(run) {
  await read(run);
  const next = 'Synthetic updated derivation';
  await edit(run, next);
  const saved = await save(run);
  await run.page.reload();
  await button(run.page, '比较版本').click();
  await run.page.locator('#compare-left').selectOption(run.doc.latest_personal_revision_id);
  await run.page.locator('#compare-right').selectOption(saved.id);
  const diff = byId(run.page, 'compare').getByLabel('逐行比较结果');
  await run.expect(diff).toContainText(run.seedBody);
  await run.expect(diff).toContainText(next);
  await run.page.locator('#compare-left').selectOption(saved.id);
  await run.expect(diff).not.toContainText(run.seedBody);
  const doc = await note(run);
  assert.equal(doc.latest_personal_revision_id, saved.id);
  assert.equal(doc.adopted_revision_id, null);
}

async function understanding(run) {
  await read(run);
  const toggle = byId(run.page, 'toggle-understood');
  await run.expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await run.expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await peer(run, async (_other, page) => {
    await page.goto('/review/items/' + run.doc.id);
    const peerToggle = byId(page, 'toggle-understood');
    await run.expect(peerToggle).toHaveAttribute('aria-pressed', 'true');
    await peerToggle.click();
    await run.expect(peerToggle).toHaveAttribute('aria-pressed', 'false');
  });
  await run.page.reload();
  await run.expect(toggle).toHaveAttribute('aria-pressed', 'false');
  const end = await note(run);
  assert.equal(end.revision, run.doc.revision + 2);
  assert.equal(end.latest_personal_revision_id, run.doc.latest_personal_revision_id);
}

async function keepAdopted(run) {
  await read(run);
  const original = run.doc.latest_personal_revision_id;
  await byId(run.page, 'adopt-' + original).click();
  await run.expect(byId(run.page, 'document-state')).toContainText('已有采用版本');
  const next = 'Synthetic personal branch';
  await edit(run, next);
  const saved = await save(run);
  const doc = await note(run);
  assert.equal(doc.adopted_revision_id, original);
  assert.equal(doc.latest_personal_revision_id, saved.id);
  await run.page.reload();
  await run.expect(byId(run.page, 'reader')).toContainText(run.seedBody);
  await run.page.locator('[data-revision-id="' + saved.id + '"] button').first().click();
  await run.expect(byId(run.page, 'reader')).toContainText(next);
}

async function staleSave(run) {
  await read(run);
  const mine = 'Synthetic local draft';
  const theirs = 'Synthetic remote draft';
  await edit(run, mine);
  const cloud = await peer(run, async (context, page) => {
    // The first browser keeps its pinned draft while the second signs in and updates the same document.
    await page.goto('/review/items/' + run.doc.id);
    await run.expect(byId(page, 'reader')).toContainText(run.seedBody);
    const other = { page, context, expect: run.expect, doc: run.doc };
    await edit(other, theirs);
    const revision = await save(other);
    assert.equal(revision.document_id, run.doc.id);
    assert.equal(revision.body_markdown, theirs);
    return revision;
  });
  await save(run, 409);
  await run.expect(byId(run.page, 'draft-conflict')).toBeVisible();
  await run.expect(run.page.locator('#personal-body')).toHaveValue(mine);
  assert.equal((await note(run)).latest_personal_revision_id, cloud.id);
  await run.expect(byId(run.page, 'reader')).toContainText(theirs);
  await button(run.page, '基于最新版本继续编辑').click();
  const saved = await save(run);
  assert.equal((await note(run)).latest_personal_revision_id, saved.id);
  const versions = await run.api(documentPath(run) + '/revisions');
  assert.ok(versions.items.some(item => item.id === cloud.id && item.body_markdown === theirs));
  assert.ok(versions.items.some(item => item.id === saved.id && item.body_markdown === mine));
}

async function draftIsolation(run) {
  const room = await run.api('/class-sessions/' + run.doc.class_session_id);
  const other = await run.api('/class-sessions', { course_id: room.course_id, title: 'Another class' }, 201);
  const doc = await run.api('/review-documents', {
    class_session_id: other.id, title: 'Second note', draft_id: randomUUID(), body_markdown: 'Other text',
  }, 201);
  const drafts = [[run.doc, 'Synthetic draft for first'], [doc, 'Synthetic draft for second']];
  for (const [target, body] of drafts) {
    await read(run, target.id);
    await edit(run, body);
    await button(run.page, '收起（保留草稿）').click();
    await run.spa(security);
    await run.expect(button(run.page, '查看设备')).toBeVisible();
  }
  await run.spa('/settings/appearance');
  const html = run.page.locator('html');
  await run.page.emulateMedia({ colorScheme: 'dark' });
  await run.expect(html).toHaveAttribute('data-theme', 'night');
  await run.page.locator('input[name="theme"][value="day"]').check();
  await run.expect(html).toHaveAttribute('data-theme', 'day');
  await run.page.locator('input[name="theme"][value="night"]').check();
  await run.page.emulateMedia({ colorScheme: 'light' });
  await run.expect(html).toHaveAttribute('data-theme', 'night');
  await run.page.locator('input[name="theme"][value="system"]').check();
  await run.expect(html).toHaveAttribute('data-theme', 'day');
  await run.page.getByLabel('低特效模式').check();
  await run.expect(html).toHaveAttribute('data-effects', 'reduced');
  for (const [target, body] of drafts) {
    await read(run, target.id);
    await byId(run.page, 'edit-personal').click();
    await run.expect(run.page.locator('#personal-body')).toHaveValue(body);
    const saved = await save({ ...run, doc: target });
    assert.equal(saved.document_id, target.id);
    assert.equal(saved.body_markdown, body);
    await run.spa(security);
    await run.expect(button(run.page, '查看设备')).toBeVisible();
  }
  for (const [target, body] of drafts) {
    const snapshot = await run.api('/review-documents/' + target.id + '/revisions');
    assert.equal(snapshot.items.length, 2);
    assert.ok(snapshot.items.some(item => item.body_markdown === body));
    assert.ok(!snapshot.items.some(item => drafts.some(([d, otherBody]) =>
      d.id !== target.id && item.body_markdown === otherBody)));
  }
}

const cases = { revoke_peer: revokePeer, logout_all: logoutAll, change_password: changePassword,
  csrf_logout: csrfLogout, archive_roundtrip: archiveRoundTrip, course_cascade: cascade,
  compare_versions: compareVersions, understood_peer: understanding, keep_adopted: keepAdopted,
  stale_personal: staleSave, draft_isolation: draftIsolation };
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { origin, spki, playwrightModule, emails, password, output, commit } = JSON.parse(input);
assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
assert.match(commit, /^[0-9a-f]{40}$/);
assert.deepEqual(Object.keys(emails), Object.keys(cases));
assert.equal(new Set(Object.values(emails)).size, Object.keys(cases).length);
for (const email of Object.values(emails)) assert.match(email, /^[^@]+@example\.test$/);
const { chromium, request, expect: base } = await import(pathToFileURL(playwrightModule).href);
const expect = base.configure({ timeout: 15_000 });
const browser = await chromium.launch({ headless: true, chromiumSandbox: true, args: [
  '--no-proxy-server', '--ignore-certificate-errors-spki-list=' + spki,
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
] });
const report = { commit, chromium: browser.version(), synthetic: true, passed: false, scenarios: {}, details: {} };
const persist = () => writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
try {
  for (const [name, scenario] of Object.entries(cases)) {
    const dir = join(output, name);
    await mkdir(dir);
    const details = report.details[name] = { stage: 'login' };
    report.scenarios[name] = false;
    await persist();
    const context = await browser.newContext({ baseURL: origin, locale: 'zh-CN', serviceWorkers: 'block' });
    context.setDefaultTimeout(15_000);
    const page = await context.newPage();
    let pageError = false;
    page.on('pageerror', () => { pageError = true; });
    const shot = label => page.screenshot({ path: join(dir, label + '.png'), fullPage: true, timeout: 8000,
      mask: [page.locator('input,textarea,pre,code,[contenteditable=true]'), page.getByText(/@example\.test/)] });
    try {
      const run = await openWorkspace({ name, client: { page, context }, origin, request, expect, email: emails[name],
        password, shot, trustDevice: false, record: () => {} });
      details.stage = 'scenario';
      await scenario(Object.assign(run, { browser, email: emails[name] }));
      await shot('final');
      assert.ok(!pageError);
      details.stage = 'complete';
      report.scenarios[name] = true;
    } catch (error) {
      details.frame = String(error?.stack).match(/workspace-[a-z0-9-]+\.mjs:\d+:\d+/)?.[0];
      details.kind = error?.code === 'ERR_ASSERTION' ? 'assertion' : error?.name === 'TimeoutError' ? 'timeout' : 'driver';
      await shot('failure').catch(() => {});
    } finally {
      await context.close();
      await persist();
    }
  }
  report.passed = Object.values(report.scenarios).every(Boolean);
  await persist();
  if (!report.passed) process.exitCode = 1;
} finally {
  await browser.close();
}
