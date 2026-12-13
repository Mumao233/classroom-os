// TBD-03. Invoked only by the VMware fixture with a disposable, verified stable executable.
// Never fall back to Playwright's bundled Chromium or a machine-wide browser/profile.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openWorkspace } from './workspace-session.mjs';
import { passwordReset, draftRestart } from './workspace-reauth.mjs';
import { sharedExit, recoveryExport } from './workspace-recovery.mjs';
import { recordingRelogin } from './workspace-recordings.mjs';
import { draftExpiry } from './workspace-expiry-refusal.mjs';
import { draftQuota, recordingQuota, clearSite } from './workspace-capacity.mjs';

const cases = {
  // The independent reset action expires in ten minutes. Run it before the real browser timers.
  password_reset: passwordReset, draft_restart: draftRestart, recording_relogin: recordingRelogin,
  recovery_export: recoveryExport, shared_exit: sharedExit, draft_expiry: draftExpiry,
  draft_quota: draftQuota, recording_quota: recordingQuota, clear_site: clearSite,
};
const restarts = new Set(['draft_restart', 'recording_relogin', 'clear_site']);
const brands = { chrome: 'Google Chrome', edge: 'Microsoft Edge' };

// Keep operation IDs, server-generated identifiers, messages and input out of the report.
// Never serialize a Playwright exception. It can contain the API request, DOM or credentials.
const summaryFields = new Set([
  'oldSessionBefore', 'oldSessionAfter', 'reset', 'versionsBefore', 'versionsAfter', 'recoveryConfirmed',
  'historicalKeyResolved', 'sameSession', 'sameDevice', 'draftRetainedLocked', 'exportedBytes',
  'unsavedEditRestoredAfterCancel', 'cancelled', 'discardCancelled', 'tabsSignedOut', 'firstDraftRecovered',
  'draftWindowSeconds', 'autoQueued', 'suspended', 'reopenedLearningCopy', 'submittedRevisions',
  'untrusted', 'separateConsent', 'firstPutInterrupted', 'peerExitBlocked', 'retainedChunks', 'leaseMs',
  'history', 'sevenDayLeaseDeadline', 'confirmedChunks', 'remainingLocalRecords', 'overrideBytes', 'usageBytes',
  'beforeQuota', 'stoppedOnQuota', 'originalChunkVerified', 'exportedPcmBytes', 'editorRetained', 'retainedDrafts',
  'originalAppliedOnce', 'failedWriteSubmitted', 'recordsBefore', 'clearedBeforeRestart', 'localRecordsAfter',
  'loginRequired', 'cloudUnchanged', 'offlineDraftLost',
]);
const stages = new Set(['acquire', 'authorize', 'capture', 'reopen', '补传录音', '导出未上传片段', 'quota',
  'quota-stop', 'queue-original', 'retained', 'submit-original', 'clear-site', 'restart', 'verify-cloud', 'complete']);

function summarize(details, facts = {}) {
  if (stages.has(facts.stage)) details.stage = facts.stage;
  for (const [key, value] of Object.entries(facts)) {
    if (summaryFields.has(key) && (typeof value === 'boolean' || Number.isSafeInteger(value))) details[key] = value;
  }
}

function failure(error) {
  const kind = error?.code === 'ERR_ASSERTION' ? 'assertion' : error?.name === 'TimeoutError' ? 'timeout' : 'driver';
  const frame = String(error?.stack).match(/workspace-[a-z-]+\.mjs:\d+:\d+/)?.[0];
  return { kind, frame };
}

async function inspectLaunch(context, page, profile, channel, version, launch) {
  const session = await context.browser().newBrowserCDPSession();
  try {
    const { arguments: args } = await session.send('Browser.getBrowserCommandLine');
    const profiles = args.filter(arg => arg.startsWith('--user-data-dir='));
    assert.equal(profiles.length, 1);
    assert.equal(relative(profile, profiles[0].slice('--user-data-dir='.length)), '');
    launch.profileVerified = true;
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    const pids = processInfo.filter(p => p.type === 'browser').map(p => p.id);
    assert.equal(pids.length, 1);
    assert.ok(Number.isSafeInteger(pids[0]) && pids[0] > 0);
    launch.pid = pids[0];
  } finally {
    await session.detach();
  }

  // Edge may report its underlying Chromium engine via Browser.getVersion.
  // Inspect the brand's full version in a secure context before sending any credentials.
  const response = await page.goto('/api/web/v1/meta');
  assert.equal(response.status(), 200);
  const meta = await response.json();
  assert.equal(meta.features.asr, false);
  assert.equal(meta.features.persistent_recovery, true);
  const brandsSeen = await page.evaluate(async () =>
    (await navigator.userAgentData.getHighEntropyValues(['fullVersionList'])).fullVersionList);
  const actual = brandsSeen.find(item => item.brand === brands[channel]);
  assert.ok(actual);
  launch.brand = brands[channel];
  assert.match(actual.version, /^\d+\.\d+\.\d+\.\d+$/);
  launch.version = actual.version;
  assert.equal(actual.version, version);
}

function stableClient({ chromium, expect, origin, spki, executablePath, channel, version, root, details }) {
  const profile = join(root, 'data');
  let context, page;
  async function start() {
    const launch = {};
    details.launches.push(launch);
    details.stage = 'launch';
    context = await chromium.launchPersistentContext(profile, {
      executablePath, headless: true, chromiumSandbox: true, baseURL: origin, locale: 'zh-CN',
      viewport: { width: 1440, height: 1000 },
      artifactsDir: join(root, 'artifacts'), downloadsPath: join(root, 'downloads'), timeout: 30_000,
      // Browser.getBrowserCommandLine requires this explicit opt-in on current Playwright.
      args: ['--enable-automation', '--no-proxy-server', '--ignore-certificate-errors-spki-list=' + spki,
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    context.setDefaultTimeout(12_000);
    page = context.pages()[0] ?? await context.newPage();
    details.stage = 'identify';
    await inspectLaunch(context, page, profile, channel, version, launch);
  }
  async function close() {
    if (!context) return;
    const browser = context.browser();
    await context.close();
    await expect.poll(() => browser.isConnected()).toBe(false);
    assert.ok(page.isClosed());
    details.launches.at(-1).closed = true;
    context = undefined;
  }
  return {
    start, close,
    get context() { return context; },
    get page() { return page; },
    async restart() {
      const first = details.launches.at(-1);
      details.stage = 'shutdown';
      await close();
      await start();
      assert.notEqual(details.launches.at(-1).pid, first.pid);
      details.sameProfileNewProcess = true;
      details.stage = 'resumed';
    },
  };
}

async function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const { origin, spki, playwrightModule, emails, otherEmail, resetToken, password, output } = JSON.parse(input);
  assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  assert.match(spki, /^[A-Za-z0-9+/]{43}=$/);
  assert.ok(resetToken && password);
  assert.deepEqual(Object.keys(emails).sort(), Object.keys(cases).sort());
  assert.equal(new Set([...Object.values(emails), otherEmail]).size, Object.keys(cases).length + 1);
  for (const email of [...Object.values(emails), otherEmail]) assert.match(email, /^[^@]+@example\.test$/);

  const { INT7_STABLE_CHANNEL: channel, INT7_STABLE_VERSION: version, INT7_COMMIT: commit } = process.env;
  assert.ok(Object.hasOwn(brands, channel));
  assert.match(version, /^\d+\.\d+\.\d+\.\d+$/);
  assert.match(commit, /^[a-f0-9]{40}$/);
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const work = join(repo, 'work', 'pr11b-backend');
  const profiles = await realpath(process.env.INT7_PROFILE_ROOT);
  const binaries = await realpath(process.env.INT7_STABLE_ROOT);
  const executablePath = await realpath(process.env.INT7_STABLE_EXE);
  assert.equal(relative(work, profiles), 'stable-profiles');
  assert.equal(relative(work, binaries), 'stable');
  assert.equal(relative(binaries, executablePath),
    channel === 'chrome' ? join('chrome', 'chrome.exe') : join('edge', version, 'msedge.exe'));
  assert.equal(relative(join(repo, 'web/frontend/node_modules/@playwright/test/index.mjs'), playwrightModule), '');
  assert.ok(relative(join(repo, 'outputs', 'pr11b-backend'), await realpath(output)).split(/[\\/]/)
    .every(segment => /^[a-zA-Z0-9_-]+$/.test(segment)));
  const executableSha256 = createHash('sha256').update(await readFile(executablePath)).digest('hex');
  const report = { passed: false, commit, channel, version, executable: basename(executablePath), executableSha256,
    headless: true, synthetic: true, scenarios: {}, details: {} };
  const save = () => writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  await save();
  // Only masked screenshots and this report are exported. Browser state and downloads stay in the job.
  const tmp = join(profiles, 'tmp');
  await mkdir(tmp);
  process.env.TEMP = process.env.TMP = tmp;
  const { chromium, request, expect: baseExpect } = await import(pathToFileURL(playwrightModule).href);
  const expect = baseExpect.configure({ timeout: 12_000 });
  for (const [name, scenario] of Object.entries(cases)) {
    const directory = join(output, name);
    const root = join(profiles, name);
    const details = report.details[name] = { stage: 'prepare', launches: [] };
    const client = stableClient({ chromium, expect, origin, spki, executablePath, channel, version, root, details });
    const shot = async label => {
      assert.match(label, /^[a-z0-9-]+$/);
      const { page } = client;
      await page.screenshot({ path: join(directory, label + '.png'), fullPage: true, timeout: 8000,
        mask: [page.locator('input:not([type=checkbox]), textarea, [contenteditable=true], code, pre'),
          page.getByText(/@example\.test/)] });
    };
    const record = facts => summarize(details, facts);
    const started = Date.now();
    report.scenarios[name] = false;
    await save();
    try {
      await mkdir(directory);
      await mkdir(root);
      await mkdir(join(root, 'downloads'));
      await mkdir(join(root, 'artifacts'));
      await client.start();
      details.stage = 'setup';
      const run = await openWorkspace({ name, client, origin, request, expect, email: emails[name], otherEmail,
        password, resetToken: name === 'password_reset' ? resetToken : undefined, shot, record,
        trustDevice: !name.startsWith('recording_'), remember: restarts.has(name) });
      details.stage = 'scenario';
      record(await scenario(run));
      assert.equal(details.launches.length, restarts.has(name) ? 2 : 1);
      if (restarts.has(name)) assert.equal(details.sameProfileNewProcess, true);
      details.stage = 'screenshot';
      await shot('final');
      details.stage = 'complete';
      report.scenarios[name] = true;
    } catch (error) {
      details.error = failure(error);
      if (client.page && !client.page.isClosed()) await shot('failure').catch(() => {});
    } finally {
      try { await client.close(); }
      catch (error) {
        details.closeError = failure(error);
        report.scenarios[name] = false;
      }
      details.elapsedMs = Date.now() - started;
      await save();
    }
  }
  report.passed = Object.keys(cases).every(name => report.scenarios[name] === true);
  await save();
  if (!report.passed) process.exitCode = 1;
}

main().catch(error => {
  process.stderr.write(JSON.stringify(failure(error)) + '\n');
  process.exitCode = 1;
});
