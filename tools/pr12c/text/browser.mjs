// VMware only. The harness owns a disposable database, pinned HTTPS certificate
// and fresh synthetic accounts. Never persist the accounts, traces or raw errors.
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function check(ok) {
  if (!ok) throw new Error('Text beta assertion failed');
}

function totp(seed) {
  check(typeof seed === 'string' && /^[A-Z2-7]{32}$/.test(seed));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...seed].map(letter => alphabet.indexOf(letter).toString(2).padStart(5, '0')).join('');
  const secret = Buffer.from(bits.match(/.{8}/g).map(octet => parseInt(octet, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', secret).update(counter).digest();
  secret.fill(0);
  return String((digest.readUInt32BE(digest[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const api = '/api/web/v1';
const read = /^\/(?:me|auth\/(?:session|csrf)|semesters|courses|class-sessions|review-documents(?:\/[\da-f-]{36})?|review-revisions\/[\da-f-]{36})$/;
const post = /^\/(?:auth\/(?:login(?:\/mfa)?|reauth|password\/change|logout)|semesters|courses|class-sessions|review-documents(?:\/[\da-f-]{36}\/personal-revisions)?)$/;

async function checkFiling(page) {
  const footer = page.getByRole('contentinfo', { name: '网站备案' });
  const links = footer.getByRole('link');
  check(await footer.isVisible() && await links.count() === 2);
  for (const [name, url] of [
    ['粤ICP备2026191714号', 'https://beian.miit.gov.cn/'],
    ['粤公网安备44010602017996号', 'https://beian.mps.gov.cn/#/query/webSearch?code=44010602017996'],
  ]) {
    const link = footer.getByRole('link', { name, exact: true });
    check(await link.isVisible() && await link.getAttribute('href') === url);
    check(await link.getAttribute('target') === '_blank' && await link.getAttribute('rel') === 'noopener noreferrer');
  }
  check(await footer.locator('img').evaluate(img => img.src.startsWith('data:image/png;') && img.naturalWidth > 0));
  check(await footer.evaluate(node => {
    if (document.documentElement.scrollWidth > window.innerWidth) return false;
    const box = node.getBoundingClientRect();
    const form = document.querySelector('form:has(input[autocomplete="username"])');
    if (!form) return box.top >= document.querySelector('#root').getBoundingClientRect().bottom - 1;
    const card = form.getBoundingClientRect();
    const links = Array.from(node.querySelectorAll('a'), a => a.getBoundingClientRect());
    const center = card.left + card.width / 2;
    const left = Math.min(...links.map(link => link.left));
    const right = Math.max(...links.map(link => link.right));
    return Math.abs((left + right) / 2 - center) <= 1 && links[0].top > card.bottom
      && links[0].top - card.bottom <= 24 && (innerWidth <= 840 || left > innerWidth * 5 / 11);
  }));
}

export async function exercise({ browser, origin, accounts, output }) {
  check(typeof origin === 'string' && /^https:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) && new URL(origin).origin === origin);
  check(Array.isArray(accounts));
  const [first, second] = accounts.filter(account => account.role === 'student');
  const admin = accounts.find(account => account.role === 'admin');
  check(first && second && admin && new Set([first.login, second.login, admin.login]).size === 3);
  await mkdir(output, { recursive: true });
  const report = { synthetic: true, chromium: browser.version(), passed: false, stage: 'start', completed: [], errors: [], calls: [] };
  const step = name => { report.stage = name; };
  const done = () => { report.completed.push(report.stage); };
  // Issuance consumes the current time step. Use a later code on first login.
  const afterIssuance = (Math.floor(Date.now() / 30_000) + 1) * 30_000 + 500;
  let context;
  try {
    context = await browser.newContext({ baseURL: origin, locale: 'zh-CN', serviceWorkers: 'block',
      viewport: { width: 1440, height: 940 } });
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      const valid = path.startsWith(api + '/') ? (request.method() === 'GET' ? read : request.method() === 'POST' ? post : null)
        ?.test(path.slice(api.length)) : request.method() === 'GET' && (path === '/' || path === '/favicon.ico' || path.startsWith('/assets/'));
      if (url.origin !== origin || !valid) {
        report.errors.push('unexpected request');
        return route.abort();
      }
      return route.continue();
    });
    await context.routeWebSocket('**/*', async socket => {
      report.errors.push('unexpected socket');
      await socket.close();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', () => report.errors.push('page error'));
    page.on('response', response => {
      const url = new URL(response.url());
      if (url.origin !== origin || !url.pathname.startsWith(api + '/')) return;
      const path = url.pathname.slice(api.length).replace(/[\da-f-]{36}/g, ':id');
      report.calls.push([response.request().method(), path, response.status()]);
      if (!response.ok() && !(path === '/auth/session' && response.status() === 401)
        && !(['student-isolation', 'admin-isolation'].includes(report.stage) && path === '/review-documents/:id' && response.status() === 404)
        && !(report.stage === 'verify-retry' && path === '/review-documents/:id/personal-revisions' && response.status() === 429)) {
        report.errors.push('API response');
      }
    });
    const field = name => page.getByLabel(name, { exact: true });
    const button = name => page.getByRole('button', { name, exact: true });
    const visible = locator => locator.waitFor({ state: 'visible' });
    const wait = name => visible(page.getByText(name, { exact: true }));
    const login = async (account, password) => {
      await field('邮箱').fill(account.login);
      await field('密码').fill(password);
      await button('登录').click();
    };
    const activateStudent = async account => {
      await login(account, account.password);
      await wait('首次登录，请修改密码');
      check(await button('新建学期').count() === 0);
      const password = randomBytes(30).toString('base64url');
      await field('当前密码').fill(account.password);
      await field('新密码').fill(password);
      await field('确认新密码').fill(password);
      await button('确认修改').click();
      await wait('密码已修改，请使用新密码重新登录。');
      await login(account, password);
      await visible(button('新建学期'));
      return password;
    };
    const logout = async () => {
      await button('退出登录').click();
      await wait('已退出登录。');
      check(await field('笔记正文').count() === 0);
    };
    const create = async (kind, label, text) => {
      await button('新建' + kind).click();
      await field(label).fill(text);
      await button('创建').click();
    };
    const start = await page.goto('/');
    check(start?.status() === 200 && start.headers()['permissions-policy']?.includes('microphone=()'));
    check(await page.locator('meta[name=classroom-access]').getAttribute('content') === 'text-only');
    await visible(field('邮箱'));
    check(await page.getByText(/注册|录音|转写/).count() === 0);
    await checkFiling(page);
    check(await page.locator('footer').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight + 1));
    await page.screenshot({ path: join(output, 'text-login.png'), fullPage: true });
    done();

    step('filing-mobile');
    await page.setViewportSize({ width: 320, height: 740 });
    await checkFiling(page);
    await page.setViewportSize({ width: 1440, height: 940 });
    done();

    step('student-1-password');
    const newPassword = await activateStudent(first);
    done();
    step('create-semester-course-lesson');
    await create('学期', '学期名称', '2026 秋季');
    await create('课程', '课程名称', '金融学基础');
    await create('课堂', '课堂标题', '第 2 讲 · 货币的时间价值');
    await visible(field('笔记标题'));
    done();

    step('create-note');
    const heading = '复利和现值';
    const initial = '复利计算会把上一期的利息计入下一期本金。\n\n终值 = 本金 × (1 + 利率) ^ 期数';
    const edited = initial + '\n\n例题\n以 5% 的年利率存入 100 元，两个完整年度后得到 110.25 元。\n\n课后思考\n怎样把未来的现金流折算到今天？';
    await field('笔记标题').fill(heading);
    await field('笔记正文').fill(initial);
    const [created] = await Promise.all([
      page.waitForResponse(response => response.url() === origin + api + '/review-documents' && response.request().method() === 'POST'),
      button('保存笔记').click(),
    ]);
    check(created.ok());
    const noteId = (await created.json()).id;
    check(typeof noteId === 'string' && /^[\da-f-]{36}$/.test(noteId));
    await wait('已保存');
    check(await field('笔记正文').inputValue() === initial);
    done();
    step('save-personal-revision');
    await page.setViewportSize({ width: 390, height: 844 });
    await field('笔记正文').fill(edited);
    await wait('有未保存的修改');
    // The real transaction commits. Lose only the ensuing read, then reject
    // the first retry as a busy proxy would. Never store identifiers in logs.
    const documentURL = origin + api + '/review-documents/' + noteId;
    const saveURL = documentURL + '/personal-revisions';
    await page.route(documentURL, route => route.abort('internetdisconnected'), { times: 1 });
    const saving = page.waitForResponse(saveURL);
    await field('笔记正文').press('Control+s');
    const saved = await saving;
    check(saved.status() === 201);
    const original = saved.request();
    await visible(button('核对原提交'));
    check(await field('笔记正文').inputValue() === edited);
    done();
    step('verify-retry');
    const identical = req => req.method() === 'POST' && req.headers()['idempotency-key']
      && req.headers()['idempotency-key'] === original.headers()['idempotency-key']
      && req.postData() === original.postData();
    await page.route(saveURL, route => route.fulfill({ status: 429, body: '' }), { times: 1 });
    const busy = page.waitForResponse(saveURL);
    await button('核对原提交').click();
    const limited = await busy;
    check(limited.status() === 429 && identical(limited.request()));
    await visible(button('核对原提交'));
    const replaying = page.waitForResponse(saveURL);
    await button('核对原提交').click();
    const replayed = await replaying;
    check(replayed.ok() && identical(replayed.request()));
    const id = (await saved.json()).id;
    check(typeof id === 'string' && id === (await replayed.json()).id);
    await wait('已保存');
    await page.setViewportSize({ width: 1440, height: 940 });
    check(report.calls.some(([method, path, code]) => method === 'POST' && path === '/review-documents/:id/personal-revisions' && code === 201));
    done();

    step('persistent-after-logout');
    await logout();
    await login(first, newPassword);
    await wait('已保存');
    check(await field('笔记标题').inputValue() === heading && await field('笔记正文').inputValue() === edited);
    const snap = async name => {
      check(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
      await page.screenshot({ path: join(output, name), fullPage: true, mask: [page.getByText(first.login, { exact: true })] });
    };
    await checkFiling(page);
    await snap('text-notes.png');
    await page.setViewportSize({ width: 390, height: 844 });
    await checkFiling(page);
    await snap('text-mobile.png');
    await page.setViewportSize({ width: 1440, height: 940 });
    done();
    step('old-tab');
    const old = await context.newPage();
    old.setDefaultTimeout(15_000);
    await old.goto('/');
    await visible(old.getByText('已保存', { exact: true }));
    check(await old.getByLabel('笔记正文').inputValue() === edited);
    await logout();
    await visible(old.getByRole('button', { name: '重新打开', exact: true }));
    check(await old.getByLabel('笔记正文').count() === 0);
    done();

    step('student-2-password');
    await activateStudent(second);
    done();
    step('student-isolation');
    check(await field('笔记正文').count() === 0 && await button('金融学基础').count() === 0);
    check(await old.getByLabel('笔记正文').count() === 0 && !(await old.locator('body').innerText()).includes(heading));
    await old.close();
    const privateStatus = () => page.evaluate(async id => {
      const base = '/api/web/v1';
      const session = await fetch(base + '/auth/session', { cache: 'no-store', redirect: 'error' });
      const { csrf_token } = await session.json();
      const response = await fetch(base + '/review-documents/' + id, {
        headers: { 'X-CSRF-Token': csrf_token }, cache: 'no-store', redirect: 'error',
      });
      return response.status;
    }, noteId);
    check(await privateStatus() === 404);
    await logout();
    done();

    step('admin-mfa');
    await delay(Math.max(0, afterIssuance - Date.now()));
    await login(admin, admin.password);
    await visible(field('验证器验证码'));
    check(await button('新建学期').count() === 0 && await field('新密码').count() === 0);
    await field('验证器验证码').fill(totp(admin.totp));
    await button('验证').click();
    await wait('首次登录，请修改密码');
    await visible(field('验证器验证码'));
    done();
    step('admin-password');
    const nextCode = async () => {
      await delay(30_500 - Date.now() % 30_000);
      await field('验证器验证码').fill(totp(admin.totp));
    };
    const password = randomBytes(30).toString('base64url');
    await field('当前密码').fill(admin.password);
    await field('新密码').fill(password);
    await field('确认新密码').fill(password);
    await nextCode();
    await button('确认修改').click();
    await wait('密码已修改，请使用新密码重新登录。');
    await login(admin, password);
    await visible(field('验证器验证码'));
    await nextCode();
    await button('验证').click();
    await visible(button('新建学期'));
    done();
    step('admin-isolation');
    check(await field('笔记正文').count() === 0 && await button('金融学基础').count() === 0);
    check(await privateStatus() === 404);
    await logout();
    done();
    check(report.errors.length === 0);
    report.stage = 'complete';
    report.passed = true;
  } catch {
    throw new Error('Synthetic text browser exercise failed at ' + report.stage);
  } finally {
    await context?.close();
    await writeFile(join(output, 'text-summary.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  }
  return report;
}
