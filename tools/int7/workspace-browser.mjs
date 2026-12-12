import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { offlineSave, lostAnswer } from './workspace-saves.mjs';
import { draftExpiry, refusal } from './workspace-expiry-refusal.mjs';
import { recoverySubmit, recoveryExport, sharedExit } from './workspace-recovery.mjs';
import { recordingCancel, recordingMemory, recordingPeer, recordingRefresh, recordingRelogin, recordingDeleted, recordingExportDeleted } from './workspace-recordings.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { origin, spki, playwrightModule, email, otherEmail, recorderEmails, password, output } = JSON.parse(input);
assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
const { chromium, request, expect: baseExpect } = await import(pathToFileURL(playwrightModule).href);
const expect = baseExpect.configure({ timeout: 12_000 });
const prefix = '/api/web/v1';
const accountPath = '/account/security';
const currentPassword = page => page.getByRole('heading', { name: '验证敏感操作' })
  .locator('..').getByLabel('当前密码', { exact: true });

async function spa(page, path) {
  await page.evaluate(path => {
    history.pushState(null, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

function responseFor(page, path, method) {
  return page.waitForResponse(r => r.url() === origin + prefix + path && r.request().method() === method);
}

async function signIn(page, loginEmail = email) {
  await page.goto(origin + accountPath);
  await expect(page.getByRole('heading', { name: '登录课间' })).toBeVisible();
  await page.getByLabel('邮箱', { exact: true }).fill(loginEmail);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await expect(page.getByRole('button', { name: '查看设备' })).toBeVisible();
}

async function trust(page, session) {
  const listDevices = page.getByRole('button', { name: '查看设备' });
  await listDevices.click();
  const device = page.getByRole('listitem').filter({ hasText: '当前设备 · 未信任' });
  await expect(device).toBeVisible();
  // The device-list action clears the account password when it finishes.
  await expect(listDevices).toBeEnabled();
  await currentPassword(page).fill(password);
  const [response] = await Promise.all([
    responseFor(page, '/me/devices/trust', 'POST'),
    device.getByRole('button', { name: '信任本设备' }).click(),
  ]);
  assert.equal(response.status(), 201);
  const trusted = await response.json();
  assert.equal(trusted.trusted, true);
  assert.equal(trusted.id, session.device_id);
  assert.deepEqual(response.request().postDataJSON(), {
    device_name: trusted.device_name, consent_version: 'tbd03-20261209', trust_confirmed: true,
  });
  await expect(page.getByText('已信任本设备。', { exact: true })).toBeVisible();
}

async function seed(api, name, seedBody) {
  const semester = await api('/semesters', { name: 'INT-7a ' + name }, 201);
  const course = await api('/courses', { semester_id: semester.id, name: 'Synthetic course' }, 201);
  const classroom = await api('/class-sessions', { course_id: course.id, title: 'Synthetic class' }, 201);
  // The two route spellings used for cold reads need a caseable hex digit.
  // If the server happened to issue an all-numeric UUID, select another synthetic note.
  for (let attempt = 0; attempt < 5; attempt++) {
    const doc = await api('/review-documents', {
      class_session_id: classroom.id, title: 'Synthetic ' + name, body_markdown: seedBody, draft_id: randomUUID(),
    }, 201);
    assert.equal(doc.class_session_id, classroom.id);
    assert.ok(doc.latest_personal_revision_id);
    if (/[a-f]/.test(doc.id)) return doc;
  }
  throw new Error('No synthetic review UUID had two distinct case spellings');
}

// Rendering precedes the asynchronous encrypted write. Observe committed metadata only,
// without supplying a key, touching React Query or prepopulating the learning cache.
async function waitForCachedRevision(page, doc) {
  await expect.poll(() => page.evaluate(async ({ id, latest_personal_revision_id: revision }) => {
    const name = 'classroom-os-trusted-cache';
    if (!(await indexedDB.databases()).some(db => db.name === name)) return false;
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const rows = db.transaction('metadata', 'readonly').objectStore('metadata').getAll();
        rows.onsuccess = () => resolve(rows.result.some(({ header, bytes }) => bytes > 0 &&
          header.scope === 'learning' && header.objectId === id && header.contentRevisionId === revision));
        rows.onerror = () => reject(rows.error);
        db.close();
      };
    });
  }, doc), { message: 'The production reader must commit the seeded learning revision' }).toBe(true);
}

async function openCachedOffline(run) {
  const { page, doc, seedBody } = run;
  // UUID spelling is immaterial to the HTTP resource. The reader keys React Query by the
  // route spelling, but keys its encrypted copy by the canonical UUID returned by the API.
  const warm = doc.id.toUpperCase();
  assert.notEqual(warm, doc.id);
  await run.spa('/review/items/' + warm);
  await expect(page.getByTestId('reader')).toContainText(seedBody);
  await waitForCachedRevision(page, doc);
  await run.context.setOffline(true);
  await run.spa(accountPath);
  await expect(run.panel.getByRole('heading', { name: '离线使用' })).toBeVisible();
  const coldPath = '/review/items/' + doc.id;
  const [failed] = await Promise.all([
    page.waitForEvent('requestfailed', { predicate: r =>
      r.method() === 'GET' && r.url() === origin + prefix + '/review-documents/' + doc.id }),
    run.spa(coldPath),
  ]);
  assert.ok(failed.failure());
  await expect(page.getByTestId('offline-copy')).toBeVisible();
  await expect(page.getByTestId('reader')).toContainText(seedBody);
}

async function accountDeletion(run) {
  const { page, session, api } = run;
  // Snapshot this cookie jar in memory BEFORE deletion. The postcondition must also hold in
  // a client which never saw the deletion response or the sign-in screen.
  const old = await request.newContext({ baseURL: origin, timeout: 12_000,
    storageState: { cookies: await run.context.cookies(), origins: [] } });
  try {
    const before = await old.get(prefix + '/auth/session');
    assert.equal(before.status(), 200);
    assert.equal((await before.json()).session_id, session.session_id);
    const classes = await api('/class-sessions?limit=100');
    assert.ok(!classes.next_cursor && classes.items.some(c => c.id === run.doc.class_session_id));
    const [previewResponse] = await Promise.all([
      responseFor(page, '/me/deletion-preview', 'GET'),
      page.getByRole('button', { name: '查看注销影响' }).click(),
    ]);
    assert.equal(previewResponse.status(), 200);
    const preview = await previewResponse.json();
    assert.equal(preview.scope_id, session.user.id);
    assert.equal(preview.class_session_count, classes.items.length);
    assert.equal(preview.media_bytes, 0);
    await expect(page.getByText(`将停用 ${classes.items.length} 节课堂，删除 0 KB 媒体文件`, { exact: false })).toBeVisible();
    const submit = page.getByRole('button', { name: '注销账户', exact: true });
    await expect(submit).toBeDisabled();
    await page.getByLabel('我了解注销后无法恢复').check();
    await expect(submit).toBeDisabled();
    await currentPassword(page).fill(password);
    await run.shot('confirmed-preview');
    const [reauth, accepted] = await Promise.all([
      responseFor(page, '/auth/reauth', 'POST'), responseFor(page, '/me/delete', 'POST'), submit.click(),
    ]);
    assert.equal(reauth.status(), 200);
    assert.equal(reauth.request().postDataJSON().operation.purpose, 'deleteAccount');
    assert.equal(accepted.status(), 202);
    const deletion = await accepted.json();
    assert.equal(deletion.scope_type, 'account');
    assert.equal(deletion.scope_id, session.user.id);
    await expect(page.getByRole('heading', { name: '登录课间' })).toBeVisible();
    const after = await old.get(prefix + '/auth/session');
    assert.equal(after.status(), 401);
    return { classrooms: classes.items.length, mediaBytes: preview.media_bytes,
      reauth: reauth.status(), accepted: accepted.status(), oldSessionBefore: before.status(), oldSessionAfter: after.status() };
  } finally {
    await old.dispose();
  }
}

const cases = { offline_save: offlineSave, lost_response: lostAnswer, draft_expiry: draftExpiry, refusal,
  recovery_submit: recoverySubmit, recovery_export: recoveryExport, shared_exit: sharedExit,
  recording_memory: recordingMemory, recording_refresh: recordingRefresh, recording_relogin: recordingRelogin,
  recording_deleted: recordingDeleted, recording_cancel: recordingCancel, recording_export_deleted: recordingExportDeleted, recording_peer: recordingPeer,
  account_deletion: accountDeletion };
const report = { passed: false, scenarios: {}, details: {} };
const saveReport = () => writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
const browser = await chromium.launch({ args: ['--no-proxy-server', '--ignore-certificate-errors-spki-list=' + spki] });
try {
  report.chromium = browser.version();
  for (const [name, scenario] of Object.entries(cases)) {
    const directory = join(output, name);
    await mkdir(directory, { recursive: true });
    const context = await browser.newContext({ baseURL: origin, locale: 'zh-CN', viewport: { width: 1440, height: 1000 } });
    context.setDefaultTimeout(12_000);
    let page = await context.newPage();
    const details = report.details[name] = {};
    const shot = label => page.screenshot({ path: join(directory, label + '.png'), fullPage: true,
      mask: [page.locator('input[type=password]')], timeout: 8000 });
    const started = Date.now();
    try {
      const recorder = recorderEmails[name];
      await signIn(page, recorder ?? email);
      const readSession = async () => {
        const response = await context.request.get(prefix + '/auth/session');
        assert.equal(response.status(), 200);
        return response.json();
      };
      let session = await readSession();
      if (!recorder && name !== 'account_deletion') await trust(page, session);
      const api = async (path, body, status = 200) => {
        const response = body === undefined ? await context.request.get(prefix + path)
          : await context.request.post(prefix + path, { data: body, headers: {
            Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': session.csrf_token, 'Idempotency-Key': randomUUID(),
          } });
        assert.equal(response.status(), status, 'Formal API ' + path);
        return response.json();
      };
      const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: '离线使用', exact: true }) });
      const seedBody = 'INT-7a synthetic seed for ' + name;
      const doc = await seed(api, name, seedBody);
      const run = { get page() { return page; }, context, doc, seedBody, get session() { return session; }, password, api, expect, panel, shot,
        spa: path => spa(page, path), record: facts => Object.assign(details, facts),
        openCachedOffline: () => openCachedOffline(run),
        async closeAndReopen() {
          await page.close();
          page = await context.newPage();
          await page.goto(origin + accountPath);
          await expect(page.getByRole('button', { name: '查看设备' })).toBeVisible();
          assert.equal((await readSession()).session_id, session.session_id);
        },
        // The same browser after its session ended: a complete new sign-in, which the server records as a new device.
        async signInAgain() {
          await signIn(page, recorder ?? email);
          session = await readSession();
        },
        async signInOther() {
          const previous = session.user.id;
          await signIn(page, otherEmail);
          session = await readSession();
          assert.notEqual(session.user.id, previous);
          await trust(page, session);
          run.doc = await seed(api, name + ' second account', seedBody);
        },
        async revokeDevice(confirmExit) {
          await spa(page, accountPath);
          const listDevices = page.getByRole('button', { name: '查看设备' });
          await listDevices.click();
          const device = page.getByRole('listitem').filter({ hasText: '当前设备 · 已信任' });
          await expect(device).toBeVisible();
          await expect(listDevices).toBeEnabled();
          await currentPassword(page).fill(password);
          const [response] = await Promise.all([
            page.waitForResponse(r => r.request().method() === 'POST' && /\/me\/devices\/[^/]+\/revoke$/.test(new URL(r.url()).pathname)),
            device.getByRole('button', { name: /撤销/ }).click().then(confirmExit),
          ]);
          assert.ok(response.ok(), 'Device revocation');
          await expect(page.getByRole('heading', { name: '登录课间' })).toBeVisible();
        },
        async setWindow(seconds) {
          const response = await context.request.post('/test/unlock-window/' + seconds);
          assert.equal(response.status(), 200);
          assert.equal((await response.json()).unlock_window_seconds, seconds);
        },
        async unlock(scope) {
          const label = { learning: '学习缓存', drafts: '草稿' }[scope];
          const field = panel.getByLabel('当前密码', { exact: true });
          await field.fill(password);
          await panel.getByRole('button', { name: '解锁' + label, exact: true }).click();
          await expect(panel.getByRole('listitem').filter({ hasText: label + '：' })).toContainText(/已解锁\s*\d{1,2}:\d{2}\s*到期/);
          // The window opens before an outstanding queue finishes flushing.
          await expect(field).toHaveValue('');
          await expect(panel.getByRole('status').filter({ hasText: label + '已解锁。' })).toBeVisible();
        },
      };
      Object.assign(details, await scenario(run));
      await shot('final');
      report.scenarios[name] = true;
    } catch (error) {
      report.scenarios[name] = false;
      // Playwright's API exception can echo request headers. Keep browser credentials out of evidence.
      details.error = String(error.message).split(/Call log:|Call trace:/)[0].replaceAll(password, '[redacted]').slice(0, 1600);
      await shot('failure').catch(() => {});
    } finally {
      details.elapsedMs = Date.now() - started;
      await saveReport();
      await context.close();
    }
  }
  report.passed = Object.values(report.scenarios).every(Boolean);
  await saveReport();
  if (!report.passed) process.exitCode = 1;
} finally {
  await browser.close();
}
