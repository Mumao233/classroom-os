// VMware only. The harness owns a disposable database, pinned HTTPS certificate
// and fresh synthetic accounts. Never persist the accounts, traces or raw errors.
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function check(ok) {
  if (!ok) throw new Error('Alpha beta assertion failed');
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
    const fresh = async () => {
      await context?.close();
      // check-browser.mjs always launches Chromium with a fake device. The
      // permission only applies to this disposable loopback origin.
      context = await browser.newContext({ baseURL: origin, locale: 'zh-CN',
        viewport: { width: 1440, height: 940 } });
      await context.routeWebSocket('**/*', async socket => {
        report.errors.push('unexpected socket');
        await socket.close();
      });
      await context.route('**/*', route => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== origin || /\/(media|capture|asr-streams|generation-plans|ws-tickets)(\/|$)/.test(url.pathname)
            || (req.method() !== 'GET' && !url.pathname.startsWith(api + '/'))) {
          report.errors.push('unexpected request');
          return route.abort();
        }
        return route.continue();
      });
      const tab = await context.newPage();
      await tab.addInitScript(() => {
        const stats = window.captureStats = [];
        if (!navigator.mediaDevices) return;
        const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async options => {
          stats.push('request');
          try {
            const stream = await capture(options);
            const track = stream.getAudioTracks()[0];
            stats.push([track.readyState, track.enabled, track.muted]);
            for (const event of ['mute', 'unmute', 'ended']) {
              track.addEventListener(event, () => stats.push(event));
            }
            return stream;
          } catch (err) {
            stats.push(err.name);
            throw err;
          }
        };
      });
      tab.setDefaultTimeout(12_000);
      tab.on('pageerror', () => report.errors.push('page error'));
      tab.on('response', response => {
        const url = new URL(response.url());
        if (url.pathname.startsWith('/assets/pcm-worklet-')) {
          report.worklet = [response.status(), response.headers()['content-type']];
        }
        if (!url.pathname.startsWith(api + '/')) return;
        const path = url.pathname.slice(api.length).replace(/[\da-f-]{36}/g, ':id');
        const status = response.status();
        report.calls.push([response.request().method(), path, status]);
        if (!response.ok() && !(status === 401 && path === '/auth/session')
          && !(status === 404 && path === '/review-documents/:id' && report.stage.endsWith('-isolation'))) {
          report.errors.push('API response ' + status + ' on ' + path);
        }
      });
      return tab;
    };
    let page = await fresh();
    const field = name => page.getByLabel(name, { exact: true });
    const button = name => page.getByRole('button', { name, exact: true });
    const visible = locator => locator.waitFor({ state: 'visible' });
    const nav = name => page.getByTestId('desktop-nav').getByRole('link', { name, exact: true });
    const go = async path => {
      const response = await page.goto(path);
      check(response?.ok());
      await visible(nav('首页'));
    };
    const snap = async name => {
      await page.evaluate(() => document.fonts.ready.then(() => true));
      check(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
      await page.screenshot({ path: join(output, 'alpha-' + name + '.png'), fullPage: true,
        mask: [page.getByText(first.login, { exact: true })] });
    };
    const login = async (account, password) => {
      await field('邮箱').fill(account.login);
      await field('密码').fill(password);
      await button('登录').click();
      if (account.role === 'admin') {
        await visible(field('验证器验证码'));
        await delay(Math.max(0, afterIssuance - Date.now()));
        if (password !== account.password) await delay(30_500 - Date.now() % 30_000);
        await field('验证器验证码').fill(totp(account.totp));
        await button('验证').click();
      }
    };
    const activate = async account => {
      await login(account, account.password);
      await visible(page.getByText('首次登录，请修改密码', { exact: true }));
      check(!await page.getByTestId('desktop-nav').count());
      const password = randomBytes(30).toString('base64url');
      await field('当前密码').fill(account.password);
      await field('新密码').fill(password);
      await field('确认新密码').fill(password);
      if (account.role === 'admin') {
        await delay(30_500 - Date.now() % 30_000);
        await field('验证器验证码').fill(totp(account.totp));
      }
      await button('确认修改').click();
      await login(account, password);
      await visible(nav('首页'));
      return password;
    };
    const start = await page.goto('/');
    check(start?.status() === 200 && start.headers()['permissions-policy']?.includes('microphone=(self)'));
    check(await page.locator('meta[name=classroom-access]').getAttribute('content') === 'alpha-beta');
    await visible(field('邮箱'));
    check(!await page.getByText(/注册/).count());
    await checkFiling(page);
    await snap('login');
    for (const width of [320, 390, 960, 1440]) {
      await page.setViewportSize({ width, height: 940 });
      await checkFiling(page);
    }
    done();

    step('student-first-password');
    const password = await activate(first);
    for (const name of ['课程', '课堂', '复习', '设置']) await visible(nav(name));
    check(!await nav('运营').count());
    done();
    step('semester');
    await go('/semesters/new');
    await page.locator('#semester-name').fill('2026 秋季');
    await button('保存').click();
    await page.waitForURL('**/courses?semester=*');
    done();
    step('course');
    await go('/courses/new');
    await page.locator('#course-semester').selectOption({ label: '2026 秋季' });
    await page.locator('#course-name').fill('金融学基础');
    await button('创建课程').click();
    await page.waitForURL('**/courses/*/overview');
    done();
    step('classroom');
    await go('/classrooms');
    await page.locator('#class-course').selectOption({ label: '金融学基础' });
    await page.locator('#class-title').fill('货币的时间价值');
    await button('创建并进入课堂').click();
    await page.waitForURL('**/classrooms/*/live');
    await visible(button('开始录音'));
    check(await button('开始录音').evaluate(node => node.getBoundingClientRect().top < 450));
    await snap('classroom');
    done();
    step('recorder-cancel');
    try {
      await button('开始录音').click();
      await button('取消').click();
      await visible(button('开始录音'));
      check(await page.evaluate(() => window.captureStats.length === 0));
      step('recorder-permission');
      await context.grantPermissions(['microphone'], { origin });
      await button('开始录音').click();
      await button('允许本次使用麦克风').click();
      step('recorder-running');
      await visible(button('暂停'));
      await page.waitForFunction(() => document.querySelector('[aria-label="已录时长"]')?.textContent !== '00:00');
      step('recorder-stop');
      await button('停止录音').click();
      const download = page.getByRole('link', { name: '下载 WAV' });
      await visible(download);
      step('recorder-download');
      check((await download.getAttribute('href')).startsWith('blob:'));
      const [wav] = await Promise.all([page.waitForEvent('download'), download.click()]);
      try {
        const data = await readFile(await wav.path());
        check(data.length > 44 && data.readUInt32BE(0) === 0x52494646 && data.readUInt32BE(8) === 0x57415645
          && data.readUInt32LE(40) + 44 === data.length);
      } finally {
        await wav.delete();
      }
      step('recorder-clear');
      await button('清除暂存').click();
      await button('确认清除').click();
      await visible(button('开始录音'));
      check(!await download.count());
      done();
    } catch (error) {
      report.errors.push(report.stage + ' ' + error.name);
      report.recordingState = await page.getByRole('region', { name: '本机录音' }).innerText({ timeout: 1000 }).catch(() => null);
      page.on('dialog', dialog => dialog.accept());
    } finally {
      report.audio = await page.evaluate(() => window.captureStats);
    }

    step('note');
    await page.getByRole('link', { name: '课堂笔记', exact: true }).click();
    const title = '复利和现值';
    const body = '复利计算会把上一期的利息计入下一期本金。';
    await page.locator('#note-title').fill(title);
    await page.locator('#note-body').fill(body);
    await button('保存笔记').click();
    await visible(page.getByText('笔记已保存。'));
    await page.getByTestId('class-review-list').getByRole('link', { name: '打开' }).click();
    await page.waitForURL('**/review/items/*');
    const note = new URL(page.url()).pathname;
    const noteId = note.split('/').at(-1);
    check(/^[a-f0-9-]{36}$/.test(noteId));
    done();
    step('personal-revision');
    await page.getByTestId('edit-personal').click();
    const updated = '两年后的终值为本金乘以利率因子的平方。';
    await page.locator('#personal-body').fill(body + '\n\n' + updated);
    await button('保存为个人稿').click();
    await visible(page.getByText(/个人稿已保存为新版本/));
    done();
    step('new-session-read');
    page = await fresh();
    await page.goto('/');
    await login(first, password);
    await visible(nav('首页'));
    await visible(page.getByText('金融学基础', { exact: true }).first());
    await snap('home');
    check(!await page.getByText('处理中，尚未全部完成', { exact: false }).count());
    await go(note);
    await visible(page.getByText(updated).first());
    await snap('notes');
    await page.setViewportSize({ width: 390, height: 844 });
    await snap('mobile');
    await page.setViewportSize({ width: 1440, height: 940 });
    done();
    step('search');
    await go('/search');
    await field('关键词').fill('金融学基础');
    await button('搜索').click();
    await visible(page.getByRole('list', { name: '搜索结果' }));
    done();
    step('settings');
    await nav('设置').click();
    await page.waitForURL('**/settings/appearance');
    await go('/account/security');
    await visible(button('查看登录会话'));
    await button('查看登录会话').click();
    await page.waitForLoadState('networkidle');
    await go('/tasks');
    await visible(page.getByText('暂无处理任务', { exact: true }));
    done();
    for (const account of [second, admin]) {
      step(account.role + '-activation');
      page = await fresh();
      await page.goto('/');
      await activate(account);
      done();
      step(account.role + '-isolation');
      check(!await page.getByText(title, { exact: true }).count());
      check(await page.evaluate(async id => {
        const base = '/api/web/v1';
        const session = await fetch(base + '/auth/session', { cache: 'no-store', redirect: 'error' });
        const { csrf_token } = await session.json();
        const response = await fetch(base + '/review-documents/' + id, {
          headers: { 'X-CSRF-Token': csrf_token }, cache: 'no-store', redirect: 'error',
        });
        return response.status;
      }, noteId) === 404);
      done();
    }
    step('admin-read');
    await nav('运营').click();
    await visible(page.getByTestId('admin-users'));
    check(await page.getByTestId('admin-users').locator('tbody tr').count() > 0);
    done();
    check(report.errors.length === 0);
    report.stage = 'complete';
    report.passed = true;
  } catch (error) {
    const points = String(error.stack ?? '').match(/browser\.mjs:\d+:\d+/g);
    report.errors.push(error.name, ...(points || ['unexpected failure']));
    throw new Error('Synthetic alpha browser exercise failed at ' + report.stage);
  } finally {
    await context?.close();
    await writeFile(join(output, 'alpha-summary.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  }
  return report;
}
