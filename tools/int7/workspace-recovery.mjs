import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const prefix = '/api/web/v1';
const accountPath = '/account/security';

/** Record headers only (no key, no plaintext): what is stored here, and under which device. */
export function storedDrafts(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('classroom-os-trusted-cache');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const rows = db.transaction('metadata', 'readonly').objectStore('metadata').getAll();
      rows.onsuccess = () => resolve(rows.result.filter(row => row.header.scope === 'drafts')
        .map(({ id, header }) => ({ id, deviceId: header.deviceId, keyId: header.keyId, operationId: header.operationId })));
      rows.onerror = () => reject(rows.error);
      db.close();
    };
  }));
}

const answer = (page, path, method = 'POST') => page.waitForResponse(r => new URL(r.url()).pathname === prefix + path && r.request().method() === method);
const button = (container, name) => container.getByRole('button', { name, exact: true });

async function pendingExit(run, page = run.page) {
  const dialog = page.getByRole('dialog', { name: '离开前检查' });
  await run.expect(dialog).toContainText('本次登录有 1 条未同步草稿');
  return dialog;
}

async function keepDraft(run) {
  const dialog = await pendingExit(run);
  await run.shot('locked-inventory');
  await button(dialog, '保留在锁定恢复区并继续').click();
}

async function signOutKeepingDraft(run) {
  await run.spa(accountPath);
  await button(run.page, '退出当前会话').click();
  const [logout] = await Promise.all([answer(run.page, '/auth/logout'), keepDraft(run)]);
  assert.equal(logout.status(), 200);
  await run.expect(run.page.getByRole('heading', { name: '登录课间' })).toBeVisible();
}

/** One offline edit stays queued under the first sign-in's key, locked again by reconnecting. */
export async function leaveDraft(run, body, retained = [], beforeQueue) {
  const { page, expect } = run;
  await run.unlock('learning');
  const [reported] = await Promise.all([answer(page, '/me/cache-pending'), run.unlock('drafts')]);
  assert.equal(reported.status(), 200);
  assert.equal((await reported.json()).pending_items, 0);
  await run.openCachedOffline();
  await page.getByTestId('edit-personal').click();
  await page.locator('#personal-body').fill(body);
  if (beforeQueue) await beforeQueue();
  await page.getByRole('button', { name: '加密保存在本设备', exact: true }).click();
  await expect(page.getByTestId('review-notice')).toContainText('个人稿已加密保存在本设备');
  await run.context.setOffline(false);
  await expect(page.getByRole('alert').filter({ hasText: '已重新联网。离线保存的修改仍加密保留在本设备' })).toBeVisible();
  const rows = await storedDrafts(page);
  const draft = rows.find(row => row.deviceId === run.session.device_id);
  assert.ok(draft);
  assert.deepEqual(rows.filter(row => row !== draft), retained);
  return draft;
}

/** Signs in again as a new device and opens the earlier one's key from the account page. */
export async function openEarlier(run, draft, password = run.password) {
  const { page, expect } = run;
  await run.signInAgain(password);
  assert.notEqual(run.session.device_id, draft.deviceId);
  await run.spa('/');
  await expect(page.getByText('上次登录在这个浏览器里留下 1 条未提交的内容')).toBeVisible();
  await run.shot('notice');
  await run.spa(accountPath);
  const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: '上次登录留下的内容', exact: true }) });
  await expect(panel.getByText('本浏览器 1 条')).toBeVisible();
  const open = panel.getByRole('button', { name: '打开', exact: true });
  await panel.getByLabel('取回内容用的当前密码', { exact: true }).fill(run.password);
  await expect(open).toBeDisabled();
  await panel.getByLabel('我确认处理自己之前登录留下的内容').check();
  const [proof, released] = await Promise.all([answer(page, '/auth/reauth'), answer(page, '/me/cache-recover'), open.click()]);
  assert.equal(proof.status(), 200);
  assert.equal(proof.request().postDataJSON().operation.purpose, 'recoverCache');
  assert.equal(released.status(), 200);
  const request = released.request().postDataJSON();
  assert.deepEqual([request.device_id, request.source_device_id, request.key_id, request.recovery_confirmed],
    [run.session.device_id, draft.deviceId, draft.keyId, true]);
  await expect(panel.getByRole('button', { name: '提交全部', exact: true })).toBeEnabled();
  await run.shot('opened');
  return panel;
}

export async function finish(run, button, draft, outcome) {
  const [resolved] = await Promise.all([answer(run.page, `/me/cache-recovery/${draft.keyId}/resolve`), button.click()]);
  assert.equal(resolved.status(), 200);
  assert.equal((await resolved.json()).outcome, outcome);
  await run.expect.poll(() => storedDrafts(run.page)).toEqual([]);
  assert.ok(!(await run.api('/me/cache-recovery')).items.some(key => key.key_id === draft.keyId));
}

/** An ordinary sign-out: the next, untrusted sign-in submits the draft under its original operation ID. */
export async function recoverySubmit(run) {
  const body = 'INT-7b synthetic draft left behind by a sign-out.';
  const draft = await leaveDraft(run, body);
  const before = await run.api(`/review-documents/${run.doc.id}/revisions`);
  await signOutKeepingDraft(run);
  const panel = await openEarlier(run, draft);
  const [pushed] = await Promise.all([answer(run.page, '/sync/operations'), panel.getByRole('button', { name: '提交全部', exact: true }).click()]);
  assert.equal(pushed.status(), 200);
  const [operation] = pushed.request().postDataJSON().operations;
  assert.equal(operation.op_id, draft.operationId);
  await run.expect(panel.getByRole('status')).toContainText('1 条已提交');
  const after = await run.api(`/review-documents/${run.doc.id}/revisions`);
  assert.equal(after.items.length, before.items.length + 1);
  assert.equal(after.items.filter(revision => revision.body_markdown === body).length, 1);
  await finish(run, panel.getByRole('button', { name: '完成', exact: true }), draft, 'synced');
  return { operationId: operation.op_id, versionsBefore: before.items.length, versionsAfter: after.items.length };
}

async function exportEarlier(run, draft, body) {
  const panel = await openEarlier(run, draft);
  const [download] = await Promise.all([run.page.waitForEvent('download'), panel.getByRole('button', { name: '导出为文件', exact: true }).click()]);
  assert.ok((await readFile(await download.path(), 'utf8')).includes(body));
  const clear = panel.getByRole('button', { name: '清除本浏览器里的旧内容', exact: true });
  await run.expect(clear).toBeDisabled();
  await panel.getByLabel('我已打开导出的文件，确认内容完整').check();
  await finish(run, clear, draft, 'exported');
}

/** A revoked device: the next sign-in takes the draft out as a file, then clears it here. */
export async function recoveryExport(run) {
  const body = 'INT-7b synthetic draft left behind on a revoked device.';
  const draft = await leaveDraft(run, body);
  await run.revokeDevice(() => keepDraft(run));
  await exportEarlier(run, draft, body);
  const versions = await run.api(`/review-documents/${run.doc.id}/revisions`);
  assert.ok(!versions.items.some(revision => revision.body_markdown === body), 'An export must not submit anything');
  return { exportedBytes: Buffer.byteLength(body) };
}

/** Two accounts use one browser. Both tabs of the second account see only its own locked draft. */
export async function sharedExit(run) {
  const { page, context, expect } = run;
  const firstUser = run.session.user;
  const firstBody = 'INT-7b first account: retained on a shared browser.';
  const first = await leaveDraft(run, firstBody, [], async () => {
    // Collapsing the offline editor keeps this edit only in the page, outside the encrypted queue.
    await button(page, '收起（保留草稿）').click();
    await expect(page.locator('#personal-body')).toHaveCount(0);
    await run.spa(accountPath);
    await button(page, '退出当前会话').click();
    const dialog = page.getByRole('dialog', { name: '离开前检查' });
    await expect(dialog).toContainText('本页有 1 份未保存的编辑');
    await expect(button(dialog, '保留在锁定恢复区并继续')).toHaveCount(0);
    assert.deepEqual(await storedDrafts(page), []);
    await run.shot('unsaved-personal-edit');
    await button(dialog, '取消操作').click();
    await expect(dialog).toBeHidden();
    await run.spa('/review/items/' + run.doc.id);
    await expect(page.getByTestId('offline-copy')).toBeVisible();
    await button(page, '继续编辑草稿').click();
    await expect(page.locator('#personal-body')).toHaveValue(firstBody);
    run.record({ unsavedEditRestoredAfterCancel: true });
  });
  await signOutKeepingDraft(run);

  await run.signInOther();
  const second = await leaveDraft(run, 'INT-7b second account: discard only this draft.', [first]);
  await run.spa(accountPath);
  await expect(run.panel.getByText('未解锁', { exact: true })).toHaveCount(2);
  await expect(page.getByRole('heading', { name: '上次登录留下的内容' })).toHaveCount(0);
  const before = await storedDrafts(page);
  const writes = [];
  context.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && ['/auth/logout', '/sync/operations', '/me/cache-unlock'].some(p => path === prefix + p)) {
      writes.push(path);
    }
  });
  const inspect = async tab => {
    await button(tab, '退出当前会话').click();
    const dialog = await pendingExit(run, tab);
    await expect(tab.locator('body')).not.toContainText(firstUser.email);
    await expect(tab.locator('body')).not.toContainText(firstBody);
    return dialog;
  };
  for (const abandon of [false, true]) {
    const dialog = await inspect(page);
    if (abandon) {
      await button(dialog, '放弃本地内容').click();
      await expect(button(dialog, '确认放弃并继续')).toBeEnabled();
      await run.shot('discard-confirmation');
    }
    await button(dialog, '取消操作').click();
    await expect(dialog).toBeHidden();
    assert.equal((await run.api('/auth/session')).session_id, run.session.session_id);
    assert.deepEqual(await storedDrafts(page), before);
    assert.deepEqual(writes, []);
  }

  const sibling = await context.newPage();
  await sibling.goto(accountPath);
  const [dialog, otherDialog] = await Promise.all([inspect(page), inspect(sibling)]);
  await button(dialog, '放弃本地内容').click();
  const [logout] = await Promise.all([answer(page, '/auth/logout'), button(dialog, '确认放弃并继续').click()]);
  assert.equal(logout.status(), 200);
  for (const tab of [page, sibling]) await expect(tab.getByRole('heading', { name: '登录课间' })).toBeVisible();
  await expect(otherDialog).toBeHidden();
  assert.deepEqual(writes, [prefix + '/auth/logout']);
  await expect.poll(() => storedDrafts(page)).toEqual([first]);
  // Check the actual envelope was removed too. Only inspect its key, never its bytes.
  const removed = await page.evaluate(id => new Promise((resolve, reject) => {
    const open = indexedDB.open('classroom-os-trusted-cache');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const count = db.transaction('records', 'readonly').objectStore('records').count(id);
      count.onerror = () => reject(count.error);
      count.onsuccess = () => resolve(count.result === 0);
      db.close();
    };
  }), second.id);
  assert.ok(removed);
  await sibling.close();

  // The first account can still recover the original bytes, not just see a surviving index entry.
  await exportEarlier(run, first, firstBody);
  assert.equal(run.session.user.id, firstUser.id);
  return { cancelled: true, discardCancelled: true, tabsSignedOut: 2, discardedOperationId: second.operationId, firstDraftRecovered: true };
}
