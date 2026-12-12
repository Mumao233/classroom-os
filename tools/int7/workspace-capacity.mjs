import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { start, recordingRows, checkRows, choose, release } from './workspace-recordings.mjs';
import { leaveDraft, storedDrafts } from './workspace-recovery.mjs';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const post = (page, path) => page.waitForResponse(r =>
  new URL(r.url()).pathname === '/api/web/v1' + path && r.request().method() === 'POST');

// Each scenario runs in its own disposable profile on the loopback test server.
async function storage(run, act) {
  const origin = new URL(run.page.url()).origin;
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  const cdp = await run.context.newCDPSession(run.page);
  try { return await act(cdp, origin); }
  finally { await cdp.detach(); }
}

// Lower the native quota only after a successful transaction. Never fill or rewrite the stores ourselves.
async function exhaust(run, act) {
  return storage(run, async (cdp, origin) => {
    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
    try {
      const { quota, overrideActive, usage } = await cdp.send('Storage.getUsageAndQuota', { origin });
      assert.equal(overrideActive, true);
      assert.equal(quota, 1);
      run.record({ stage: 'quota', overrideBytes: quota, usageBytes: usage });
      return await act();
    } finally {
      await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    }
  });
}

export async function recordingQuota(run) {
  const { page, expect } = run;
  const recording = await start(run);
  const before = checkRows(run, recording, await recordingRows(page));
  const rows = await exhaust(run, async () => {
    await expect(page.getByRole('alert').filter({ hasText: '录音空间不足，已停止采集。已加密的片段仍保留。' }))
      .toBeVisible({ timeout: 60_000 });
    const retained = await recordingRows(page);
    const count = checkRows(run, recording, retained);
    assert.ok(count >= before, 'Lost a pending chunk on quota failure');
    run.record({ stage: 'quota-stop', beforeQuota: before, retainedChunks: count });
    await run.shot('recording-quota');
    return retained;
  });
  // Even after space returns the source must stay stopped for more than two synthetic chunk periods.
  await wait(2200);
  assert.ok(isDeepStrictEqual(await recordingRows(page), rows), 'Capture continued after a failed write');
  const meta = await run.api('/meta');
  const [stop] = await Promise.all([
    post(page, '/class-sessions/' + run.doc.class_session_id + '/capture/stop'), button(page, '结束课堂').click(),
  ]);
  assert.equal(stop.status(), 200);
  const { last_local_seq, last_sample } = stop.request().postDataJSON();
  assert.equal(last_local_seq, rows.length - 2); // One checkpoint plus zero-based chunk addresses.
  await expect(page.getByTestId('processing-items')).toContainText('已停止新的采集');
  await run.spa('/account/security');
  const submit = await choose(run, '导出未上传片段');
  const stopped = { ...recording, observed: Date.parse(meta.server_time), leaseMs: meta.limits.capture_lease_seconds * 1000 };
  const [download] = await Promise.all([page.waitForEvent('download'), release(run, stopped, submit)]);
  await expect(page.getByText(/已生成 WAV/)).toBeVisible();
  const wav = await readFile(await download.path());
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.length - 44, last_sample * 2);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  const digest = createHash('sha256').update(wav.subarray(44, 44 + recording.first.byte_length)).digest('hex');
  assert.ok(digest === recording.first.sha256, 'Original pending PCM was not recovered');
  assert.ok(isDeepStrictEqual(await recordingRows(page), rows), 'Export must preserve the queue');
  await run.shot('recording-quota-export');
  return { stage: 'complete', stoppedOnQuota: true, originalChunkVerified: true, exportedPcmBytes: wav.length - 44 };
}

export async function draftQuota(run) {
  const { page, expect } = run;
  const survivor = 'TBD-03 synthetic draft queued before quota exhaustion.';
  const next = '模拟'.repeat(50_000);
  run.record({ stage: 'queue-original' });
  await run.unlock('learning');
  await run.unlock('drafts');
  await run.openCachedOffline();
  const editor = page.locator('#personal-body');
  const save = button(page, '加密保存在本设备');
  await page.getByTestId('edit-personal').click();
  await editor.fill(survivor);
  await save.click();
  await expect(page.getByTestId('review-notice')).toContainText('个人稿已加密保存在本设备');
  const original = await storedDrafts(page);
  assert.equal(original.length, 1);
  await page.getByTestId('edit-personal').click();
  await editor.fill(next);
  await exhaust(run, async () => {
    // Chromium may reuse its last positive IndexedDB bucket-space estimate for 30 seconds.
    await wait(32_000);
    await save.click();
    await expect(page.getByRole('alert').filter({ hasText: /没有存入本设备.*空间不足.*草稿仍保留在页面上/ })).toBeVisible();
    await expect(editor).toBeEditable();
    assert.ok(await editor.inputValue() === next, 'Unsaved input changed');
    assert.ok(isDeepStrictEqual(await storedDrafts(page), original), 'Quota failure changed the draft queue');
    run.record({ stage: 'retained', editorRetained: true, retainedDrafts: original.length });
    await run.shot('draft-quota');
    // Detaching the quota CDP session can also restore navigator.onLine.
    // Exercise the offline editor while this session is still attached.
    assert.equal(await page.evaluate(() => navigator.onLine), false);
    await button(page, '收起（保留草稿）').click();
    await page.getByTestId('edit-personal').click();
    assert.ok(await editor.inputValue() === next, 'Unsaved edit lost when reopening the form');
    await button(page, '收起（保留草稿）').click();
  });

  // Prove that the survivor is readable and the failed write was not silently submitted.
  await run.context.setOffline(false);
  await expect(page.getByRole('alert').filter({ hasText: '已重新联网。离线保存的修改仍加密保留在本设备' })).toBeVisible();
  await run.spa('/account/security');
  run.record({ stage: 'submit-original' });
  const [submitted] = await Promise.all([post(page, '/sync/operations'), run.unlock('drafts')]);
  assert.equal(submitted.status(), 200);
  const { operations } = submitted.request().postDataJSON();
  const { receipts } = await submitted.json();
  assert.equal(operations.length, 1);
  assert.equal(receipts.length, 1);
  assert.ok(operations[0].op_id === original[0].operationId && operations[0].payload.body_markdown === survivor);
  assert.ok(receipts[0].op_id === original[0].operationId && receipts[0].status === 'applied');
  await expect.poll(async () => (await storedDrafts(page)).length).toBe(0);
  const versions = await run.api('/review-documents/' + run.doc.id + '/revisions');
  assert.ok(!versions.next_cursor && versions.items.filter(row => row.body_markdown === survivor).length === 1);
  assert.ok(!versions.items.some(row => row.body_markdown === next));
  await run.spa('/review/items/' + run.doc.id);
  await page.getByTestId('edit-personal').click();
  assert.ok(await editor.inputValue() === next, 'Replaying the earlier draft cleared the unsaved edit');
  await run.shot('draft-quota-replayed');
  return { stage: 'complete', originalAppliedOnce: true, failedWriteSubmitted: false };
}

// Do not recreate a deleted DB to inspect it. If the app has reopened it, count both stores.
async function localCounts(page) {
  return page.evaluate(async () => {
    const name = 'classroom-os-trusted-cache';
    if (!(await indexedDB.databases()).some(db => db.name === name)) return [0, 0];
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onupgradeneeded = () => open.transaction.abort();
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const stores = ['records', 'metadata'];
        const tx = db.transaction(stores, 'readonly');
        const counts = stores.map(store => tx.objectStore(store).count());
        tx.oncomplete = () => resolve(counts.map(request => request.result));
        tx.onabort = () => reject(tx.error);
        db.close();
      };
    });
  });
}

export async function clearSite(run) {
  const account = run.session.user.id;
  const body = 'TBD-03 synthetic offline draft in a disposable test profile.';
  const path = '/review-documents/' + run.doc.id + '/revisions';
  const before = await run.api(path);
  assert.ok(!before.next_cursor && before.items.some(row => row.body_markdown === run.seedBody));
  await leaveDraft(run, body);
  const [records, metadata] = await localCounts(run.page);
  assert.ok(records >= 2 && records === metadata, 'Missing learning copy or pending draft');
  run.record({ stage: 'clear-site', recordsBefore: records, versionsBefore: before.items.length });
  await run.shot('site-before-clear');
  await storage(run, (cdp, origin) => cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }));
  assert.deepEqual(await localCounts(run.page), [0, 0]);
  run.record({ stage: 'restart', clearedBeforeRestart: true });
  await run.restart();
  await run.expect(run.page.getByRole('heading', { name: '登录课间' })).toBeVisible();
  assert.deepEqual(await localCounts(run.page), [0, 0]);
  await run.shot('site-cleared');
  run.record({ stage: 'verify-cloud', localRecordsAfter: 0, loginRequired: true });
  await run.signInAgain();
  assert.ok(run.session.user.id === account);
  const after = await run.api(path);
  assert.ok(!after.next_cursor && after.items.length === before.items.length);
  assert.ok(before.items.every(old => after.items.some(row => row.id === old.id && row.body_markdown === old.body_markdown)));
  assert.ok(!after.items.some(row => row.body_markdown === body));
  assert.deepEqual(await localCounts(run.page), [0, 0]);
  await run.spa('/review/items/' + run.doc.id);
  await run.expect(run.page.getByTestId('reader')).toContainText(run.seedBody);
  await run.shot('site-cloud-copy');
  return { stage: 'complete', versionsAfter: after.items.length, cloudUnchanged: true, offlineDraftLost: true };
}
