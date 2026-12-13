// Browsers for acceptance scripts on the running INT-3 stack: real HTTPS, the production page, synthetic accounts.
import { createHash, createHmac, X509Certificate } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const origin = process.env.INT3_ORIGIN;
const evidence = process.env.INT3_EVIDENCE_DIR;
const { chromium } = await import(pathToFileURL(path.join(process.env.INT3_NODE_MODULES, '@playwright/test/index.mjs')));
export const accounts = JSON.parse(await readFile(process.env.INT3_ACCOUNTS_FILE, 'utf8'));
const cert = new X509Certificate(await readFile(path.join(path.dirname(process.env.INT3_ACCOUNTS_FILE), 'localhost.pem')));
const pin = createHash('sha256').update(cert.publicKey.export({ format: 'der', type: 'spki' })).digest('base64');
const id = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const steps = [], problems = [], started = Date.now();
let browser, first, stage = 'launch';
export const step = name => { stage = name; steps.push(name); };
export const check = (value, message) => { if (!value) throw new Error(message); };

/** A separate profile: no shared cookie, storage or cache. Only this stack may be reached. */
export async function person(label) {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true, locale: 'zh-CN' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const opened = await context.newPage();
  first ??= opened;
  const report = (kind, detail) => problems.push({ person: label, stage, kind, ...detail });
  opened.on('pageerror', error => report('page-error', { name: error.name }));
  opened.on('response', response => {
    const url = new URL(response.url());
    if (response.status() < 400 || opened.expected?.(url, response.status(), response.request())) return;
    const detail = { method: response.request().method(), path: url.pathname.replace(id, '{id}'), status: response.status(),
      ms: Math.round(response.request().timing().responseStart), at: Date.now() - started };
    report('response', detail);
    const entry = problems.at(-1);
    response.json().then(body => { entry.code = body?.error?.code; }, () => { /* The page was left, or it is no error document. */ });
  });
  // A page leaves its own unfinished reads behind when it is left. Anything else that got no answer is a failure.
  opened.on('requestfailed', request => {
    const url = new URL(request.url()), reason = request.failure()?.errorText ?? 'unknown';
    if (reason !== 'net::ERR_ABORTED') report('no-answer', { method: request.method(), path: url.origin === origin ? url.pathname.replace(id, '{id}') : 'another origin', reason });
  });
  opened.setDefaultTimeout(15_000);
  return opened;
}

function totp(seed, at = Date.now()) {
  let bits = '';
  for (const char of seed) bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const hash = createHmac('sha1', key).update(counter).digest();
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export async function login(target, account) {
  // The signed-out page asks who the visitor is, and the server answers 401.
  target.expected = (url, status) => status === 401 && url.pathname.startsWith('/api/web/v1/auth/');
  await target.goto(origin + '/dashboard');
  await target.getByRole('heading', { name: '登录课间', exact: true }).waitFor();
  await target.getByLabel('邮箱', { exact: true }).fill(account.email);
  await target.getByLabel('密码', { exact: true }).fill(account.password);
  await target.getByRole('button', { name: '继续', exact: true }).click();
  if (account.totp_seed) {
    await target.getByRole('heading', { name: '验证登录', exact: true }).waitFor();
    await target.getByLabel('验证器验证码', { exact: true }).fill(totp(account.totp_seed));
    await target.getByRole('button', { name: '验证', exact: true }).click();
  }
  await target.getByTestId('brand').waitFor();
  target.expected = undefined;
}

/** The private objects an address asks for, in its path or as the class it filters by. */
const named = (url, ids) => ids.filter(value => url.pathname.split('/').includes(value) || url.searchParams.get('class_session_id') === value);

/** The account exists only after an invitation, and works only after the mailed link. */
export async function register(target, account) {
  target.expected = (url, status) => status === 401 && url.pathname.startsWith('/api/web/v1/auth/');
  await target.goto(origin + '/');
  await target.getByRole('button', { name: '邀请注册', exact: true }).click();
  await target.getByRole('heading', { name: '使用邀请注册', exact: true }).waitFor();
  await target.getByLabel('邮箱', { exact: true }).fill(account.email);
  await target.getByLabel('密码', { exact: true }).fill(account.password);
  await target.getByLabel('邀请码', { exact: true }).fill(accounts.invitation);
  const accepted = target.waitForResponse(response => response.url().endsWith('/auth/register'));
  await target.getByRole('button', { name: '继续', exact: true }).click();
  check((await accepted).ok(), 'the invitation was refused');
  step('verify-mail');
  let link;
  for (let wait = 0; wait < 60 && !link; wait++) {
    for (const name of (await readdir(process.env.INT3_MAILBOX)).filter(entry => entry.endsWith('.json'))) {
      const mail = JSON.parse(await readFile(path.join(process.env.INT3_MAILBOX, name), 'utf8'));
      if (mail.email === account.email && mail.purpose === 'verify') link = mail.link;
    }
    if (!link) await target.waitForTimeout(1000);
  }
  check(link, 'no verification mail arrived');
  // A changed fragment alone would not load the page again.
  await target.goto('about:blank');
  await target.goto(link);
  await target.getByRole('heading', { name: '验证邮箱', exact: true }).waitFor();
  const verified = target.waitForResponse(response => response.url().endsWith('/auth/verify-email'));
  await target.getByRole('button', { name: '继续', exact: true }).click();
  check((await verified).ok(), 'the mailed link was refused');
}

/** Opens a page from its address and waits until it stops loading, without any error of its own. */
export async function visit(target, address, title) {
  await target.goto(origin + address);
  await target.locator('#main-content h1').first().waitFor();
  await target.waitForLoadState('networkidle');
  const shown = (await target.locator('#main-content h1').first().innerText()).trim();
  check(title === undefined || shown === title, `${address.replace(id, '{id}')} shows another page`);
  check(shown !== '页面不可用' && shown !== '这个页面暂时无法显示', `${address.replace(id, '{id}')} is not available`);
  const alerts = (await target.getByRole('alert').allInnerTexts()).map(text => text.trim()).filter(Boolean);
  if (alerts.length) problems.push({ stage, kind: 'alert', path: address.replace(id, '{id}'), texts: alerts.map(text => text.slice(0, 120)) });
}

/**
 * At these addresses another account is denied every object they name, and neither an answer nor the page holds
 * one of their IDs or `secrets`. A page that hides what it was sent would not be enough.
 */
export async function refused(target, addresses, secrets) {
  const ids = addresses.flatMap(address => address.match(id) ?? []);
  target.expected = (url, status) => [403, 404].includes(status) && named(url, ids).length > 0;
  const denied = new Set();
  let answers = [];
  const watch = response => {
    const url = new URL(response.url());
    if (!url.pathname.startsWith('/api/')) return;
    if (response.status() >= 400) named(url, ids).forEach(value => denied.add(value));
    // A refusal must not describe what it refuses, so its body is read as well.
    if (response.status() === 204) return;
    const answer = response.text().catch(error => { throw new Error(`the body of ${url.pathname.replace(id, '{id}')} could not be read: ${error.message}`); });
    // It is awaited below. Until then a failed read must not end the process without a result.
    answer.catch(() => undefined);
    answers.push(answer);
  };
  for (const address of addresses) {
    // The page before this one may still be reading. Its answers are not those of this address.
    await target.goto('about:blank');
    target.on('response', watch);
    await target.goto(origin + address);
    await target.waitForLoadState('networkidle');
    target.off('response', watch);
    const shown = await target.content(), received = (await Promise.all(answers)).join('\n');
    answers = [];
    check(!secrets.some(text => shown.includes(text)), 'another account read private course data');
    check(![...secrets, ...ids].some(text => received.includes(text)), 'another account was sent private course data');
  }
  check(ids.every(value => denied.has(value)), 'a private object was not refused to another account');
  target.expected = undefined;
}

/** Runs one milestone and writes acceptance.json. Any failed request, page error or alert on the way fails it. */
export async function acceptance(milestone, body) {
  let passed = false;
  try {
    browser = await chromium.launch({ headless: true, args: [
      '--disable-background-networking', '--disable-sync', '--no-first-run', '--ignore-certificate-errors-spki-list=' + pin] });
    await body();
    step('problems');
    check(problems.length === 0, 'pages reported failed requests or errors');
    passed = true;
  } catch (error) {
    process.exitCode = 1;
    problems.push({ stage, kind: 'stopped', name: error.name, message: String(error.message).split('\n')[0].replace(id, '{id}').slice(0, 300) });
    // Every name and account on the page is synthetic. Password fields render as dots.
    await first?.screenshot({ path: path.join(evidence, 'acceptance-first.png') }).catch(() => {});
  } finally {
    await browser?.close();
    await writeFile(path.join(evidence, 'acceptance.json'), JSON.stringify({ milestone, passed, stage, steps, problems }, null, 1) + '\n');
  }
}
