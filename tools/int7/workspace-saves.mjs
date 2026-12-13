import assert from 'node:assert/strict';

const prefix = '/api/web/v1';
const submittedMessage = '草稿已解锁。离线保存的修改：1 条已提交。';

export async function readVersions(run) {
  const path = `/review-documents/${run.doc.id}`;
  const [document, list] = await Promise.all([run.api(path), run.api(`${path}/revisions`)]);
  assert.equal(document.id, run.doc.id);
  assert.ok(list.items.length > 0, 'The document must have a seeded revision');
  assert.ok(!list.next_cursor, 'The synthetic document fits on one page');
  return { document, items: list.items };
}

export function verifySingleWrite(before, after, body) {
  const oldIds = new Set(before.items.map(revision => revision.id));
  const newRows = after.items.filter(revision => !oldIds.has(revision.id));
  assert.equal(after.document.revision, before.document.revision + 1);
  assert.equal(after.items.length, before.items.length + 1);
  assert.equal(newRows.length, 1);
  const [saved] = newRows;
  assert.equal(saved.kind, 'personal');
  assert.equal(saved.document_id, before.document.id);
  assert.equal(saved.body_markdown, body);
  assert.equal(after.items.filter(row => row.body_markdown === body).length, 1);
  assert.equal(after.document.latest_personal_revision_id, saved.id);
  return saved.id;
}

async function queueEditor(run) {
  await run.page.getByRole('button', { name: '加密保存在本设备', exact: true }).click();
  await run.expect(run.page.getByTestId('review-notice')).toContainText('个人稿已加密保存在本设备');
}

async function reconnectAndSubmit(run, body, whileLocked) {
  const { page, panel } = run;
  await run.context.setOffline(false);
  await run.expect(page.getByRole('alert').filter({ hasText: '已重新联网。离线保存的修改仍加密保留在本设备' })).toBeVisible();
  if (whileLocked) await whileLocked();
  await run.spa('/account/security');
  await run.expect(panel.getByText('未解锁', { exact: true })).toHaveCount(2);
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === `${prefix}/sync/operations` && r.request().method() === 'POST'),
    run.unlock('drafts'),
  ]);
  assert.equal(response.status(), 200, 'Real sync POST must succeed');
  const { operations } = response.request().postDataJSON();
  assert.equal(operations.length, 1);
  const [operation] = operations;
  assert.equal(operation.object_id, run.doc.id);
  assert.equal(operation.object_type, 'personal_revision');
  assert.equal(operation.payload.body_markdown, body);
  const { receipts } = await response.json();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].op_id, operation.op_id);
  assert.equal(receipts[0].status, 'applied');
  assert.equal(receipts[0].object_id, run.doc.id);
  // The HTTP answer precedes IndexedDB acknowledgement and the final panel summary.
  // The panel clears its password in finally, after both have settled.
  await run.expect(panel.getByLabel('当前密码', { exact: true })).toHaveValue('');
  run.record({ acknowledgedOpId: operation.op_id, receiptStatus: receipts[0].status });
  return operation;
}

export async function offlineSave(run) {
  const before = await readVersions(run);
  await run.unlock('learning');
  await run.unlock('drafts');
  const recordPath = '/classrooms/' + run.doc.class_session_id + '/record';
  const statusOfDraft = run.page.getByTestId('classroom-flows').locator('[data-flow="sync"]');
  const observed = [];
  const expectSync = async expected => {
    await run.expect(statusOfDraft).toHaveAttribute('data-state', expected);
    const actual = await statusOfDraft.getAttribute('data-state');
    assert.equal(actual, expected);
    observed.push(actual);
    run.record({ classroomSync: [...observed] });
  };
  // Warm the real class projection. The encrypted editor works on this classroom's document.
  await run.spa(recordPath);
  await expectSync('synced');
  await run.openCachedOffline();
  await run.shot('offline-copy');
  const body = 'INT-7a synthetic personal draft written from the encrypted copy.';
  await run.page.getByTestId('edit-personal').click();
  const editor = run.page.locator('#personal-body');
  await run.expect(editor).toHaveValue(run.seedBody);
  await editor.fill(body);
  await queueEditor(run);
  await run.shot('offline-copy-queued');
  await run.spa(recordPath);
  await expectSync('local_only');
  await run.expect(statusOfDraft).toContainText('仅本机，未同步');
  await run.shot('classroom-draft-local');

  const operation = await reconnectAndSubmit(run, body, async () => {
    // The application is reachable again, but the user has not yet unlocked the queue for submission.
    const locked = await readVersions(run);
    assert.equal(locked.document.revision, before.document.revision);
    assert.equal(locked.items.length, before.items.length);
    await expectSync('unconfirmed');
    await run.shot('classroom-draft-locked');
  });
  const after = await readVersions(run);
  const revisionId = verifySingleWrite(before, after, body);
  const status = run.panel.getByRole('status').filter({ hasText: /^草稿已解锁。/ });
  await run.expect(status).toBeVisible();
  await run.shot('offline-copy-replay');
  const result = { opId: operation.op_id, revisionId, versionsBefore: before.items.length,
    versionsAfter: after.items.length, panelMessage: await status.innerText() };
  run.record(result);
  assert.equal(result.panelMessage, submittedMessage, 'The panel must count the single acknowledged operation');
  await run.spa(recordPath);
  await expectSync('synced');
  await run.shot('classroom-draft-receipt');
  return result;
}

async function loseOnlineAnswer(run) {
  const { page } = run;
  const url = new URL(`${prefix}/review-documents/${run.doc.id}/personal-revisions`, page.url()).href;
  let committed;
  let handlerError;
  // Forward the exact browser intent once. Only the renderer loses the successful response.
  const drop = async route => {
    let response;
    try {
      // Chromium can add fetch metadata after interception. The loopback server
      // requires it on this forwarded request just as on a normal browser POST.
      const headers = await route.request().allHeaders();
      response = await route.fetch({ headers: { origin: new URL(url).origin, 'sec-fetch-site': 'same-origin', ...headers },
        maxRetries: 0, maxRedirects: 0, timeout: 15_000 });
      assert.equal(response.status(), 201, 'The real online write must commit before its answer is lost');
      committed = await response.json();
    } catch (error) {
      handlerError = error;
    } finally {
      await route.abort('connectionreset');
      await response?.dispose();
    }
  };
  await page.route(url, drop);
  try {
    const [request] = await Promise.all([
      page.waitForEvent('requestfailed', { predicate: r => r.method() === 'POST' && r.url() === url }),
      page.getByRole('button', { name: '保存为个人稿', exact: true }).click(),
    ]);
    if (handlerError) throw handlerError;
    assert.ok(committed?.id, 'Missing committed revision');
    const key = await request.headerValue('idempotency-key');
    assert.ok(key, 'The browser supplied an Idempotency-Key for the online write');
    return { key, payload: request.postDataJSON(), revision: committed };
  } finally {
    await page.unroute(url, drop);
  }
}

export async function lostAnswer(run) {
  const before = await readVersions(run);
  await run.unlock('drafts');
  await run.spa(`/review/items/${run.doc.id}`);
  await run.expect(run.page.getByText(run.seedBody, { exact: true })).toBeVisible();
  const basis = before.document.adopted_revision_id ?? before.document.latest_personal_revision_id;
  // Opening the production editor primes the exact revision grant before the network is cut.
  const [authorized] = await Promise.all([
    run.page.waitForResponse(r => new URL(r.url()).pathname === `${prefix}/review-revisions/${basis}` && r.request().method() === 'GET'),
    run.page.getByTestId('edit-personal').click(),
  ]);
  assert.equal(authorized.status(), 200);
  assert.equal((await authorized.json()).id, basis);
  const body = 'INT-7a synthetic personal draft whose online answer is lost.';
  const editor = run.page.locator('#personal-body');
  await editor.fill(body);
  const online = await loseOnlineAnswer(run);
  await run.context.setOffline(true);
  await run.expect(run.page.getByRole('alert').filter({ hasText: '无法连接服务，草稿仍保留' })).toBeVisible();
  assert.equal(online.revision.body_markdown, body);
  run.record({ onlineKey: online.key, committedRevisionId: online.revision.id });
  await run.expect(editor).toHaveValue(body);
  await run.shot('lost-answer-editor');
  await queueEditor(run);
  await run.shot('lost-answer-queued');

  const replay = await reconnectAndSubmit(run, body);
  assert.equal(replay.op_id, online.key, 'The queue must replay the original online write key');
  assert.deepEqual(replay.payload, online.payload, 'The draft, base, note and body must travel unchanged');
  const after = await readVersions(run);
  const revisionId = verifySingleWrite(before, after, body);
  assert.equal(revisionId, online.revision.id, 'Replay must preserve the revision from the lost answer');
  await run.shot('lost-answer-replay');
  return { onlineKey: online.key, replayOpId: replay.op_id, revisionId,
    versionsBefore: before.items.length, versionsAfter: after.items.length };
}
