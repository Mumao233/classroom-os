import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openWorkspace, accountDeletion } from './workspace-session.mjs';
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
      const client = {
        context,
        get page() { return page; },
        async restart() {
          await page.close();
          page = await context.newPage();
        },
      };
      const run = await openWorkspace({ name, client, origin, request, expect, email: recorder ?? email,
        otherEmail, password, shot, record: facts => Object.assign(details, facts),
        trustDevice: !recorder && name !== 'account_deletion' });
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
