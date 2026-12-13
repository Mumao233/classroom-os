// Guest-only INT-3 acceptance script. Needs the standard synthetic, freshly
// provisioned instance. No live service, user data or microphone is used.
import { createHash } from 'node:crypto';
import { readFile, writeFile, cp, mkdtemp, copyFile, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const work = join(root, 'work/int3');
const modules = process.env.INT3_NODE_MODULES, evidence = process.env.INT3_EVIDENCE_DIR;
const job = process.env.INT3_JOB_ID;
const sameLocation = async (p, expected) =>
  !!p && (await realpath(p)).toLowerCase() === (await realpath(expected)).toLowerCase();
if (process.platform !== 'win32' || process.env.VITE_CAPTURE_SOURCE !== 'synthetic' ||
    !/^int3-\d{8}T\d{6}Z-[a-f0-9]{8}$/.test(job) ||
    !/^https:\/\/127\.0\.0\.1:\d+$/.test(process.env.INT3_ORIGIN) ||
    !await sameLocation(modules, join(work, 'node_modules')) ||
    !await sameLocation(evidence, join(root, 'outputs/int3', job)) ||
    !await sameLocation(process.env.INT3_ACCOUNTS_FILE, join(work, 'guest/accounts.json'))) {
  throw new Error('INT-3 synthetic guest required');
}
const { acceptance, accounts, check, login, origin, person, step, visit } = await import('../int4/stack.mjs');

async function buildCases() {
  const { build, normalizePath } = await import(pathToFileURL(join(modules, 'vite/dist/node/index.js')).href);
  // The guest can see one directory through both a substituted drive and
  // its physical path. The driver and the ledger must share ApiClientError.
  const dir = await realpath(await mkdtemp(join(work, 'k7-')));
  const entry = join(dir, 'src/features/k7-entry.mjs');
  const client = normalizePath(join(dir, 'src/api/client.ts'));
  // Build in an owned subdirectory so resolution uses INT-3's existing dependency copy.
  await cp(join(root, 'web/frontend/src'), join(dir, 'src'), { recursive: true });
  await copyFile(join(root, 'web/frontend/tsconfig.json'), join(dir, 'tsconfig.json'));
  await copyFile(join(here, 'k7-ledger.mjs'), entry);
  const builds = await build({ configFile: false, root: dir, mode: 'production', envFile: false,
    plugins: [{ name: 'k7-shared-client', enforce: 'pre', resolveId(id, importer) {
      if (id !== '../api/client' || !importer) return null;
      const resolved = normalizePath(resolve(dirname(importer), id + '.ts'));
      return resolved.toLowerCase() === client.toLowerCase() ? client : null;
    } }],
    logLevel: 'error', publicDir: false, cacheDir: join(dir, '.vite'),
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: { write: false, minify: false,
      lib: { entry, formats: ['iife'], name: 'K7', fileName: 'k7' } },
  });
  const modulesOut = [builds].flat().flatMap(b => b.output).filter(o => o.type === 'chunk');
  check(modulesOut.length === 1, 'one isolated case bundle required');
  const included = Object.keys(modulesOut[0].modules).map(id => normalizePath(id).split('?')[0].toLowerCase());
  environment.clientModules = included.filter(id => id.endsWith('/src/api/client.ts')).length;
  check(environment.clientModules === 1, 'expected one shared API client module');
  return modulesOut[0].code;
}

async function formalTranscript(page) {
  // INT-6's simulated provider finalizes a sentence on pause. This uses only the
  // speech component; neither a question nor a summary request is submitted.
  const timeout = { timeout: 60000 };
  await visit(page, '/classrooms?course=' + accounts.course_id, '课堂');
  await page.getByLabel('课堂标题', { exact: true }).fill('K7 合成课堂 ' + Date.now().toString(36));
  await page.getByRole('button', { name: '创建并进入准备', exact: true }).click();
  await page.waitForURL(/\/classrooms\/[0-9a-f-]{36}\/live/);
  const id = new URL(page.url()).pathname.split('/')[2];
  await page.getByTestId('capture-consents').waitFor();
  await page.getByLabel(/我已了解以上用途/).check();
  await page.getByRole('button', { name: '开始采集', exact: true }).click();
  const timeline = page.getByTestId('transcript-timeline');
  await timeline.locator('li[data-status="partial"]').first().waitFor(timeout);
  await page.waitForTimeout(5000); // Same input duration as INT-6.
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await timeline.locator('li[data-status="final"]').filter({ hasText: '合成课堂字幕。' }).first().waitFor(timeout);
  await page.getByRole('button', { name: '结束课堂', exact: true }).click();
  await page.waitForURL(/\/processing$/);
  await page.getByTestId('leave-safe').waitFor(timeout);
  await page.waitForFunction(async room => {
    const response = await fetch('/api/web/v1/class-sessions/' + room, { cache: 'no-store' });
    return response.ok && (await response.json()).flows.asr === 'succeeded';
  }, id, { ...timeout, polling: 1000 });
  return id;
}

const details = {};
const environment = { capture: 'synthetic' };
const names = ['archiveRace', 'postPreviewBulk', 'postPreviewSingle', 'moveChain',
  'cancelledRead', 'forbidden', 'transcriptEvidence'];
// R6 is a separate entrypoint, never inferred from a failed response.
const r6 = await sameLocation(process.argv[1], join(here, 'k7-r6.mjs'));
const bulkCases = ['postPreviewBulk', 'moveChain'];
const refusals = {};
await acceptance(r6 ? 'K7-R6' : 'K7', async () => {
  step('bundle');
  const source = await buildCases();
  environment.bundleSha256 = createHash('sha256').update(source).digest('hex');
  step('student');
  const page = await person('k7');
  environment.chromium = page.context().browser().version();
  await login(page, accounts.student);
  for (const name of names) {
    step(name);
    let forbiddenProbes = 0;
    const expectRefusal = r6 && bulkCases.includes(name);
    let deleteRequests = 0, courseRefusals = 0;
    const countDelete = request => {
      const url = new URL(request.url());
      if (url.origin === origin && request.method() === 'POST' && url.pathname.endsWith('/delete')) deleteRequests++;
    };
    let guardStatus;
    let phase = 'transcript-fixture';
    const detail = /^\/api\/web\/v1\/class-sessions\/[0-9a-f-]{36}$/;
    const allowedFailure = (url, status) => {
      if (url.origin !== origin) return false;
      if (detail.test(url.pathname)) {
        return (name === 'forbidden' && status === 403) ||
          (['archiveRace', 'cancelledRead', 'moveChain', 'transcriptEvidence'].includes(name) && [404, 410].includes(status));
      }
      if (/^\/api\/web\/v1\/courses\/[0-9a-f-]{36}\/delete$/.test(url.pathname)) {
        if (expectRefusal && status === 503) courseRefusals++;
        return bulkCases.includes(name) && status === 503;
      }
      return /^\/api\/web\/v1\/semesters\/[0-9a-f-]{36}\/delete$/.test(url.pathname) &&
        ['archiveRace', 'postPreviewBulk', 'postPreviewSingle'].includes(name) && [409, 422].includes(status);
    };
    const target = url => url.origin === origin && detail.test(url.pathname);
    const refuseOrigin = async route => {
      // Chromium can discard overrides of its own Origin header. Fetch this
      // one GET via Playwright's request context and relay the real guard
      // response untouched. Never follow a redirect or supply a synthetic 403.
      const req = route.request();
      if (req.method() !== 'GET') return route.fallback();
      forbiddenProbes++;
      const response = await route.fetch({
        headers: { ...req.headers(), origin: 'https://127.0.0.1:1' }, maxRedirects: 0,
      });
      guardStatus = response.status();
      return route.fulfill({ response });
    };
    try {
      let lesson;
      if (name === 'transcriptEvidence') lesson = await formalTranscript(page);
      // Isolate the ledger from application polling, event invalidations and old
      // UI queries while retaining the browser's actual same-origin login.
      phase = 'isolate';
      const meta = await page.goto(origin + '/api/web/v1/meta');
      check(meta.status() === 200, 'meta');
      page.expected = allowedFailure;
      if (expectRefusal) page.on('request', countDelete);
      if (name === 'forbidden') await page.route(target, refuseOrigin);
      phase = 'bundle-load';
      await page.evaluate(source + '\n;globalThis.k7Verify = K7.verify;void 0;');
      phase = 'browser-execution';
      details[name] = await page.evaluate(([kind, id]) => globalThis.k7Verify(kind, id), [name, lesson]);
      if (expectRefusal) {
        const { outcome, facts } = details[name];
        const stopped = name === 'postPreviewBulk'
          ? facts.bulk === true && facts.listed === true && facts.moved === false && facts.rejected === false
          : facts.moves === 0 && facts.checked === false;
        refusals[name] = { deleteRequests, courseRefusals, passed: outcome === 'blocked' &&
          stopped && deleteRequests === 1 && courseRefusals === 1 &&
          facts.http === 503 && facts.code === 'SERVICE_DISABLED' && facts.disabled === true &&
          facts.parentUnchanged === true && facts.catalogUnchanged === true && facts.revoked === false };
      }
      if (name === 'forbidden') {
        phase = 'forbidden-probe-count';
        details[name].facts.probes = forbiddenProbes;
        details[name].facts.guardStatus = guardStatus;
        check(forbiddenProbes === 1, 'only one classroom origin probe expected');
        check(guardStatus === 403, 'classroom origin guard did not refuse the request');
      }
    } catch {
      details[name] = { outcome: 'error', facts: { stage: phase, guardStatus } };
    } finally {
      if (name === 'forbidden') await page.unroute(target, refuseOrigin);
      if (expectRefusal) page.off('request', countDelete);
      page.expected = undefined;
    }
  }
  step('results');
  if (r6) {
    check(bulkCases.every(name => refusals[name]?.passed === true), 'R6 must refuse each first bulk move without mutations');
    check(names.filter(name => !bulkCases.includes(name)).every(name => details[name]?.outcome === 'passed'),
      'K7 has failed, blocked or incomplete supported cases');
  } else {
    check(names.every(name => details[name]?.outcome === 'passed'), 'K7 has failed, blocked or incomplete cases');
  }
});

// The standard INT-3 evidence ZIP already includes acceptance.json. Keep the
// original status/errors and add per-case facts without exception text or bodies.
const reportPath = join(evidence, 'acceptance.json');
const report = JSON.parse(await readFile(reportPath, 'utf8'));
report.cases = details;
if (r6) report.r6 = { policy: 'PR-04b R6', refusals, requiredBeforeEnablement: bulkCases };
report.environment = environment;
await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
