// Explicit VMware synthetic check. Never pass through a remote host, real device or provider.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const cfg = JSON.parse(input);
assert.match(cfg.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
assert.match(cfg.email, /^[a-f0-9]+@example\.test$/);
const { chromium, expect } = await import(pathToFileURL(cfg.playwrightModule).href);
const report = { commit: cfg.commit, stage: 'launch', synthetic: true, passed: false, errors: [], calls: [] };
const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + cfg.spki] });
try {
  report.chromium = browser.version();
  const context = await browser.newContext({ baseURL: cfg.origin, locale: 'zh-CN', serviceWorkers: 'block',
    viewport: { width: 1440, height: 940 } });
  const page = await context.newPage();
  const api = '/api/web/v1';
  const button = name => page.getByRole('button', { name, exact: true });
  const field = name => page.getByLabel(name, { exact: true });
  const snap = name => page.screenshot({ path: join(cfg.output, name + '.png'), fullPage: true });
  page.setDefaultTimeout(12000);
  page.on('pageerror', () => report.errors.push('page'));
  const reads = ['/auth/csrf', '/auth/session', '/me', '/courses', '/class-sessions', '/review-documents'];
  const posts = ['/auth/login', '/auth/login/mfa', '/ws-tickets', '/auth/logout'];
  const url = path => cfg.origin + api + path;
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (!path.startsWith(api)) return;
    const relative = path.slice(api.length);
    const method = response.request().method();
    if (!(method === 'GET' ? reads : method === 'POST' ? posts : []).includes(relative)) {
      report.errors.push('unexpected route');
      return;
    }
    report.calls.push([method, relative, response.status()]);
    if (!response.ok() && !(response.status() === 401 && relative === '/auth/session')) report.errors.push(relative);
  });
  await context.route('**/*', async route => {
    if (new URL(route.request().url()).origin !== cfg.origin) {
      report.errors.push('foreign request');
      return route.abort();
    }
    await route.continue();
  });
  let sent = false;
  page.on('websocket', ws => {
    if (ws.url() !== url('/ws/events').replace('https:', 'wss:')) report.errors.push('unexpected socket');
    ws.on('framesent', () => { sent = true; });
    ws.on('socketerror', () => report.errors.push('socket'));
  });
  report.stage = 'login';
  const start = await page.goto('/admin');
  assert.equal(start.status(), 200);
  assert.ok(start.headers()['permissions-policy'].includes('microphone=()'));
  await expect(field('邮箱')).toBeVisible();
  await expect(page).toHaveURL(cfg.origin + '/');
  await expect(button('邀请注册')).toHaveCount(0);
  await snap('login');
  await field('邮箱').fill(cfg.email);
  await field('密码').fill(cfg.password);
  await button('继续').click();
  report.stage = 'totp';
  await expect(field('验证器验证码')).toBeVisible();
  await expect(page.getByTestId('owner-learning')).toHaveCount(0);
  await expect(page.getByText('使用恢复码', { exact: true })).toHaveCount(0);
  await field('验证器验证码').fill(cfg.code);
  await button('验证').click();
  report.stage = 'learning';
  const view = page.getByTestId('owner-learning');
  await expect(view).toBeVisible();
  for (const text of ['还没有课程记录', '暂无课堂记录', '暂无复习资料']) await expect(view).toContainText(text);
  await expect(page.locator('a, input, textarea')).toHaveCount(0);
  await expect.poll(() => sent).toBe(true);
  await snap('learning');
  report.stage = 'logout';
  // This fresh context has no unsaved work. The inventory should complete without a discard prompt.
  const [logout] = await Promise.all([page.waitForResponse(url('/auth/logout')), button('退出当前会话').click()]);
  assert.equal(logout.status(), 200);
  await expect(field('邮箱')).toBeVisible();
  assert.equal((await context.request.get(api + '/auth/session')).status(), 401);
  await expect(view).toHaveCount(0);
  for (const path of [...posts, ...reads]) assert.ok(report.calls.some(([, p, status]) =>
    path === p && status >= 200 && status < 300));
  assert.deepEqual(report.errors, []);
  report.stage = 'complete';
  report.passed = true;
} catch {
  process.exitCode = 1;
} finally {
  await browser.close();
  await writeFile(join(cfg.output, 'result.json'), JSON.stringify(report), { flag: 'wx' });
}
