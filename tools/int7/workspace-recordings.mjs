import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const prefix = '/api/web/v1';
const accountPath = '/account/security';
const button = (host, name) => host.getByRole('button', { name, exact: true });
const response = (page, path) => page.waitForResponse(r =>
  new URL(r.url()).pathname === prefix + path && r.request().method() === 'POST');
const room = run => '/class-sessions/' + run.doc.class_session_id;
const manifest = (run, epoch) => run.api(room(run) + '/audio-manifest?capture_epoch_id=' + epoch);

// Inspect real commits, including the checkpoint, without reading unencrypted audio or obtaining a key.
export async function recordingRows(page) {
  return page.evaluate(async () => {
    const name = 'classroom-os-trusted-cache';
    if (!(await indexedDB.databases()).some(db => db.name === name)) return [];
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction(['records', 'metadata'], 'readonly');
        const records = tx.objectStore('records').getAll(), metadata = tx.objectStore('metadata').getAll();
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => {
          const tagged = row => row.header.scope === 'recording_recovery';
          const payloads = new Map(records.result.filter(tagged).map(row => [row.id, row]));
          const rows = metadata.result.filter(tagged);
          if (payloads.size !== rows.length) { reject(new Error('Recording index diverged from storage')); return; }
          resolve(rows.map(({ header, id }) => {
            const row = payloads.get(id);
            return {
              address: header.objectId, key: header.keyId, device: header.deviceId, owner: header.ownerId,
              encrypted: row?.ciphertext instanceof ArrayBuffer && row.ciphertext.byteLength > 16 &&
                row.nonce instanceof Uint8Array && row.nonce.byteLength === 12 &&
                !('pcm' in row || 'descriptor' in row || 'key_material_b64' in row),
            };
          }));
        };
        db.close();
      };
    });
  });
}

export function checkRows(run, recording, rows) {
  const addresses = rows.map(row => JSON.parse(row.address));
  assert.ok(rows.length >= 2);
  const classroom = run.doc.class_session_id;
  const chunks = addresses.filter(([id]) => id !== 'capture-state').sort((a, b) => a[2] - b[2]);
  assert.deepEqual(addresses.filter(([id]) => id === 'capture-state'), [['capture-state', classroom, recording.epoch]]);
  assert.deepEqual(chunks, chunks.map((_, i) => [classroom, recording.epoch, i]));
  assert.ok(rows.every(row => row.encrypted && row.owner === run.session.user.id &&
    row.device === recording.device && row.key === recording.key));
  return chunks.length;
}

// Let one prepare reach PostgreSQL. For the lost-reply scenario let the PUT reach the object store,
// then withhold its ACK. A retry on this page must not accidentally acknowledge that chunk before reload.
export async function start(run, { persist = true, loseReply = false, cancel = false } = {}) {
  const { page, expect } = run;
  const device = run.session.device_id;
  assert.equal((await run.api('/me/devices')).items.find(item => item.id === device)?.trusted, false);
  await run.spa('/classrooms/' + run.doc.class_session_id + '/live');
  const prep = page.getByTestId('classroom-prep');
  await expect(prep).toContainText('此构建使用合成音频');
  await expect(page.getByTestId('capture-consents')).toBeVisible();
  const optIn = prep.getByLabel(/加密保留本次待传录音/);
  await expect(optIn).toBeVisible();
  await expect(optIn).not.toBeChecked();
  await prep.getByLabel(/我已了解以上用途/).check();
  if (persist) await optIn.check();
  let first, attempted, failure, lost;
  let unlocks = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === prefix + '/me/cache-unlock') unlocks++;
  });
  await page.route(url => url.pathname === prefix + room(run) + '/audio-chunks', route => {
    if (first) return route.abort('failed');
    first = route.request().postDataJSON();
    return route.continue();
  });
  await page.route(/\/audio-chunks\/[0-9a-f-]+\/content$/, async route => {
    try {
      assert.equal(route.request().method(), 'PUT');
      if (loseReply) {
        // Chromium can attach Fetch Metadata after interception. Forward the same-origin PUT
        // exactly once, including the original intent, digest and credentials (as for lost_response).
        const target = new URL(route.request().url());
        assert.equal(target.origin, new URL(page.url()).origin);
        const headers = await route.request().allHeaders();
        const reply = await route.fetch({ headers: { origin: target.origin, 'sec-fetch-site': 'same-origin', ...headers },
          timeout: 10_000, maxRedirects: 0, maxRetries: 0 });
        try {
          assert.equal(reply.status(), 200, 'The original PUT must commit before losing the response. HTTP ' + reply.status());
          lost = await reply.json();
          assert.equal(lost.state, 'durable');
          assert.equal(lost.descriptor.sha256, first.sha256);
        } finally { await reply.dispose(); }
      }
    } catch (error) { failure = error; }
    finally {
      await route.abort('failed');
      attempted = true;
    }
  });
  run.record({ stage: 'acquire' });
  const [acquire] = await Promise.all([response(page, room(run) + '/capture/acquire'), button(prep, '开始采集').click()]);
  assert.equal(acquire.status(), 201);
  assert.equal(acquire.request().postDataJSON().persistent_recovery ?? false, persist);
  const epoch = (await acquire.json()).capture_epoch_id;
  let key;
  if (persist) {
    run.record({ stage: 'authorize' });
    const dialog = page.getByRole('dialog', { name: '本次录音恢复' });
    if (cancel) {
      const [stopped] = await Promise.all([response(page, room(run) + '/capture/stop'), button(dialog, '取消采集').click()]);
      assert.equal(stopped.status(), 200);
      assert.equal(stopped.request().postDataJSON().last_sample, 0);
      assert.equal((await stopped.json()).capture_epoch_id, epoch);
      await expect(dialog).toHaveCount(0);
      assert.equal(unlocks, 0);
      assert.equal(first, undefined);
      assert.deepEqual(await recordingRows(page), []);
      return { stage: 'complete', cancelled: true, unlocks, capturedSamples: 0 };
    }
    await dialog.getByLabel('录音验证密码', { exact: true }).fill(run.password);
    const [released] = await Promise.all([response(page, '/me/cache-unlock'), button(dialog, '验证并开始采集').click()]);
    assert.equal(released.status(), 200);
    const grant = await released.json();
    assert.equal(grant.scope, 'recording_recovery');
    assert.equal(grant.capture_epoch_id, epoch);
    assert.equal(grant.recording_destroy_at, null);
    key = grant.key_id;
  }
  run.record({ stage: 'capture' });
  await expect.poll(() => attempted, { message: 'Synthetic audio did not reach first PUT' }).toBe(true);
  if (failure) throw failure;
  assert.equal(unlocks, Number(persist));
  assert.equal(first.seq, 0);
  assert.equal(first.capture_epoch_id, epoch);
  const result = { device, epoch, key, first, lost };
  const rows = await recordingRows(page);
  if (persist) checkRows(run, result, rows);
  else assert.deepEqual(rows, []);
  run.record({ untrusted: true, separateConsent: persist, firstPutInterrupted: true, lostDurableReply: !!lost });
  return result;
}

// Do not fake time in Chromium or PostgreSQL. Wait out one whole lease from after the old page disappeared,
// including a renewal that might have raced the page close. Only the server clock decides the deadline.
async function reopen(run, refresh, loseReply = false) {
  const recording = await start(run, { loseReply });
  run.record({ stage: 'reopen' });
  if (refresh) {
    run.page.once('dialog', dialog => dialog.accept());
    await run.page.reload();
    await run.expect(run.page.getByTestId('capture-phase')).toBeVisible();
    await run.spa(accountPath);
  } else {
    const sibling = await run.context.newPage();
    try {
      await sibling.goto(accountPath);
      await button(sibling, '退出当前会话').click();
      const dialog = sibling.getByRole('dialog', { name: '离开前检查' });
      await run.expect(dialog).toContainText('另一个标签页还有未保存的编辑或录音任务');
      await run.expect(button(dialog, '保留在锁定恢复区并继续')).toHaveCount(0);
      await button(dialog, '取消操作').click();
      checkRows(run, recording, await recordingRows(sibling));
      run.record({ peerExitBlocked: true });
    } finally { await sibling.close(); }
    await run.closeAndReopen();
  }
  const meta = await run.api('/meta');
  const observed = Date.parse(meta.server_time);
  const leaseMs = meta.limits.capture_lease_seconds * 1000;
  assert.equal(leaseMs, 12_000);
  await run.expect.poll(async () => Date.parse((await run.api('/meta')).server_time),
    { timeout: 30_000, intervals: [2000, 4000, 4000], message: 'Lease did not expire on the server' })
    .toBeGreaterThan(observed + leaseMs);
  const rows = await recordingRows(run.page);
  const count = checkRows(run, recording, rows);
  run.record({ refreshed: refresh, tabReopened: !refresh, retainedChunks: count, leaseMs });
  return { ...recording, rows, count, observed, leaseMs };
}

export async function choose(run, action) {
  const { page, expect } = run;
  run.record({ stage: action });
  const panel = page.getByTestId('recording-recovery');
  await button(panel, '处理录音').click();
  await panel.getByLabel('取回录音的当前密码', { exact: true }).fill(run.password);
  const submit = button(panel, action);
  await expect(submit).toBeDisabled();
  await panel.getByLabel(/我确认处理这次录音/).check();
  return submit;
}

export async function release(run, recording, submit) {
  const { page } = run;
  const history = recording.device !== run.session.device_id;
  const [proof, released] = await Promise.all([response(page, '/auth/reauth'),
    response(page, history ? '/me/cache-recover' : '/me/cache-unlock'), submit.click()]);
  assert.equal(proof.status(), 200);
  assert.equal(proof.request().postDataJSON().operation.purpose, history ? 'recoverCache' : 'unlockCache');
  assert.equal(released.status(), 200);
  const request = released.request().postDataJSON();
  assert.equal(request.device_id, run.session.device_id);
  assert.equal(request.class_session_id, run.doc.class_session_id);
  assert.equal(request.capture_epoch_id, recording.epoch);
  if (history) assert.ok(request.source_device_id === recording.device && request.recovery_confirmed === true);
  const grant = await released.json();
  assert.equal(grant.key_id, recording.key);
  assert.equal(grant.capture_epoch_id, recording.epoch);
  const end = Date.parse(grant.recording_destroy_at) - 7 * 24 * 3600 * 1000;
  assert.ok(Math.abs(end - recording.observed) <= recording.leaseMs + 2000, 'Seven days must run from the lease end');
  run.record({ history, sevenDayLeaseDeadline: true });
}

async function upload(run, recording) {
  const { page, expect } = run;
  const submit = await choose(run, '补传录音');
  const [authorized, first] = await Promise.all([
    response(page, room(run) + '/capture/recovery-authorize'), response(page, room(run) + '/audio-chunks'),
    release(run, recording, submit),
  ]);
  assert.equal(authorized.status(), 200);
  assert.equal((await authorized.json()).asr_authorized, false);
  assert.equal(first.status(), 201);
  assert.deepEqual(first.request().postDataJSON(), recording.first);
  const replay = await first.json();
  if (recording.lost) {
    assert.equal(replay.state, 'durable');
    assert.equal(replay.id, recording.lost.id);
    assert.equal(replay.receipt_id, recording.lost.receipt_id);
  } else assert.equal(replay.state, 'pending');
  await expect(page.getByText(/已确认补传/)).toBeVisible();
  await expect.poll(() => recordingRows(page)).toEqual([]);
  const sealed = await manifest(run, recording.epoch);
  assert.equal(sealed.sealed, true);
  assert.equal(sealed.expected_last_seq, recording.count - 1);
  assert.deepEqual(sealed.missing_ranges, []);
  assert.deepEqual(sealed.durable_ranges, [{ first_seq: 0, last_seq: recording.count - 1 }]);
  run.record({ stage: 'complete', confirmedChunks: recording.count, reusedDurableReceipt: !!recording.lost, remainingLocalRecords: 0 });
}

export async function recordingCancel(run) {
  return start(run, { cancel: true });
}

export async function recordingPeer(run) {
  const recording = await start(run);
  const { page, expect } = run;
  const [stopped] = await Promise.all([response(page, room(run) + '/capture/stop'), button(page, '结束课堂').click()]);
  assert.equal(stopped.status(), 200);
  const processing = page.getByTestId('processing-items');
  const pending = processing.getByText(/本机仍有 \d+ 个音频分片待上传/);
  await expect(processing).toContainText('已停止新的采集');
  await expect(pending).toBeVisible();
  const rows = await recordingRows(page);
  const count = checkRows(run, recording, rows);
  const discard = async tab => {
    const panel = tab.getByTestId('recording-recovery');
    await button(panel, '处理录音').click();
    await button(panel, '放弃本地片段').click();
    const confirm = button(panel, '确认删除本地片段');
    await expect(confirm).toBeDisabled();
    await panel.getByLabel(/我确认处理这次录音/).check();
    await confirm.click();
  };
  // Stop was confirmed. Only the original page's encrypted automatic retry queue is still outstanding.
  const sibling = await run.context.newPage();
  try {
    await sibling.goto(accountPath);
    await discard(sibling);
    await expect(sibling.getByTestId('recording-recovery')).toContainText('其他页面正在处理');
    assert.deepEqual(await recordingRows(sibling), rows);
  } finally { await sibling.close(); }
  await run.spa(accountPath);
  const [reported] = await Promise.all([response(page, '/me/cache-pending'), discard(page)]);
  assert.equal(reported.status(), 200);
  assert.equal(reported.request().postDataJSON().pending_items, 0);
  assert.equal(reported.request().postDataJSON().key_id, recording.key);
  await expect(page.getByText(/已从本浏览器删除本次待传片段/)).toBeVisible();
  assert.deepEqual(await recordingRows(page), []);
  await run.spa('/classrooms/' + run.doc.class_session_id + '/processing');
  await expect(processing).toContainText('已停止新的采集');
  await expect(pending).toHaveCount(0);
  assert.deepEqual((await manifest(run, recording.epoch)).durable_ranges, []);
  return { stage: 'complete', peerDiscardBlocked: true, retainedChunks: count, discardedOnSender: true, reportedPending: 0 };
}

export async function recordingMemory(run) {
  const recording = await start(run, { persist: false });
  await run.closeAndReopen();
  assert.deepEqual(await recordingRows(run.page), []);
  assert.deepEqual((await manifest(run, recording.epoch)).durable_ranges, []);
  await run.expect(run.page.getByTestId('recording-recovery')).toHaveCount(0);
  return { stage: 'complete', noLocalAudio: true };
}

export async function recordingRefresh(run) {
  const recording = await reopen(run, true, true);
  const { page, expect } = run;
  // The interceptors belong only to the live page, not its recovery attempt.
  await page.unrouteAll({ behavior: 'wait' });
  const initial = await manifest(run, recording.epoch);
  assert.deepEqual(initial.durable_ranges, [{ first_seq: 0, last_seq: 0 }]);
  const submit = await choose(run, '导出未上传片段');
  const [download] = await Promise.all([page.waitForEvent('download'), release(run, recording, submit)]);
  await expect(page.getByText(/已生成 WAV/)).toBeVisible();
  const wav = await readFile(await download.path());
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(createHash('sha256').update(wav.subarray(44, 44 + recording.first.byte_length)).digest('hex'), recording.first.sha256);
  assert.deepEqual(await recordingRows(page), recording.rows);
  await run.shot('export-still-pending');
  run.record({ exportedPcmBytes: wav.length - 44, exportPreservedQueue: true });
  await upload(run, recording);
}

export async function recordingRelogin(run) {
  const recording = await reopen(run, false);
  const { page, expect } = run;
  await button(page, '退出当前会话').click();
  const dialog = page.getByRole('dialog', { name: '离开前检查' });
  await expect(dialog).toContainText('录音');
  await run.shot('recording-inventory');
  const [logout] = await Promise.all([response(page, '/auth/logout'), button(dialog, '保留在锁定恢复区并继续').click()]);
  assert.equal(logout.status(), 200);
  await expect(page.getByRole('heading', { name: '登录课间' })).toBeVisible();
  await run.signInAgain();
  assert.notEqual(run.session.device_id, recording.device);
  assert.deepEqual(await recordingRows(page), recording.rows);
  await upload(run, recording);
}

export async function recordingExportDeleted(run) {
  const recording = await reopen(run, true);
  const { page, expect, api } = run;
  const submit = await choose(run, '导出未上传片段');
  const path = prefix + room(run) + '/capture/recording-export';
  let downloads = 0;
  page.on('download', () => { downloads++; });
  // Let the key reach the browser. Pause just the final authority check before it reaches the real server.
  let intercept;
  const intercepted = new Promise(resolve => { intercept = resolve; });
  await page.route(url => url.pathname === path, route => intercept(route), { times: 1 });
  await release(run, recording, submit);
  let timeout;
  const route = await Promise.race([intercepted, new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error('Missing final recording authority check')), 12_000);
  })]).finally(() => clearTimeout(timeout));
  try {
    assert.equal(route.request().method(), 'GET');
    assert.equal(new URL(route.request().url()).searchParams.get('capture_epoch_id'), recording.epoch);
    const preview = await api(room(run) + '/audio-deletion-preview');
    const removed = await api(room(run) + '/audio/delete', {
      confirmation_token: preview.confirmation_token, base_revision: preview.revision,
    }, 202);
    assert.ok(removed.access_revoked_at);
    assert.equal((await api(room(run))).id, run.doc.class_session_id);
  } catch (error) { await route.abort(); throw error; }
  const [denied] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === path), route.continue()]);
  assert.equal(denied.status(), 410);
  await expect(page.getByText(/暂时无法处理录音/)).toBeVisible();
  assert.equal(downloads, 0);
  assert.deepEqual(await recordingRows(page), recording.rows);
  return { stage: 'complete', audioOnlyDeletion: true, classroomReadable: true, finalCheck: denied.status(), downloads };
}

export async function recordingDeleted(run) {
  const recording = await reopen(run, false);
  const { page, expect, api } = run;
  const submit = await choose(run, '补传录音');
  // Delete from a different client after the user selected a row. The cached UI must not admit an upload.
  const preview = await api(room(run) + '/deletion-preview');
  const deletion = await api(room(run) + '/delete', {
    confirmation_token: preview.confirmation_token, base_revision: preview.revision,
  }, 202);
  assert.equal(deletion.scope_id, run.doc.class_session_id);
  assert.ok(deletion.access_revoked_at);
  let attemptedUploads = 0;
  page.on('request', request => {
    if (/\/capture\/recovery-authorize$|\/audio-chunks(?:\/|$)/.test(new URL(request.url()).pathname)) attemptedUploads++;
  });
  const [denied] = await Promise.all([response(page, '/me/cache-unlock'), submit.click()]);
  assert.ok([403, 404, 410].includes(denied.status()), 'Expected key denial after deletion, got ' + denied.status());
  await expect(page.getByText(/暂时无法处理录音/)).toBeVisible();
  assert.equal(attemptedUploads, 0);
  assert.deepEqual(await recordingRows(page), recording.rows);
  return { stage: 'complete', deniedAfterDeletion: denied.status(), attemptedUploads };
}
