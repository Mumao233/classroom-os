import assert from 'node:assert/strict';

const account = '/account/security';

export async function draftExpiry(run) {
  const { page, context, doc, seedBody, expect, setWindow, unlock, spa, shot, api, panel } = run;
  // Only the draft grant gets the short lifetime. Learning opens later with its
  // regular lease, and both use the server deadline and real browser timers.
  await setWindow(45);
  try {
    await unlock('drafts');
  } finally {
    await setWindow(1800);
  }
  await unlock('learning');
  await run.openCachedOffline();
  const draftBody = `Synthetic draft queued by expiry ${doc.id}`;
  const editor = page.getByTestId('edit-personal');
  const body = page.locator('#personal-body');
  await editor.click();
  await body.fill(draftBody);
  await expect(page.getByRole('button', { name: '加密保存在本设备' })).toBeEnabled();

  // Nobody clicks Save. The warning is emitted by the drafts timer; the
  // reader's handler must enqueue the edited text and then close the form.
  const warning = page.getByRole('status').filter({ hasText: '草稿的离线使用即将到期' });
  await warning.waitFor({ timeout: 50_000 });
  const warningText = await warning.innerText();
  const queued = page.getByTestId('review-notice');
  await expect(queued).toContainText('个人稿已加密保存在本设备');
  await expect(body).toHaveCount(0);
  await shot('expiry-auto-queued');

  const expired = page.getByRole('alert').filter({ hasText: '草稿的离线使用已到期' });
  await expired.waitFor({ timeout: 50_000 });
  await expect(page.getByTestId('editor-suspended')).toBeVisible();
  await expect(editor).toBeDisabled();
  await shot('expiry-suspended');
  // Decrypt the learning copy again after leaving the reader. The previous
  // render alone would not prove that the surviving key can still read it.
  await spa(account);
  await expect(panel.getByRole('listitem').filter({ hasText: /^草稿：/ })).toContainText('未解锁');
  await expect(panel.getByRole('listitem').filter({ hasText: /^学习缓存：/ })).toContainText('已解锁');
  await spa(`/review/items/${doc.id}`);
  await expect(page.getByTestId('offline-copy')).toBeVisible();
  await expect(page.getByText(seedBody, { exact: true })).toBeVisible();
  await shot('expiry-learning-readable');

  // Verify that the automatic save survives expiry and yields this exact
  // revision when the user next unlocks drafts from the account panel.
  await context.setOffline(false);
  await spa(account);
  const [replay] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/web/v1/sync/operations'
      && response.request().method() === 'POST'),
    unlock('drafts'),
  ]);
  assert.equal(replay.status(), 200);
  const { operations } = replay.request().postDataJSON();
  assert.equal(operations.length, 1);
  const [operation] = operations;
  assert.equal(operation.object_id, doc.id);
  assert.equal(operation.object_type, 'personal_revision');
  assert.equal(operation.payload.body_markdown, draftBody);
  const { receipts } = await replay.json();
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].status, 'applied');
  assert.equal(receipts[0].object_id, doc.id);
  assert.equal(receipts[0].op_id, operation.op_id);
  const revisions = await api(`/review-documents/${doc.id}/revisions`);
  const matched = revisions.items.filter(item => item.body_markdown === draftBody);
  assert.ok(!revisions.next_cursor);
  assert.equal(matched.length, 1, 'expected the auto-queued body in one server revision');
  assert.equal(matched[0].kind, 'personal');
  assert.equal(matched[0].document_id, doc.id);
  return { draftWindowSeconds: 45, warning: warningText, autoQueued: true,
    suspended: true, reopenedLearningCopy: true, appliedOperationId: receipts[0].op_id,
    submittedRevisions: matched.length, revisionId: matched[0].id };
}

export async function refusal(run) {
  const { page, context, doc, seedBody, expect, unlock, api, spa, shot, panel } = run;
  await unlock('learning');
  await run.openCachedOffline();
  await shot('refusal-readable-before-deletion');
  await spa(account);
  const learning = panel.getByRole('listitem').filter({ hasText: /^学习缓存：/ });
  await expect(learning).toContainText('已解锁');
  const room = `/class-sessions/${doc.class_session_id}`;
  const preview = await api(`${room}/deletion-preview`);
  assert.equal(preview.scope_id, doc.class_session_id);
  const deletion = await api(`${room}/delete`, {
    confirmation_token: preview.confirmation_token,
    base_revision: preview.revision,
  }, 202);
  assert.equal(deletion.scope_id, doc.class_session_id);
  assert.equal(deletion.scope_type, 'class_session');
  assert.ok(deletion.access_revoked_at);

  // Keep Chromium disconnected (no 'online' event that could clear the key).
  // Forward only its exact document GET to the real service. The workspace
  // sees its actual refusal while probes and change polling are still offline.
  const resource = `/api/web/v1/review-documents/${doc.id}`;
  const authoritative = await context.request.get(resource);
  assert.ok([403, 404, 410].includes(authoritative.status()), 'expected access to be revoked in the formal service');
  const expectedCode = (await authoritative.json()).error.code;
  const documentUrl = url => url.pathname === resource;
  const appear = await page.evaluateHandle(() => {
    const marker = '[data-testid="offline-copy"]';
    let observer;
    let inserted = false;
    return {
      watch() {
        if (observer) return;
        observer = new MutationObserver(records => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node.nodeType === Node.ELEMENT_NODE && (node.matches(marker) || node.querySelector(marker))) inserted = true;
            }
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
      },
      stop() { observer?.disconnect(); return inserted; },
    };
  });
  let forwardingError;
  const forward = async route => {
    try {
      const reply = await route.fetch({ timeout: 10_000, maxRedirects: 0, maxRetries: 0 });
      try {
        await appear.evaluate(watcher => watcher.watch());
        await route.fulfill({ response: reply });
      } finally {
        await reply.dispose();
      }
    } catch (error) {
      // A network/TLS failure must settle the intercepted request too. Keep
      // the original failure for the report even if the page has since closed.
      forwardingError ??= error;
      await route.abort('failed').catch(() => {});
    }
  };
  await page.route(documentUrl, forward);
  try {
    const [response] = await Promise.all([
      page.waitForResponse(result => documentUrl(new URL(result.url())) && result.request().method() === 'GET'),
      spa(`/review/items/${doc.id}`),
    ]);
    assert.equal(response.status(), authoritative.status(), 'the reader must receive the same denial as this session');
    const code = (await response.json()).error.code;
    assert.equal(code, expectedCode);
    const denial = {
      FORBIDDEN: '当前账号无权执行此操作。',
      NOT_FOUND: '内容不存在或已被删除。',
      GONE: '内容已被删除。',
    }[code];
    assert.ok(denial, `unexpected refusal code ${code}`);
    await expect(page.getByRole('main').getByRole('alert')).toContainText(denial);
    await expect(page.getByTestId('offline-copy')).toHaveCount(0);
    await expect(page.getByText(seedBody, { exact: true })).toHaveCount(0);
    await shot('refusal-denied');
    assert.equal(await appear.evaluate(watcher => watcher.stop()), false, 'offline copy reappeared after refusal');
    // The forwarded answer showed the service reachable again. As on reconnecting, that closed every window.
    await spa(account);
    await expect(learning).toContainText('未解锁');
    // Stable reachability: online throughout and learning unlocked, so the refusal alone must keep the copy away.
    await context.setOffline(false);
    await unlock('learning');
    await spa(`/review/items/${doc.id}`);
    await expect(page.getByRole('main').getByRole('alert')).toContainText(denial);
    await expect(page.getByTestId('offline-copy')).toHaveCount(0);
    await expect(page.getByText(seedBody, { exact: true })).toHaveCount(0);
    await shot('refusal-online-denied');
    await spa(account);
    await expect(learning).toContainText('已解锁');
    // Only this page learns the classroom refusal. The other tab stays offline, with an
    // independent draft window, so neither a poll nor a reconnect can explain its lock.
    const peer = await context.newPage();
    try {
      await peer.goto(account);
      const peerPanel = peer.locator('section').filter({ has: peer.getByRole('heading', { name: '离线使用', exact: true }) });
      await peerPanel.getByLabel('当前密码', { exact: true }).fill(run.password);
      await peerPanel.getByRole('button', { name: '解锁草稿', exact: true }).click();
      const drafts = peerPanel.getByRole('listitem').filter({ hasText: /^草稿：/ });
      await expect(drafts).toContainText('已解锁');
      await context.setOffline(true);
      const offline = () => peer.evaluate(async () => {
        try { await fetch('/api/web/v1/meta', { cache: 'no-store' }); return false; }
        catch { return true; }
      });
      assert.ok(await offline());
      await expect(drafts).toContainText('已解锁');
      const classPath = '/api/web/v1' + room;
      await page.route(url => url.pathname === classPath, forward);
      const [denied] = await Promise.all([
        page.waitForResponse(result => new URL(result.url()).pathname === classPath && result.request().method() === 'GET'),
        spa('/classrooms/' + doc.class_session_id + '/live'),
      ]);
      assert.ok([403, 404, 410].includes(denied.status()));
      await expect(drafts).toContainText('未解锁');
      await expect(peer.getByText(/内容访问权限有变化/)).toBeVisible();
      assert.ok(await offline());
      run.record({ peerDraftLockedWhileOffline: true, classDenial: denied.status() });
    } finally { await peer.close(); }
    return { cachedBeforeDeletion: true, classSessionId: deletion.scope_id, deletionId: deletion.id,
      responseStatus: response.status(), errorCode: code, offlineCopyAfterRefusal: false,
      learningLockedByReconnect: true, onlineRefusalHidCopy: true, learningStillUnlocked: true };
  } finally {
    // This scenario owns its page and all its routes. Drain in-flight handlers
    // before releasing their DOM handle or handing off to the next scenario.
    await page.unrouteAll({ behavior: 'wait' });
    await appear.dispose();
    if (forwardingError) throw forwardingError;
  }
}
