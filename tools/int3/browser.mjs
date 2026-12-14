// A real, isolated Chromium profile uses only this guest's public TLS key.
import { createHash, X509Certificate } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.INT3_ORIGIN;
const { chromium } = await import(pathToFileURL(path.join(process.env.INT3_NODE_MODULES, '@playwright/test/index.mjs')));
const cert = new X509Certificate(await readFile(process.argv[2]));
const pin = createHash('sha256').update(cert.publicKey.export({ format: 'der', type: 'spki' })).digest('base64');
const { student } = JSON.parse(await readFile(process.env.INT3_ACCOUNTS_FILE, 'utf8'));
const slots = process.argv[3];
// PR-12c only, in the isolated Windows TEST instance. WebSocketAdmission holds an
// exclusive byte lock in this file through the server handler's finally block.
// Read only. A client-side close alone does not prove that the last poll returned.
async function idle() {
  try {
    const data = await readFile(slots);
    return data.length === 64 && data.every(byte => byte === 0);
  } catch { return false; }
}
async function waitFor(probe) {
  const deadline = performance.now() + 8000;
  do {
    if (await probe()) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (performance.now() < deadline);
  return false;
}
const logout = { active: false, drained: false, status: null, session: null };
let browser, version, stage = 'launch', passed = false;
try {
  if (slots && (process.platform !== 'win32' || !(await waitFor(idle)))) throw new Error();
  browser = await chromium.launch({ headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--no-first-run', '--ignore-certificate-errors-spki-list=' + pin,
  ] });
  version = browser.version();
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  let pageError = false;
  page.on('pageerror', () => { pageError = true; });
  stage = 'production-login-form';
  await page.goto(origin + '/account/security');
  await page.getByRole('heading', { name: '登录课间', exact: true }).waitFor();
  await page.getByLabel('邮箱', { exact: true }).fill(student.email);
  await page.getByLabel('密码', { exact: true }).fill(student.password);
  stage = 'login';
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await page.getByRole('heading', { name: student.email, exact: true }).waitFor();
  stage = 'authenticated-refresh';
  let events;
  if (slots) {
    const endpoint = new URL('/api/web/v1/ws/events', origin);
    endpoint.protocol = 'wss:';
    page.on('websocket', socket => {
      if (socket.url() === endpoint.href) socket.once('framesent', () => { events = socket; });
    });
  }
  await page.reload();
  await page.getByRole('heading', { name: student.email, exact: true }).waitFor();
  const owner = await page.evaluate(async () => {
    const response = await fetch('/api/web/v1/auth/session', { cache: 'no-store' });
    return response.ok ? (await response.json()).user.id : null;
  });
  const cookie = (await context.cookies()).find(item => item.name === '__Host-classroom_session');
  if (owner !== student.id || !cookie?.httpOnly || !cookie?.secure || pageError) throw new Error();
  const exit = page.getByRole('button', { name: '退出当前会话', exact: true });
  if (slots) {
    stage = 'event-connection';
    logout.active = await waitFor(async () => events && !events.isClosed() && !(await idle()));
    if (!logout.active) throw new Error();
    const target = origin + '/api/web/v1/auth/logout';
    // The application itself must close the socket. Hold only the probe's
    // outgoing POST, never change its contents or synthesize a response.
    await page.route(target, async route => {
      logout.drained = await waitFor(() => events.isClosed() && idle());
      await route.continue();
    }, { times: 1 });
    // The login heading can render while session discovery is still in progress.
    // Bind the first new main-frame session request after the successful POST.
    let probe;
    const mark = response => {
      const request = response.request();
      if (logout.status === null && response.url() === target && request.method() === 'POST'
          && request.frame() === page.mainFrame()) logout.status = response.status();
    };
    const bind = request => {
      if (logout.status === 200 && !probe && request.url() === origin + '/api/web/v1/auth/session'
          && request.method() === 'GET' && request.frame() === page.mainFrame()) probe = request;
    };
    stage = 'logout';
    page.on('response', mark);
    page.on('request', bind);
    try {
      const [session] = await Promise.all([
        page.waitForResponse(response => response.request() === probe), exit.click(),
      ]);
      logout.session = session.status();
      if (logout.session !== 401 || (await session.json()).error?.code !== 'UNAUTHENTICATED') throw new Error();
      await page.getByLabel('邮箱', { exact: true }).waitFor();
      await page.getByRole('button', { name: '继续', exact: true }).waitFor();
    } finally {
      page.off('request', bind);
      page.off('response', mark);
    }
  } else {
    stage = 'logout';
    await exit.click();
  }
  await page.getByRole('heading', { name: '登录课间', exact: true }).waitFor();
  if (pageError || (slots && (!logout.drained || logout.status !== 200 || logout.session !== 401))) throw new Error();
  passed = true;
} catch {
  process.exitCode = 1;
} finally {
  await browser?.close();
  await writeFile(path.join(process.env.INT3_EVIDENCE_DIR, 'browser.json'), JSON.stringify({
    passed, stage, chromium: version, node: process.versions.node, logout: slots ? logout : undefined,
  }) + '\n');
}
