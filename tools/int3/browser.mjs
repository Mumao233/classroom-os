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
let browser, version, stage = 'launch', passed = false;
try {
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
  await page.reload();
  await page.getByRole('heading', { name: student.email, exact: true }).waitFor();
  const owner = await page.evaluate(async () => {
    const response = await fetch('/api/web/v1/auth/session', { cache: 'no-store' });
    return response.ok ? (await response.json()).user.id : null;
  });
  const cookie = (await context.cookies()).find(item => item.name === '__Host-classroom_session');
  if (owner !== student.id || !cookie?.httpOnly || !cookie?.secure || pageError) throw new Error();
  stage = 'logout';
  await page.getByRole('button', { name: '退出当前会话', exact: true }).click();
  await page.getByRole('heading', { name: '登录课间', exact: true }).waitFor();
  passed = true;
} catch {
  process.exitCode = 1;
} finally {
  await browser?.close();
  await writeFile(path.join(process.env.INT3_EVIDENCE_DIR, 'browser.json'), JSON.stringify({ passed, stage, chromium: version, node: process.versions.node }) + '\n');
}
