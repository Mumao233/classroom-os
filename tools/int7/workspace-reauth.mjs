import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { leaveDraft, storedDrafts, openEarlier, finish } from './workspace-recovery.mjs';
import { readVersions, verifySingleWrite } from './workspace-saves.mjs';

const prefix = '/api/web/v1';
const accountPath = '/account/security';
const posted = (page, path) => page.waitForResponse(r =>
  r.url() === new URL(prefix + path, page.url()).href && r.request().method() === 'POST');

async function queueAndLock(run, body) {
  const before = await readVersions(run);
  const draft = await leaveDraft(run, body);
  assert.ok(draft.operationId);
  await run.spa(accountPath);
  await run.expect(run.panel.getByText('未解锁', { exact: true })).toHaveCount(2);
  await run.shot('queued-and-locked');
  return { draft, before };
}

async function verifyReplay(run, pushed, draft, before, body) {
  assert.equal(pushed.status(), 200);
  const { operations } = pushed.request().postDataJSON();
  assert.equal(operations.length, 1);
  const [operation] = operations;
  assert.equal(operation.op_id, draft.operationId);
  assert.equal(operation.object_type, 'personal_revision');
  assert.equal(operation.object_id, run.doc.id);
  assert.equal(operation.payload.body_markdown, body);
  const { receipts } = await pushed.json();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'applied');
  assert.equal(receipts[0].op_id, draft.operationId);
  assert.equal(receipts[0].object_id, run.doc.id);
  await run.expect.poll(() => storedDrafts(run.page)).toEqual([]);
  const after = await readVersions(run);
  const revisionId = verifySingleWrite(before, after, body);
  return { operationId: draft.operationId, receipt: receipts[0].status, revisionId,
    versionsBefore: before.items.length, versionsAfter: after.items.length };
}

// Use an independent pre-authentication context. The original browser must still
// present its old cookie so that a 401 really proves server-side revocation.
async function resetElsewhere(run, password) {
  const origin = new URL(run.page.url()).origin;
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(run.resetToken, 'Synthetic reset action missing');
  const client = await run.request.newContext({ baseURL: origin, timeout: 12_000 });
  let phase = 'CSRF';
  try {
    const response = await client.get(prefix + '/auth/csrf', { maxRedirects: 0 });
    assert.equal(response.status(), 200);
    const { csrf_token } = await response.json();
    phase = 'POST';
    const reset = await client.post(prefix + '/auth/password/reset', {
      maxRedirects: 0, data: { token: run.resetToken, new_password: password },
      headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf_token, 'Idempotency-Key': randomUUID() },
    });
    return reset.status();
  } catch {
    // API errors can include headers or bodies. Only the phase belongs in the report.
    throw new Error('Synthetic password reset failed during ' + phase);
  } finally {
    await client.dispose();
  }
}

export async function passwordReset(run) {
  const body = 'TBD-03 synthetic personal draft retained across a password reset.';
  const { draft, before } = await queueAndLock(run, body);
  const previous = run.session;
  const prior = await run.context.request.get(prefix + '/auth/session');
  assert.equal(prior.status(), 200);
  assert.equal((await prior.json()).session_id, previous.session_id);
  const password = 'Synthetic-Aa9-' + randomUUID();
  const reset = await resetElsewhere(run, password);
  assert.equal(reset, 200);
  const rejected = await run.context.request.get(prefix + '/auth/session');
  assert.equal(rejected.status(), 401);
  await run.page.reload();
  await run.expect(run.page.getByRole('heading', { name: '登录课间' })).toBeVisible();
  assert.deepEqual(await storedDrafts(run.page), [draft]);
  await run.expect(run.page.locator('body')).not.toContainText(body);
  await run.shot('signed-out-after-reset');
  run.record({ oldSessionBefore: prior.status(), reset, oldSessionAfter: rejected.status() });

  let panel;
  try {
    panel = await openEarlier(run, draft, password);
  } catch {
    // A failed fill or reauth must not echo the new password into evidence.
    throw new Error('Fresh login and confirmed historical recovery after reset failed');
  }
  assert.equal(run.session.user.id, previous.user.id);
  assert.notEqual(run.session.session_id, previous.session_id);
  const [pushed] = await Promise.all([
    posted(run.page, '/sync/operations'),
    panel.getByRole('button', { name: '提交全部', exact: true }).click(),
  ]);
  await run.expect(panel.getByRole('status')).toContainText('1 条已提交');
  const replay = await verifyReplay(run, pushed, draft, before, body);
  await finish(run, panel.getByRole('button', { name: '完成', exact: true }), draft, 'synced');
  return { ...replay, recoveryConfirmed: true, historicalKeyResolved: true };
}

// The fixture explicitly remembers this student's session. Restart the entire
// browser against the same profile, without restoring storageState or logging in.
export async function draftRestart(run) {
  const body = 'TBD-03 synthetic personal draft retained across browser shutdown.';
  const { draft, before } = await queueAndLock(run, body);
  const previous = run.session;
  const oldPage = run.page;
  await run.restart();
  assert.ok(oldPage.isClosed(), 'The old renderer must have closed');
  const { page, panel, expect } = run;
  const resumed = await run.api('/auth/session');
  assert.equal(resumed.session_id, previous.session_id);
  assert.equal(resumed.device_id, draft.deviceId);
  assert.equal(resumed.user.id, previous.user.id);
  await expect(panel.getByText('未解锁', { exact: true })).toHaveCount(2);
  await expect(page.locator('body')).not.toContainText(body);
  assert.deepEqual(await storedDrafts(page), [draft]);
  assert.equal((await readVersions(run)).document.revision, before.document.revision);
  await run.shot('restarted-still-locked');
  run.record({ sameSession: true, sameDevice: true, draftRetainedLocked: true });

  const [proof, grant, pushed] = await Promise.all([
    posted(page, '/auth/reauth'), posted(page, '/me/cache-unlock'),
    posted(page, '/sync/operations'), run.unlock('drafts'),
  ]);
  assert.equal(proof.status(), 200);
  assert.equal(proof.request().postDataJSON().operation.purpose, 'unlockCache');
  assert.equal(grant.status(), 200);
  const request = grant.request().postDataJSON();
  assert.equal(request.scope, 'drafts');
  assert.equal(request.device_id, draft.deviceId);
  await expect(panel.getByRole('status').filter({ hasText: '草稿已解锁。' })).toContainText('1 条已提交');
  return verifyReplay(run, pushed, draft, before, body);
}
