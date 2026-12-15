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
async function checkBrand(container) {
  const mark = container.getByRole('img', { name: '课间', exact: true });
  check(await mark.getByTestId('jian-mark').evaluate(async node => {
    const first = node.previousElementSibling;
    if (first?.textContent !== '课' || node.parentElement.textContent !== '课'
        || node.parentElement.children.length !== 2 || node.nextElementSibling) return false;
    const left = first.getBoundingClientRect(), right = node.getBoundingClientRect();
    if (left.width < 20 || right.width < 22 || right.height !== right.width
        || Math.abs(left.right - right.left) > 1 || Math.abs(left.top - right.top) > 1) return false;
    const favicon = document.querySelector('link[rel="icon"]')?.href;
    if (!favicon?.startsWith('data:image/svg+xml')) return false;
    const images = [favicon, 'data:image/svg+xml,' + encodeURIComponent(new XMLSerializer().serializeToString(node))];
    for (const src of images) {
      const icon = new Image();
      icon.src = src;
      await icon.decode();
      if (!icon.naturalWidth || icon.naturalWidth !== icon.naturalHeight) return false;
    }
    return true;
  }));
}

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

// Keep Chromium's fake track, permission path, real AudioContext and worklet.
// Its periodic beep is not deterministic. Mix a controlled tone into the same
// graph and silence both sources on demand, without requesting a second track.
function installWaveProbe() {
  const probe = { changes: 0, firstClock: null, quiet: 0 };
  const create = AudioContext.prototype.createMediaStreamSource;
  AudioContext.prototype.createMediaStreamSource = function (stream) {
    AudioContext.prototype.createMediaStreamSource = create;
    const track = stream.getAudioTracks()[0];
    if (!/fake/i.test(track.label)) throw new Error('Expected virtual input');
    const source = create.call(this, stream);
    const mix = this.createGain(), tone = this.createOscillator(), level = this.createGain();
    level.gain.setValueAtTime(.06, this.currentTime);
    level.gain.linearRampToValueAtTime(.18, this.currentTime + 1);
    tone.connect(level).connect(mix);
    source.connect(mix);
    tone.start();
    probe.mute = () => { mix.gain.value = 0; };
    probe.closed = () => track.readyState === 'ended' && this.state === 'closed';
    return mix;
  };
  probe.read = () => {
    const bars = document.querySelectorAll('[data-testid="live-waveform"] i');
    if (bars.length !== 24) return false;
    const heights = Array.from(bars, bar => bar.getBoundingClientRect().height);
    const peak = Math.max(...heights);
    if (peak > 4) {
      if (probe.firstClock === null) {
        probe.firstClock = document.querySelector('[aria-label="已录时长"]').textContent;
      }
      const signature = heights.map(height => height.toFixed(1)).join(',');
      if (signature !== probe.last) probe.changes++;
      probe.last = signature;
    }
    probe.quiet = peak <= 3.2 ? probe.quiet + 1 : 0;
    return true;
  };
  return probe;
}

export async function exercise({ browser, origin, accounts, output, shell, inbox }) {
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
  let disconnected = false;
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
        // The fixture may store a synthetic credential, never open a provider stream or ask a model.
        const unexpectedCloud = url.pathname.startsWith(api + '/alpha-cloud/') &&
          !(report.stage === 'admin-site' && !url.search &&
            ((req.method() === 'GET' && url.pathname === api + '/alpha-cloud/settings')
              || (req.method() === 'POST' && url.pathname === api + '/alpha-cloud/publish'))) &&
          !(req.method() === 'GET' && url.pathname === api + '/alpha-cloud/usage'
            && report.stage === 'admin-usage' && /^\?month=\d{4}-\d\d$/.test(url.search)) &&
          !(!url.search && ((req.method() === 'GET' && url.pathname === api + '/alpha-cloud/status')
            || (req.method() === 'POST' && url.pathname === api + '/alpha-cloud/configuration'
              && ['admin-api-save', 'admin-api-disable'].includes(report.stage))));
        if (url.origin !== origin || url.pathname === api + '/admin/quota-adjustments'
            || /\/(media|capture|asr-streams|generation-plans|ws-tickets)(\/|$)/.test(url.pathname)
            || unexpectedCloud || (req.method() !== 'GET' && !url.pathname.startsWith(api + '/'))) {
          report.errors.push('unexpected request');
          return route.abort();
        }
        // Also block loopback while Chromium reports offline. A temporary host
        // connection change must not leave some paths to the test server open.
        if (disconnected) return route.abort('internetdisconnected');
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
        // A draft that was created offline has no operation receipt yet.
        if (status === 404 && path === '/operations/:id' && report.stage === 'draft-recovery-submit'
          && response.request().method() === 'GET') return;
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
      // Never capture populated credential fields, even on a synthetic account.
      check(await page.locator('input[type="password"], input[autocomplete="one-time-code"], #cloud-secret')
        .evaluateAll(inputs => inputs.every(input => input.value === '')));
      check(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
      await page.screenshot({ path: join(output, 'alpha-' + name + '.png'), fullPage: true, animations: 'disabled',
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
    await visible(button('注册账号'));
    check(!await page.getByText(/邀请码/).count());
    await checkBrand(page.getByText('Classroom OS', { exact: true }).locator('..'));
    await checkFiling(page);
    await snap('login');
    for (const width of [320, 390, 960, 1440]) {
      await page.setViewportSize({ width, height: 940 });
      await checkFiling(page);
      if (width === 390) await snap('login-mobile');
    }
    done();

    step('verified-email-registration');
    await button('帮助中心').click();
    await visible(page.getByTestId('help-reader'));
    await button('常见问题').click();
    await field('搜索帮助').fill('录音');
    await visible(page.getByTestId('help-reader').locator('details[open]').first());
    await snap('help-login');
    await button('返回').click();
    await button('注册账号').click();
    await visible(field('邮箱验证码'));
    for (const title of ['用户协议', '隐私协议']) {
      const acceptance = field('我已阅读并同意《' + title + '》');
      check(!await acceptance.isChecked() && await acceptance.evaluate(input => input.required));
      await button(title).click();
      await visible(page.getByRole('dialog', { name: title }));
      await snap(title === '用户协议' ? 'terms' : 'privacy');
      await button('返回').click();
      check(!await acceptance.isChecked());
    }
    await checkFiling(page);
    await snap('registration');
    await page.setViewportSize({ width: 390, height: 900 });
    await snap('registration-mobile');
    const entrant = { login: 'new-student@example.org', role: 'student' };
    const chosen = randomBytes(26).toString('base64url');
    await field('邮箱').fill(entrant.login);
    await button('发送验证码').click();
    await visible(page.getByText(/请查收 6 位验证码/));
    check(await page.getByRole('button', { name: /秒后重发/ }).isDisabled());
    check(inbox.endsWith('synthetic-inbox'));
    await field('邮箱验证码').fill(await readFile(inbox, 'ascii'));
    await field('设置密码').fill(chosen);
    await field('确认密码').fill(chosen);
    await field('我已阅读并同意《隐私协议》').check();
    check(!await field('我已阅读并同意《用户协议》').isChecked());
    await field('我已阅读并同意《用户协议》').check();
    await button('完成注册').click();
    await visible(page.getByText(/邮箱验证完成/));
    check(await field('密码').inputValue() === '');
    await page.setViewportSize({ width: 1440, height: 940 });
    await login(entrant, chosen);
    await visible(nav('首页'));
    check(!await page.getByText('首次登录，请修改密码').count());
    await go('/admin/usage');
    await visible(page.getByTestId('admin-denied'));
    check(!report.calls.some(([, path]) => path === '/alpha-cloud/usage'));
    await go('/admin/site');
    await visible(page.getByTestId('admin-denied'));
    check(!report.calls.some(([, path]) => path === '/alpha-cloud/settings'));
    page = await fresh();
    await page.goto('/');
    await visible(field('邮箱'));
    done();

    step('student-first-password');
    const password = await activate(first);
    await checkBrand(page.getByTestId('brand'));
    await page.setViewportSize({ width: 320, height: 710 });
    const compact = page.getByTestId('brand');
    check(!await compact.getByTestId('jian-mark').isVisible());
    check(await compact.locator(':scope > span').evaluate(el => {
      const style = getComputedStyle(el);
      return el.offsetWidth >= 22 && style.backgroundImage.startsWith('url("data:image/svg+xml');
    }));
    await page.setViewportSize({ width: 1440, height: 940 });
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
    await page.waitForLoadState('networkidle');
    await snap('course');
    done();
    step('course-filters');
    await go('/courses');
    await visible(page.getByTestId('course-cards'));
    const filters = page.getByRole('region', { name: '筛选与视图' });
    const term = filters.locator('#course-semester');
    const order = filters.locator('#course-sort');
    check(await term.locator('option:checked').innerText() === '2026 秋季');
    const courseTheme = await page.locator('html').getAttribute('data-theme');
    for (const [width, theme] of [[1440, 'night'], [390, 'night'], [320, 'day'], [768, 'day'], [1440, 'day']]) {
      await page.setViewportSize({ width, height: 940 });
      await page.emulateMedia({ colorScheme: theme === 'night' ? 'dark' : 'light' });
      await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
      await page.evaluate(() => document.fonts.ready.then(() => true));
      check(await filters.evaluate((panel, desktop) => {
        const fields = [...panel.querySelectorAll('select, input[type="search"]')];
        const controls = [...fields, panel.querySelector('input[type="checkbox"]').closest('label'), panel.querySelector('[role="group"]')];
        const boxes = controls.map(el => el.getBoundingClientRect());
        const aligned = ys => Math.max(...ys) - Math.min(...ys) <= 1;
        return fields.length === 3 && boxes.every(box => box.height >= 44 && box.width > 0)
          && aligned(boxes.map(box => box.height)) && panel.scrollWidth <= panel.clientWidth
          && (!desktop || (aligned(boxes.map(box => box.y))
            && aligned(fields.map(el => el.labels[0].getBoundingClientRect().y))))
          && fields.filter(el => el.tagName === 'SELECT').every(el =>
            getComputedStyle(el).appearance === 'none' && getComputedStyle(el).backgroundImage !== 'none');
      }, width === 1440));
      await snap('course-filters-' + theme + '-' + width);
    }
    await page.emulateMedia({ colorScheme: courseTheme === 'night' ? 'dark' : 'light', forcedColors: 'active' });
    check(await order.evaluate(el => getComputedStyle(el).appearance !== 'none'));
    await page.emulateMedia({ forcedColors: 'none' });
    await filters.locator('#course-search').focus();
    await page.keyboard.press('Tab');
    check(await order.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle !== 'none'));
    await order.selectOption('name');
    await page.waitForURL(url => url.searchParams.get('sort') === 'name');
    await term.selectOption('all');
    await page.waitForURL(url => url.searchParams.get('semester') === 'all' && url.searchParams.get('sort') === 'name');
    await filters.getByRole('button', { name: '列表' }).click();
    await visible(page.getByTestId('course-table').getByText('金融学基础'));
    done();
    step('classroom');
    await go('/classrooms');
    await page.locator('#class-course').selectOption({ label: '金融学基础' });
    await page.locator('#class-title').fill('货币的时间价值');
    await button('创建并进入课堂').click();
    await page.waitForURL('**/classrooms/*/live');
    const classId = new URL(page.url()).pathname.split('/').at(-2);
    check(/^[a-f0-9-]{36}$/.test(classId));
    await visible(button('开始录音'));
    check(await button('开始录音').evaluate(node => node.getBoundingClientRect().top < 450));
    await page.waitForLoadState('networkidle');
    const workspace = page.getByTestId('classroom-studio');
    await checkBrand(workspace.getByRole('link', { name: '课间', exact: true }));
    const pane = name => workspace.getByRole('heading', { name, exact: true });
    for (const name of ['课堂原文', '意群笔记', '随堂问答']) await visible(pane(name));
    await snap('classroom');
    const initialTheme = await page.locator('html').getAttribute('data-theme');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'night');
    await snap('classroom-night');
    await page.emulateMedia({ colorScheme: initialTheme === 'night' ? 'dark' : 'light' });
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, initialTheme);
    await button('本节术语').click();
    await visible(page.getByRole('link', { name: '编辑术语词表' }));
    await page.keyboard.press('Escape');
    await button('专注模式').click();
    check(!await button('本节课件').isVisible());
    await button('退出专注').click();
    await button('随手记').click();
    await page.locator('#note-title').fill('保留的随手记标题');
    await page.locator('#note-body').fill('收起后草稿应保留。');
    await button('关闭随手记').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await visible(pane('课堂原文'));
    await snap('studio-mobile');
    await button('意群笔记').click();
    await visible(pane('意群笔记'));
    await button('问答').click();
    await field('提问内容').fill('保留未发出的问题');
    await snap('chat-mobile');
    await button('原文').click();
    await button('问答').click();
    check(await field('提问内容').inputValue() === '保留未发出的问题');
    await field('提问内容').fill('');
    await button('原文').click();
    await page.setViewportSize({ width: 320, height: 710 });
    await snap('studio-compact');
    await page.setViewportSize({ width: 1440, height: 940 });
    await button('随手记').click();
    check(await page.locator('#note-body').inputValue() === '收起后草稿应保留。');
    await button('关闭随手记').click();
    await button('结束课堂').click();
    await button('留在课堂').click();
    done();
    step('student-api-unconfigured');
    const cloudCalls = () => report.calls.filter(([, path]) => path.startsWith('/alpha-cloud/'));
    check(cloudCalls().length === 0);
    await button('录音并实时转写').click();
    await visible(page.getByText(/实时转写尚未配置/));
    await page.getByRole('textbox', { name: '提问内容', exact: true }).fill('模拟问题，仅核对配置');
    await button('核对发送内容').click();
    await visible(page.getByText(/AI 问答尚未配置/));
    await page.getByRole('textbox', { name: '提问内容', exact: true }).fill('');
    check(cloudCalls().length === 2 && cloudCalls().every(([method, path, status]) =>
      method === 'GET' && path === '/alpha-cloud/status' && status === 200));
    check(await page.evaluate(() => window.captureStats.length === 0));
    done();
    step('student-api-local-fold');
    // Respond inside this page only. The context guard still blocks any
    // unexpected cloud requests, including another POST on expand/collapse.
    const localModel = { configured: true, model: 'demo', revision: 1, host: 'chat.example.org', api_url: null };
    const query = '模拟练习，复利比单利多了什么？';
    const reasoning = '先比较两种计息方式在第二期使用的本金。';
    const answer = '复利会把前一期产生的利息计入下一期的本金。';
    const formula = String.raw`\[r=\sqrt{\frac{A}{P}}-1\]`;
    await page.route(origin + api + '/alpha-cloud/status', route =>
      route.fulfill({ json: { ai: localModel, asr: { ...localModel, configured: false } } }), { times: 1 });
    let localReplies = 0;
    await page.route(origin + api + '/alpha-cloud/ask', route => {
      const req = route.request();
      if (req.method() !== 'POST' || req.postDataJSON().question !== query || req.postDataJSON().context !== '') return route.abort();
      localReplies++;
      return route.fulfill({ json: { answer: answer + '\n' + formula, reasoning_content: reasoning } });
    }, { times: 1 });
    await field('提问内容').fill(query);
    await button('核对发送内容').click();
    await visible(page.getByRole('dialog').getByText(localModel.host, { exact: true }));
    await button('确认发送').click();
    const fold = page.locator('summary').filter({ hasText: '思考过程' });
    const notes = page.getByText(reasoning, { exact: true });
    const checkAnswer = async () => {
      const reply = page.getByRole('region', { name: '本页问答', exact: true }).getByText(answer);
      await visible(reply);
      await visible(reply.locator('math msqrt mfrac'));
      check(await reply.evaluate((node, expected) => {
        const copy = node.cloneNode(true);
        const math = copy.querySelector('math');
        if (math?.namespaceURI !== 'http://www.w3.org/1998/Math/MathML') return false;
        math.remove();
        copy.querySelector('button')?.remove();
        return copy.textContent.trim() === expected;
      }, answer));
    };
    await checkAnswer();
    await button('查看 LaTeX 原文').click();
    await visible(page.getByText(formula, { exact: false }));
    await button('显示排版').click();
    await checkAnswer();
    check(await notes.count() === 1 && !await notes.isVisible());
    await fold.focus();
    await fold.press('Enter');
    await visible(notes);
    await snap('fold-open');
    await page.setViewportSize({ width: 390, height: 844 });
    await button('问答').click();
    await visible(notes);
    await fold.click();
    check(!await notes.isVisible() && localReplies === 1 && cloudCalls().length === 4);
    await checkAnswer();
    await snap('fold-compact');
    await button('原文').click();
    await page.setViewportSize({ width: 1440, height: 940 });
    report.localAnswer = { synthetic: true, replies: localReplies, keyboard: true, compact: true };
    done();
    step('recorder-cancel');
    try {
      await button('开始录音').click();
      await button('取消').click();
      await visible(button('开始录音'));
      check(await page.evaluate(() => window.captureStats.length === 0));
      step('recorder-permission');
      await context.grantPermissions(['microphone'], { origin });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      const meter = await page.evaluateHandle(installWaveProbe);
      await button('开始录音').click();
      await visible(page.getByText(/切换标签页、最小化或切换应用后仍会录音/));
      await button('允许本次使用麦克风').click();
      step('recorder-running');
      await visible(button('暂停'));
      // Playwright polls on animation frames. Require visible motion while the
      // WAV counter is still zero; do not assume a particular display rate.
      await page.waitForFunction(p => p.read() && p.changes >= 4, meter);
      report.waveform = await meter.evaluate(p => ({ firstClock: p.firstClock, changes: p.changes }));
      check(report.waveform.firstClock === '00:00');
      await page.waitForFunction(() => document.querySelector('[aria-label="已录时长"]')?.textContent !== '00:00');
      await meter.evaluate(p => p.mute());
      await page.waitForFunction(p => p.read() && p.quiet >= 3, meter);
      report.waveform.quiet = true;
      // Simulate page visibility, not OS background scheduling or screen lock.
      const priorClock = await page.getByLabel('已录时长').textContent();
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForFunction(before => document.querySelector('[aria-label="已录时长"]')?.textContent !== before, priorClock);
      await page.evaluate(() => {
        delete document.visibilityState;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await visible(button('暂停'));
      check(!report.calls.some(([method, path]) => method === 'POST' && path === '/alpha-cloud/open'));
      report.waveform.simulatedBackground = true;
      await page.setViewportSize({ width: 390, height: 844 });
      await button('问答').click();
      await visible(button('暂停'));
      await button('原文').click();
      await page.setViewportSize({ width: 1440, height: 940 });
      check(await page.evaluate(() => window.captureStats.filter(e => e === 'request').length === 1));
      step('recorder-stop');
      await button('停止录音').click();
      const download = page.getByRole('link', { name: '下载 WAV' });
      await visible(download);
      await page.waitForFunction(p => p.closed(), meter);
      check(await page.getByTestId('live-waveform').count() === 0);
      await meter.dispose();
      await page.emulateMedia({ reducedMotion: null });
      report.waveform.stopped = true;
      step('recorder-download');
      check((await download.getAttribute('href')).startsWith('blob:'));
      const [wav] = await Promise.all([page.waitForEvent('download'), download.click()]);
      try {
        const data = await readFile(await wav.path());
        check(data.length > 44 && data.readUInt32BE(0) === 0x52494646 && data.readUInt32BE(8) === 0x57415645
          && data.readUInt32LE(40) + 44 === data.length);
        check(data.readUInt16LE(22) === 1 && data.readUInt32LE(24) === 16000 && data.readUInt16LE(34) === 16);
        check(data.length >= 32044 && data.subarray(44, 32044).some(byte => byte !== 0)
          && data.subarray(-3200).every(byte => byte === 0));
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
    await page.getByRole('link', { name: '本课复习', exact: true }).click();
    check(await page.locator('#note-title').inputValue() === '保留的随手记标题');
    check(await page.locator('#note-body').inputValue() === '收起后草稿应保留。');
    const title = '复利和现值';
    const body = '复利计算会把上一期的利息计入下一期本金。';
    await page.locator('#note-title').fill(title);
    await page.locator('#note-body').fill(body);
    await button('保存笔记').click();
    await visible(page.getByText('笔记已保存。'));
    await visible(page.getByTestId('class-review-list'));
    await snap('class-review');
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
    await page.setViewportSize({ width: 390, height: 844 });
    await snap('home-mobile');
    await page.setViewportSize({ width: 1440, height: 940 });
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
    await snap('search');
    done();
    step('settings');
    await nav('设置').click();
    await page.waitForURL('**/settings/appearance');
    await page.waitForLoadState('networkidle');
    await snap('settings');
    await go('/settings/privacy');
    const background = page.getByRole('checkbox', { name: '允许后台录音' });
    await visible(background);
    check(await background.isChecked());
    await background.uncheck();
    await go('/settings/privacy');
    await visible(background);
    check(!await background.isChecked());
    await snap('background-off');
    await background.check();
    await go('/settings/privacy');
    await visible(background);
    check(await background.isChecked());
    await go('/account/security');
    await visible(button('查看登录会话'));
    await button('查看登录会话').click();
    await page.waitForLoadState('networkidle');
    done();
    step('device-trust');
    await button('查看设备').click();
    await visible(button('信任本设备'));
    check(await button('信任本设备').isDisabled());
    await field('当前密码').fill(password);
    await button('信任本设备').click();
    await visible(page.getByText('已信任本设备。', { exact: true }));
    done();
    const features = await page.evaluate(async () => (await (await fetch('/api/web/v1/meta', { cache: 'no-store' })).json()).features);
    check(features.trusted_cache === true && features.cache_recovery === true && features.persistent_recovery === false);
    const posted = path => page.waitForResponse(response =>
      new URL(response.url()).pathname === api + path && response.request().method() === 'POST');
    for (const purpose of ['草稿', '学习缓存']) {
      step(purpose === '草稿' ? 'offline-drafts' : 'offline-learning');
      const offline = field('离线验证密码');
      await visible(offline);
      check(await offline.inputValue() === '' && await button('解锁' + purpose).isDisabled());
      await offline.fill(password);
      if (purpose === '草稿') {
        const [pending] = await Promise.all([posted('/me/cache-pending'), button('解锁草稿').click()]);
        check(pending.ok() && (await pending.json()).pending_items === 0);
        check(Object.keys(pending.request().postDataJSON()).sort().join() === 'device_id,key_id,pending_items');
      } else await button('解锁' + purpose).click();
      await visible(page.getByText(purpose + '已解锁。', { exact: true }));
      done();
    }
    // Use the existing INT-7 warm/cold reader flow. Only the UUID spelling
    // changes while offline, so the React query is cold but the encrypted copy is not.
    const spa = path => page.evaluate(path => {
      history.pushState(null, '', path);
      dispatchEvent(new PopStateEvent('popstate'));
    }, path);
    step('draft-offline-edit');
    const edited = '历史草稿：折现率提高时，未来收入的现值下降。';
    const writes = path => report.calls.filter(([method, url]) => method === 'POST' && path === url).length;
    const synced = writes('/sync/operations');
    await spa(note);
    await visible(page.getByTestId('reader'));
    await visible(page.getByTestId('reader').getByText(updated, { exact: true }));
    const revision = await page.getByTestId('version-list').locator('[aria-current="true"]').getAttribute('data-revision-id');
    check(/^[a-f0-9-]{36}$/.test(revision) && noteId.toUpperCase() !== noteId);
    const cachedAt = ({ id, revision }) => new Promise((resolve, reject) => {
      const req = indexedDB.open('classroom-os-trusted-cache');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const database = req.result;
        const rows = database.transaction('metadata', 'readonly').objectStore('metadata').getAll();
        rows.onerror = () => reject(rows.error);
        rows.onsuccess = () => resolve(rows.result.find(({ header, bytes }) => bytes > 0 && header.scope === 'learning'
          && header.objectId === id && header.contentRevisionId === revision)?.accessedAt ?? 0);
        database.close();
      };
    });
    const selected = { id: noteId, revision };
    // The IndexedDB query is asynchronous. Poll its resolved timestamp, not
    // the Promise, before navigating away from the online reader.
    const cacheDeadline = Date.now() + 12_000;
    while (!(await page.evaluate(cachedAt, selected) > 0)) {
      check(Date.now() < cacheDeadline);
      await delay(50);
    }
    // Let the online reader finish before simulating a network failure. A late successful
    // request after the first failed one is a reconnect and correctly locks both windows.
    await page.waitForLoadState('networkidle');
    await spa('/account/security');
    await visible(button('退出当前会话'));
    for (const label of ['草稿', '学习缓存']) {
      await visible(page.getByRole('listitem').filter({ hasText: label + '：已解锁' }));
    }
    await page.waitForLoadState('networkidle');
    const cold = noteId.toUpperCase();
    const resource = origin + api + '/review-documents/' + cold;
    const beforeRead = await page.evaluate(cachedAt, selected);
    check(beforeRead > 0);
    // Test-only lifecycle counters. Never inspect event details, keys, user
    // data or ciphertext. Count a relock even if no draft was queued yet.
    await page.evaluate(() => {
      const counts = { online: 0, offline: 0, pagehide: 0, visibilitychange: 0, locked: 0, expired: 0, authority: 0 };
      const count = event => { counts[event.type]++; };
      for (const type of ['online', 'offline', 'pagehide']) window.addEventListener(type, count);
      document.addEventListener('visibilitychange', count);
      const dispatch = EventTarget.prototype.dispatchEvent;
      EventTarget.prototype.dispatchEvent = function (event) {
        if (event.type === 'locked' || event.type === 'expired') counts[event.type]++;
        if (event.type === 'authority-changed') counts.authority++;
        return dispatch.call(this, event);
      };
      window.stopOfflineObservation = () => {
        EventTarget.prototype.dispatchEvent = dispatch;
        for (const type of ['online', 'offline', 'pagehide']) window.removeEventListener(type, count);
        document.removeEventListener('visibilitychange', count);
        delete window.stopOfflineObservation;
        return counts;
      };
    });
    disconnected = true;
    try {
      await context.setOffline(true);
      await page.waitForFunction(() => !navigator.onLine);
      const failedRead = url => page.waitForEvent('requestfailed', { predicate: request =>
        request.method() === 'GET' && new URL(request.url()).pathname === new URL(url).pathname });
      const [failed, versions] = await Promise.all([
        failedRead(resource), failedRead(resource + '/revisions'),
        spa('/review/items/' + cold + '?revision=' + revision),
      ]);
      check(!!failed.failure() && !!versions.failure());
      await visible(page.getByTestId('offline-copy'));
      await visible(page.getByTestId('reader').getByText(updated, { exact: true }));
      check(await page.evaluate(() => !navigator.onLine) && await page.evaluate(cachedAt, selected) > beforeRead);
      await page.getByTestId('edit-personal').click();
      await page.locator('#personal-body').fill(edited);
      await button('加密保存在本设备').click();
      await visible(page.getByTestId('review-notice').filter({ hasText: '个人稿已加密保存在本设备' }));
      check(await page.evaluate(() => !navigator.onLine) && writes('/sync/operations') === synced);
    } catch (error) {
      // Boolean observations only. Never capture any account, draft or security fields.
      report.offline = await page.evaluate(() => ({
        browserOffline: !navigator.onLine,
        copy: !!document.querySelector('[data-testid="offline-copy"]'),
        editor: !!document.querySelector('[data-testid="edit-personal"]'),
        reader: !!document.querySelector('[data-testid="reader"]'),
        pending: document.querySelector('main')?.textContent.includes('正在读取复习资料') ?? false,
        transportError: document.querySelector('main')?.textContent.includes('无法连接服务') ?? false,
      })).catch(() => null);
      throw error;
    } finally {
      const lastRead = await page.evaluate(cachedAt, selected).catch(() => 0);
      report.offlineCache = { present: lastRead > 0, accessed: lastRead > beforeRead,
        events: await page.evaluate(() => window.stopOfflineObservation()).catch(() => null) };
      disconnected = false;
      await context.setOffline(false);
    }
    await visible(page.getByRole('alert').filter({ hasText: '已重新联网。离线保存的修改仍加密保留在本设备' }));
    done();
    step('draft-retain-on-exit');
    await spa('/account/security');
    await button('退出当前会话').click();
    const leave = page.getByRole('dialog', { name: '离开前检查' });
    await visible(leave.getByText(/本次登录有 1 条未同步草稿/));
    await visible(leave.getByText(/学习缓存和录音不能恢复/));
    await leave.getByRole('button', { name: '在此浏览器保留加密草稿并继续' }).click();
    await visible(field('邮箱'));
    done();
    step('draft-recovery-proof');
    await login(first, password);
    await visible(nav('首页'));
    await nav('首页').click();
    await visible(page.getByText(/上次登录在这个浏览器里留下 1 条未提交的草稿/));
    await page.getByRole('link', { name: '前往处理', exact: true }).click();
    const historyPanel = page.locator('section').filter({ has: page.getByRole('heading', { name: '上次登录留下的内容', exact: true }) });
    await visible(historyPanel.getByText(/本浏览器 1 条/));
    check(!await historyPanel.getByText(/待上传录音|内容不在这个浏览器里/).count());
    const openDraft = historyPanel.getByRole('button', { name: '打开', exact: true });
    await historyPanel.getByLabel('取回内容用的当前密码').fill(password);
    check(await openDraft.isDisabled() && writes('/me/cache-recover') === 0);
    await historyPanel.getByLabel('我确认处理自己之前登录留下的内容').check();
    const [proof, release] = await Promise.all([posted('/auth/reauth'), posted('/me/cache-recover'), openDraft.click()]);
    check(proof.ok() && release.ok() && proof.request().postDataJSON().operation.purpose === 'recoverCache');
    const grant = release.request().postDataJSON();
    check(grant.scope === 'drafts' && grant.recovery_confirmed === true && grant.device_id !== grant.source_device_id
      && grant.class_session_id === null && !('capture_epoch_id' in grant));
    await visible(historyPanel.getByText('已打开，最多可查看 30 分钟。', { exact: true }));
    check(writes('/sync/operations') === synced);
    done();
    step('draft-recovery-export');
    const [draftFile] = await Promise.all([page.waitForEvent('download'), historyPanel.getByRole('button', { name: '导出为文件' }).click()]);
    try { check((await readFile(await draftFile.path(), 'utf8')).includes(edited)); }
    finally { await draftFile.delete(); }
    check(writes('/sync/operations') === synced);
    done();
    step('draft-recovery-submit');
    const [push] = await Promise.all([posted('/sync/operations'), historyPanel.getByRole('button', { name: '提交全部' }).click()]);
    check(push.ok() && push.request().postDataJSON().operations.length === 1);
    await visible(historyPanel.getByText(/1 条已提交/));
    await go('/account/security');
    await visible(historyPanel.getByText(/已没有待提交的草稿/));
    await historyPanel.getByLabel('取回内容用的当前密码').fill(password);
    await historyPanel.getByLabel('我确认处理自己之前登录留下的内容').check();
    await openDraft.click();
    await visible(historyPanel.getByRole('button', { name: '完成', exact: true }));
    const [resolution] = await Promise.all([posted('/me/cache-recovery/' + grant.key_id + '/resolve'),
      historyPanel.getByRole('button', { name: '完成', exact: true }).click()]);
    check(resolution.ok() && (await resolution.json()).outcome === 'synced');
    await visible(page.getByText('已处理完毕，本浏览器里的旧内容已清除。', { exact: true }));
    await go(note);
    await visible(page.getByText(edited, { exact: true }).first());
    check(writes('/sync/operations') === synced + 1 && writes('/me/cache-recover') === 2);
    check(!await page.getByText(/上次登录在这个浏览器里留下/).count());
    done();
    step('note-version-mark');
    await button('重点').click();
    await field('标记备注（可选）').fill('复习折现计算');
    const [createdMark] = await Promise.all([posted('/class-sessions/' + classId + '/marks'), button('保存标记').click()]);
    check(createdMark.ok());
    const mark = await createdMark.json();
    check(mark.anchor.kind === 'review_revision' && mark.anchor.document_id === noteId && mark.kind === 'important');
    await visible(page.getByText('标记已保存', { exact: true }));
    await page.getByRole('link', { name: '查看课堂标记' }).click();
    await visible(page.getByText('复习折现计算', { exact: true }));
    await button('编辑标记').click();
    await field('标记备注').fill('已核对折现过程');
    await field('已理解此标记').check();
    await button('保存修改').click();
    await visible(page.getByText('已核对折现过程', { exact: true }));
    await page.getByRole('link', { name: '查看标记版本' }).click();
    await visible(page.getByText(edited, { exact: true }).first());
    check(new URL(page.url()).searchParams.get('revision') === mark.anchor.revision_id);
    done();
    step('note-rename');
    const newTitle = '复利和现值推导';
    await button('修改标题').click();
    await field('笔记标题').fill(newTitle);
    await button('保存标题').click();
    await visible(page.getByText(newTitle, { exact: true }).first());
    await go(note);
    await visible(page.getByText(newTitle, { exact: true }).first());
    await visible(page.getByText(edited, { exact: true }).first());
    done();
    step('tasks');
    await go('/tasks');
    await visible(page.getByText('暂无处理任务', { exact: true }));
    done();
    step('note-transfer');
    await go('/settings/data');
    const imported = '原文\r\n<img src="https://example.invalid/no.png">';
    await page.locator('#transfer-classroom').selectOption({ value: classId });
    await page.locator('#note-file').setInputFiles({
      name: 'note.md', mimeType: 'text/markdown', buffer: Buffer.from(imported),
    });
    const preview = page.getByTestId('note-preview');
    await visible(preview);
    check(!await preview.locator('img').count() && (await preview.textContent()).includes('<img src='));
    await page.locator('#import-title').fill('课堂导入');
    const noteWrites = () => report.calls.filter(([method, path]) => method === 'POST' && path === '/review-documents').length;
    const beforeImport = noteWrites();
    await button('核对导入').click();
    await page.getByRole('dialog', { name: '确认导入笔记' }).getByRole('button', { name: '取消' }).click();
    await visible(preview);
    check(noteWrites() === beforeImport);
    await button('核对导入').click();
    await button('确认导入为新笔记').click();
    const importedLink = page.getByRole('link', { name: '打开新笔记' });
    await visible(importedLink);
    const importedId = (await importedLink.getAttribute('href')).split('/').at(-1);
    check(/^[a-f0-9-]{36}$/.test(importedId) && importedId !== noteId && noteWrites() === beforeImport + 1);
    await page.locator('#export-note').selectOption({ value: importedId });
    await page.locator('#export-revision').selectOption({ index: 1 });
    for (const format of ['Markdown', 'TXT']) {
      const [file] = await Promise.all([page.waitForEvent('download'), button('下载 ' + format).click()]);
      try {
        check(file.suggestedFilename().endsWith(format === 'Markdown' ? '.md' : '.txt'));
        check((await readFile(await file.path())).equals(Buffer.from(imported)));
      } finally { await file.delete(); }
    }
    done();
    step('student-admin-denied');
    await go('/admin/users');
    await visible(page.getByTestId('admin-denied'));
    const readsBeforeDenial = cloudCalls().length;
    await go('/admin/api');
    await visible(page.getByTestId('admin-denied'));
    check(!await page.locator('#cloud-secret').count() && !await button('配置实时转写').count());
    check(cloudCalls().length === readsBeforeDenial);
    check(!report.calls.some(([, path]) => path.startsWith('/admin/')));
    done();
    step('lesson-audio-upload');
    const lessonDocs = [];
    {
      // Only the two cloud providers are simulated. Classroom creation, both
      // saves and every read use the isolated PostgreSQL-backed application.
      const subject = '债券的利率风险';
      await go('/classrooms');
      await page.locator('#class-course').selectOption({ label: '金融学基础' });
      await page.locator('#class-title').fill(subject);
      await button('创建并进入课堂').click();
      await page.waitForURL('**/classrooms/*/live');
      const lesson = new URL(page.url()).pathname.split('/').at(-2);
      check(/^[a-f0-9-]{36}$/.test(lesson) && lesson !== classId);
      const review = '/classrooms/' + lesson + '/review';
      const before = noteWrites();
      const pcm = Buffer.alloc(38_400);
      for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(1000 * Math.sin(i * Math.PI / 20)), i * 2);
      const wave = Buffer.alloc(44);
      wave.write('RIFF'); wave.writeUInt32LE(36 + pcm.length, 4); wave.write('WAVEfmt ', 8);
      wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
      wave.writeUInt32LE(16_000, 24); wave.writeUInt32LE(32_000, 28);
      wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
      wave.write('data', 36); wave.writeUInt32LE(pcm.length, 40);
      const asr = { configured: true, host: 'dashscope.aliyuncs.com', model: 'fun-asr-realtime', revision: 2, api_url: null };
      const ai = { ...localModel, revision: 3 };
      const stream = '9d180d10-e780-4165-a5da-a27d2ef2c46b';
      const finals = ['利率变化会影响债券定价。', '收益率上行时，固定现金流的现值下降。'];
      const summary = '固定现金流的折现率与债券价格反向变动。';
      const endpoint = origin + api + '/alpha-cloud/';
      const requests = [];
      let authorized = false;
      const routed = async route => {
        const req = route.request();
        const path = req.url().slice(endpoint.length);
        if (req.method() === 'GET' && path === 'status') return route.fulfill({ json: { asr, ai } });
        const reject = () => { report.errors.push('unexpected lesson request'); return route.abort(); };
        if (!authorized || req.method() !== 'POST') return reject();
        const index = requests.length;
        requests.push(path);
        const prefix = 'streams/' + stream + '/';
        if (path !== ['open', prefix + 'frames/0', prefix + 'frames/1', prefix + 'finish', 'ask'][index]) return reject();
        if (index === 0 || index === 4) {
          const body = req.postDataJSON(), selected = index === 0 ? asr : ai;
          if (body.confirmed !== true || body.consent !== 'alpha-cloud-v2' || body.class_session_id !== lesson
            || body.host !== selected.host || body.model !== selected.model || body.revision !== selected.revision) return reject();
          if (index === 0) return route.fulfill({ json: { stream_id: stream } });
          if (noteWrites() !== before + 1 || body.context !== finals.join('\n') || !body.question.includes('课堂笔记')) return reject();
          return route.fulfill({ json: { answer: summary + '\n【本段完】', reasoning_content: '模拟推理禁止入库' } });
        }
        if (index === 3) return route.fulfill({ json: { partial: '', finals: finals.slice(1) } });
        const frame = req.postDataBuffer();
        if (!frame?.equals(index === 1 ? pcm.subarray(0, 32_000) : pcm.subarray(32_000))) return reject();
        return route.fulfill({ json: { partial: '待定片段禁止入库', finals: index === 1 ? finals.slice(0, 1) : [] } });
      };
      // Never continue a provider request. Unmatched requests are still
      // subject to the existing context-level origin and endpoint guards.
      await page.route(endpoint + '**', routed);
      await button('上传录音').click();
      const upload = page.getByRole('dialog', { name: '上传录音', exact: true });
      await upload.locator('input[type="file"]').setInputFiles({
        name: '课堂样本.wav', mimeType: 'audio/wav', buffer: Buffer.concat([wave, pcm]),
      });
      const permitted = upload.getByRole('checkbox', { name: /已获发言者许可/ });
      const submit = upload.getByRole('button', { name: '转写并生成笔记', exact: true });
      await visible(permitted);
      await visible(submit);
      check(!await permitted.isChecked() && await submit.isDisabled());
      check(!await upload.getByRole('checkbox', { name: /切到后台时继续处理/ }).isChecked());
      const notice = await upload.innerText();
      check([asr.host, asr.model, ai.host, ai.model].every(item => notice.includes(item)));
      await snap('lesson-upload');
      await page.setViewportSize({ width: 390, height: 844 });
      await snap('lesson-upload-mobile');
      await page.setViewportSize({ width: 1440, height: 940 });
      await permitted.check();
      check(requests.length === 0 && noteWrites() === before && await page.evaluate(() => !window.captureStats.length));
      authorized = true;
      await submit.click();
      const view = button('查看本课资料');
      await visible(view);
      authorized = false;
      check(requests.length === 5 && noteWrites() === before + 2 && await page.evaluate(() => !window.captureStats.length));
      await snap('lesson-complete');
      await view.click();
      await page.waitForURL(origin + review);
      done();
      step('lesson-persistence');
      await go(review);
      const docs = page.getByTestId('class-review-list');
      await visible(docs);
      check(await docs.getByRole('listitem').count() === 2);
      for (const prefix of ['录音转写', 'AI 课堂笔记']) {
        const row = docs.getByRole('listitem').filter({ hasText: prefix + ' · ' + subject });
        const id = await row.getAttribute('data-document-id');
        check(/^[a-f0-9-]{36}$/.test(id) && !lessonDocs.includes(id));
        lessonDocs.push(id);
      }
      await snap('lesson-materials');
      for (const [index, id] of lessonDocs.entries()) {
        await go('/review/items/' + id);
        const reader = page.getByTestId('reader');
        await visible(reader);
        const text = await reader.innerText();
        check(!/待定片段禁止入库|模拟推理禁止入库/.test(text));
        check(index === 0 ? finals.every(line => text.includes(line)) && !text.includes(summary) : text.includes(summary));
      }
      done();
      step('lesson-end-prompt');
      await go(review);
      await page.getByRole('link', { name: '返回课堂', exact: true }).click();
      await button('结束课堂').click();
      await button('结束并去复习').click();
      const prompt = page.getByRole('dialog', { name: '生成本节课的课堂笔记？', exact: true });
      await visible(prompt);
      await snap('lesson-end');
      await prompt.getByRole('button', { name: '暂不生成', exact: true }).click();
      await page.waitForURL(origin + review);
      await visible(docs);
      check(await docs.getByRole('listitem').count() === 2 && requests.length === 5 && noteWrites() === before + 2);
      check(await page.evaluate(() => !window.captureStats.length));
      await page.unroute(endpoint + '**', routed);
      report.lesson = { simulatedProviders: true, frames: 2, tail: true, asks: 1, savedAndReadBack: lessonDocs.length,
        skippedOnExit: true, microphoneRequests: 0 };
    }
    done();
    let adminPassword;
    for (const account of [second, admin]) {
      step(account.role + '-activation');
      page = await fresh();
      await page.goto('/');
      const activated = await activate(account);
      if (account === admin) adminPassword = activated;
      done();
      step(account.role + '-isolation');
      check(!await page.getByText(title, { exact: true }).count());
      check(!await page.getByText(newTitle, { exact: true }).count());
      for (const isolatedId of [noteId, ...lessonDocs]) check(await page.evaluate(async id => {
        const base = '/api/web/v1';
        const session = await fetch(base + '/auth/session', { cache: 'no-store', redirect: 'error' });
        const { csrf_token } = await session.json();
        const response = await fetch(base + '/review-documents/' + id, {
          headers: { 'X-CSRF-Token': csrf_token }, cache: 'no-store', redirect: 'error',
        });
        return response.status;
      }, isolatedId) === 404);
      done();
    }
    step('admin-read');
    await nav('运营').click();
    await visible(page.getByTestId('admin-users'));
    check(await page.getByTestId('admin-users').locator('tbody tr').count() > 0);
    const userRow = account => page.getByTestId('admin-users').locator('tbody tr')
      .filter({ has: page.getByText(account.login, { exact: true }) });
    const target = userRow(second);
    const adminRow = userRow(admin);
    await visible(adminRow);
    await visible(target);
    check(await adminRow.getByRole('button', { name: /停用|恢复/ }).count() === 0);
    const quotaPanel = page.getByTestId('admin-quota');
    const readUsage = async row => {
      const id = (await row.getAttribute('data-testid')).slice('admin-user-'.length);
      check(/^[a-f0-9-]{36}$/.test(id));
      check(!await row.getByRole('button', { name: /额度|追加/ }).count());
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + api + '/admin/users/' + id + '/quota'
          && r.request().method() === 'GET'),
        row.getByRole('button', { name: /用量/ }).click(),
      ]);
      check(response.ok());
      const { buckets } = await response.json();
      await visible(quotaPanel.getByTestId('admin-bucket-summary_month_count'));
      check(await quotaPanel.locator('tbody tr').count() === buckets.length);
      check(!await quotaPanel.getByRole('button', { name: /追加|调整/ }).count());
      check(!await page.locator('#quota-amount').count());
      const headers = await quotaPanel.getByRole('columnheader').allTextContents();
      check(headers.join('|') === '用量|周期|已结算|处理中|结果未知');
      for (const item of buckets) {
        const cells = await quotaPanel.getByTestId('admin-bucket-' + item.kind).getByRole('cell').allTextContents();
        const units = value => item.kind.endsWith('_ms') ? (value / 1000) + ' 秒' : value + ' 次';
        check(cells.length === 5 && cells[2] === units(item.settled)
          && cells[3] === units(item.reserved + item.submitted) && cells[4] === units(item.unknown));
      }
      await quotaPanel.getByRole('button', { name: '收起' }).click();
      await quotaPanel.waitFor({ state: 'hidden' });
      return JSON.stringify(buckets.map(item => [item.kind, item.period_start, item.settled,
        item.reserved, item.submitted, item.unknown]).sort());
    };
    const adminUsage = await readUsage(adminRow);
    await go('/admin/invites');
    await visible(page.getByRole('heading', { name: '邀请' }).first());
    check(!await page.getByRole('button', { name: /创建邀请|重新签发|撤销/ }).count());
    await go('/admin/runtime');
    const switches = page.getByTestId('admin-switches');
    await visible(switches);
    check(await switches.getByRole('checkbox').count() > 0 && !await switches.locator('input:enabled').count());
    check(!await button('保存变更').count());
    await snap('admin-runtime');
    done();
    step('admin-usage');
    await go('/admin/usage');
    await visible(page.getByTestId('provider-usage'));
    await visible(page.getByTestId('provider-usage-totals'));
    check(report.calls.some(([method, path, status]) =>
      method === 'GET' && path === '/alpha-cloud/usage' && status === 200));
    const meter = page.getByTestId('provider-usage');
    const total = async () => (await meter.locator('tfoot td > span:last-child').allTextContents()).join('|');
    check(await total() === '64|23|87|5|2|1|0');
    await meter.getByRole('combobox', { name: '汇总方式' }).selectOption('model');
    check(await meter.locator('tbody tr').count() === 2);
    await snap('admin-usage');
    await meter.getByRole('combobox', { name: '筛选模型' }).selectOption({ label: '转写 · sample-asr' });
    check(await total() === '—|—|—|5|1|1|0');
    await meter.getByRole('combobox', { name: '汇总方式' }).selectOption('day');
    check(await meter.locator('tbody tr').count() === 1);
    const columns = (await meter.locator('thead th').allTextContents()).slice(1);
    check(columns.length === 7 && !await meter.locator('td [aria-hidden="true"]:visible').count());
    await page.setViewportSize({ width: 390, height: 900 });
    for (const part of ['tbody', 'tfoot']) {
      const mobile = await meter.locator(part + ' td [aria-hidden="true"]:visible').allTextContents();
      check(mobile.length === columns.length && mobile.every((text, i) => text === columns[i]));
    }
    check(await total() === '—|—|—|5|1|1|0');
    check(await meter.evaluate(node => node.scrollWidth <= node.clientWidth));
    await snap('admin-usage-mobile');
    await page.setViewportSize({ width: 1440, height: 940 });
    await go('/admin/users');
    await visible(target);
    const targetId = (await target.getAttribute('data-testid')).slice('admin-user-'.length);
    check(/^[a-f0-9-]{36}$/.test(targetId));
    const adminWrites = () => report.calls.filter(([method, path]) => method !== 'GET' && path.startsWith('/admin/'));
    const next = button('下一步：验证身份');
    const perform = button('验证并执行');
    const act = async (method, path) => {
      await next.click();
      await visible(perform);
      check(await perform.isDisabled());
      await field('当前密码').fill(adminPassword);
      await field('验证器中的 6 位验证码').fill('12345');
      check(await perform.isDisabled());
      // Each privileged action consumes its own TOTP window. No simulated
      // proof, time override or bypass of the real HTTP reauthentication.
      await delay(30_500 - Date.now() % 30_000);
      await field('验证器中的 6 位验证码').fill(totp(admin.totp));
      const [verified, receipt] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + api + '/auth/reauth' && r.request().method() === 'POST'),
        page.waitForResponse(r => r.url() === origin + api + path && r.request().method() === method),
        perform.click(),
      ]);
      check(verified.ok() && receipt.ok());
      const proof = verified.request().postDataJSON().operation;
      const request = receipt.request();
      check(proof.candidate_parameters.idempotency_key === await request.headerValue('Idempotency-Key'));
      check(!!await request.headerValue('X-Reauth-Token') && !!await request.headerValue('X-CSRF-Token'));
      check(JSON.stringify(proof.candidate_parameters.body) === JSON.stringify(request.postDataJSON()));
      await page.getByTestId('admin-action').waitFor({ state: 'hidden' });
      return receipt.json();
    };
    done();

    step('admin-cancel');
    const studentAction = name => target.getByRole('button', { name, exact: true });
    await studentAction('停用').click();
    check(await next.isDisabled());
    await field('操作理由').fill('   ');
    check(await next.isDisabled());
    await field('操作理由').fill('核验取消不提交');
    await next.click();
    await button('取消').click();
    check(adminWrites().length === 0);
    done();
    step('admin-disable');
    await studentAction('停用').click();
    await field('操作理由').fill('验证内测学生临时停用');
    const disabled = await act('PATCH', '/admin/users/' + targetId);
    check(disabled.id === targetId && disabled.status === 'disabled' && disabled.role === 'student');
    await visible(studentAction('恢复'));
    check(!await target.getByRole('button', { name: /用量|额度/ }).count());
    done();
    step('admin-restore');
    await studentAction('恢复').click();
    await field('操作理由').fill('临时停用验证完成，恢复登录');
    const restored = await act('PATCH', '/admin/users/' + targetId);
    check(restored.id === targetId && restored.status === 'active' && restored.revision > disabled.revision);
    await visible(studentAction('停用'));
    done();
    step('admin-quota');
    const studentUsage = await readUsage(target);
    await go('/admin/users');
    await visible(target);
    check(await readUsage(target) === studentUsage);
    check(await readUsage(adminRow) === adminUsage);
    check(adminWrites().length === 2 && adminWrites().every(([method, path]) =>
      method === 'PATCH' && path === '/admin/users/:id'));
    check(!report.calls.some(([, path]) => path === '/admin/quota-adjustments'));
    done();
    step('admin-api-read');
    await page.getByRole('link', { name: 'API 设置', exact: true }).click();
    await page.waitForURL('**/admin/api');
    const transcription = page.getByRole('region', { name: '实时转写', exact: true });
    const questions = page.getByRole('region', { name: 'AI 问答', exact: true });
    await visible(transcription.getByText('未配置', { exact: true }));
    await visible(questions.getByText('未配置', { exact: true }));
    await visible(transcription.getByText('wss://dashscope.aliyuncs.com/api-ws/v1/inference', { exact: true }));
    await visible(questions.getByText('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', { exact: true }));
    await button('配置 AI 问答').click();
    check(await field('模型名称').inputValue() === 'qwen-plus');
    await snap('api-settings');
    await field('API URL').fill('https://api.deepseek.com');
    await field('模型名称').fill('deepseek-flash');
    await visible(page.getByText('https://api.deepseek.com/chat/completions', { exact: true }));
    await snap('deepseek-url');
    const keyInput = field('新的 API Key');
    const sampleKey = 'mock._-' + randomBytes(24).toString('hex');
    // Only Chromium's headless shell has a guaranteed non-platform clipboard.
    // Fail closed before the first shortcut if a different browser is used.
    check(browser.version() === '156.0.8078.4' && shell === join(process.env.PLAYWRIGHT_BROWSERS_PATH,
      'chromium_headless_shell-1248', 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'));
    await keyInput.evaluate((node, value) => {
      const source = document.createElement('input');
      source.id = 'synthetic-copy-source';
      source.value = value;
      node.after(source);
      source.select();
      node.addEventListener('paste', event => { window.trustedPaste = event.isTrusted; }, { once: true });
    }, sampleKey);
    await page.keyboard.press('Control+c');
    await page.locator('#synthetic-copy-source').evaluate(node => node.remove());
    await keyInput.focus();
    await page.keyboard.press('Control+v');
    check(await page.evaluate(() => window.trustedPaste === true));
    check(await keyInput.inputValue() === sampleKey && writes('/alpha-cloud/configuration') === 0);
    await keyInput.fill('');
    await context.grantPermissions(['clipboard-read'], { origin });
    await button('粘贴 API Key').click();
    await visible(page.getByText('已粘贴，尚未保存。', { exact: true }));
    check(await keyInput.inputValue() === sampleKey);
    await context.clearPermissions();
    report.keyPaste = { trustedShortcut: true, button: true, synthetic: true, headlessShell: true };
    await keyInput.fill('');
    const buttonKey = 'mock-' + randomBytes(24).toString('hex');
    await page.evaluate(value => {
      window.clipboardReads = 0;
      Object.defineProperty(navigator, 'clipboard', {
        value: { readText: async () => { window.clipboardReads++; return value; } },
      });
    }, buttonKey);
    // Synthetic paste has no default insertion. Only the application's own
    // handler can change the value, including replacing a partial selection.
    const paste = text => keyInput.evaluate((node, value) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', value);
      return !node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true, bubbles: true }));
    }, text);
    check(await paste(' \t' + sampleKey + '\r\n'));
    check(await keyInput.inputValue() === sampleKey && await keyInput.getAttribute('type') === 'password');
    await keyInput.evaluate(node => node.setSelectionRange(4, 7));
    check(await paste('_-.'));
    const editedKey = 'mock_-.' + sampleKey.slice(7);
    check(await keyInput.inputValue() === editedKey);
    check(await paste('first\nsecond'));
    await visible(page.locator('#cloud-key-error'));
    check(await keyInput.inputValue() === editedKey && await keyInput.getAttribute('aria-invalid') === 'true');
    check(await page.evaluate(() => window.clipboardReads) === 0);
    await button('粘贴 API Key').click();
    await visible(page.getByText('已粘贴，尚未保存。', { exact: true }));
    check(await page.evaluate(() => window.clipboardReads) === 1);
    check(await keyInput.inputValue() === buttonKey && await keyInput.getAttribute('aria-invalid') === 'false');
    check(writes('/alpha-cloud/configuration') === 0);
    await field('模型名称').fill('deepseek-chat');
    check(await keyInput.inputValue() === '');
    check(await paste(sampleKey) && await keyInput.inputValue() === sampleKey);
    await field('API URL').fill('https://chat.example.org/v1/chat/completions');
    check(await keyInput.inputValue() === '');
    await field('模型名称').fill('org/assist-v2');
    await field('新的 API Key').fill('mock-' + randomBytes(22).toString('hex'));
    await field('API URL').fill('https://chat.example.org/v2/chat/completions');
    check(await field('新的 API Key').inputValue() === '');
    await button('恢复百炼默认值').click();
    check(await field('模型名称').inputValue() === 'qwen-plus');
    check(await field('API URL').inputValue() === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    await button('取消').click();
    check(writes('/alpha-cloud/configuration') === 0);
    done();

    step('admin-api-save');
    // The app consumes this response with a stream reader. Chromium can
    // discard a streamed body before Playwright asks for a second copy over
    // DevTools. Tee only the synthetic configuration response in this tab,
    // observing the same POST without replaying or recording credentials.
    await page.addInitScript(endpoint => {
      const send = window.fetch;
      window.fetch = async function (input, init) {
        const response = await send.call(this, input, init);
        if (response.url === endpoint && init?.method === 'POST') {
          const copy = response.clone();
          window.configurationReply = copy.json().catch(() => null);
        }
        return response;
      };
    }, origin + api + '/alpha-cloud/configuration');
    await go('/admin/api');
    await visible(transcription.getByText('未配置', { exact: true }));
    const model = 'org/custom-asr:2';
    const customUrl = 'wss://voice.example.org/api-ws/v1/inference';
    const synthetic = 'sk-vm._-' + randomBytes(32).toString('hex');
    const operations = new Set();
    const submitCloud = async (disable, revision) => {
      await field('管理员当前密码').fill(adminPassword);
      await delay(30_500 - Date.now() % 30_000);
      const code = totp(admin.totp);
      await field('验证器中的 6 位验证码').fill(code);
      const [receipt] = await Promise.all([
        posted('/alpha-cloud/configuration'),
        button(disable ? '确认禁用实时转写' : '验证并保存').click(),
      ]);
      const request = receipt.request();
      const op = await request.headerValue('Idempotency-Key');
      check(receipt.status() === 200 && /^[a-f0-9-]{36}$/.test(op) && !operations.has(op));
      operations.add(op);
      check(!!await request.headerValue('X-CSRF-Token'));
      const data = request.postDataJSON();
      check(data.kind === 'asr' && data.model === model && data.revision === revision
        && data.api_url === customUrl && data.price_confirmed === !disable
        && data.key === (disable ? null : synthetic) && data.password === adminPassword && data.mfa_code === code);
      await visible(transcription.getByText(disable ? '已禁用' : '已配置', { exact: true }));
      const saved = await page.evaluate(() => window.configurationReply);
      check(!!saved);
      check(Object.keys(saved).sort().join() === 'ai,asr');
      for (const item of [saved.ai, saved.asr]) check(Object.keys(item).sort().join() === 'api_url,configured,host,model,revision');
      check(saved.asr.configured === !disable && saved.asr.revision === revision + 1 && saved.asr.model === model
        && saved.asr.host === 'voice.example.org' && saved.asr.api_url === customUrl
        && !saved.ai.configured && saved.ai.revision === 0 && saved.ai.model === 'qwen-plus');
      check(!await page.locator('#cloud-secret').count() && !((await page.content()).includes(synthetic)));
      await go('/admin/api');
      await visible(transcription.getByText('版本 ' + (revision + 1), { exact: true }));
      await visible(transcription.getByText(disable ? '已禁用' : '已配置', { exact: true }));
    };
    await button('配置实时转写').click();
    await field('API URL').fill(customUrl);
    await field('模型名称').fill(model);
    await page.locator('#cloud-price').check();
    const secret = field('新的 API Key');
    check(await secret.evaluate(input => input.type === 'password' && input.autocomplete === 'off'
      && input.form === null && input.value === ''));
    await secret.fill(synthetic);
    await button('验证并保存').click();
    await visible(page.getByText(/请填写当前密码和验证器/));
    check(writes('/alpha-cloud/configuration') === 0);
    await submitCloud(false, 0);
    done();
    step('admin-api-disable');
    await button('修改实时转写').click();
    check(await field('API URL').inputValue() === customUrl && await field('模型名称').inputValue() === model);
    check(await secret.inputValue() === '' && await field('管理员当前密码').inputValue() === '');
    await button('取消').click();
    await button('禁用实时转写').click();
    await button('取消').click();
    check(writes('/alpha-cloud/configuration') === 1);
    await button('禁用实时转写').click();
    check(!await secret.count());
    await submitCloud(true, 1);
    check(writes('/alpha-cloud/configuration') === 2);
    done();
    step('admin-site');
    await go('/admin/site');
    await visible(field('全站累计发信上限'));
    await snap('admin-site');
    await field('重发间隔（秒）').fill('0');
    check(await button('保存设置').isDisabled());
    await field('重发间隔（秒）').fill('60');
    await page.setViewportSize({ width: 390, height: 900 });
    await snap('admin-site-mobile');
    await button('云服务').click();
    await visible(field('实时转写（元）'));
    check(await button('保存设置').isDisabled() && await button('帮助内容').isEnabled());
    await field('问答次数').fill('3');
    check(await button('帮助内容').isDisabled());
    await field('问答次数').fill('0');
    check(await button('保存设置').isDisabled() && await button('帮助内容').isEnabled());
    await page.setViewportSize({ width: 320, height: 760 });
    await snap('admin-cloud-mobile');
    await page.setViewportSize({ width: 1440, height: 940 });
    await button('帮助内容').click();
    await button('常见问题').click();
    await field('问题 1').fill('浏览器验证问题');
    await button('预览').click();
    await page.getByTestId('help-reader').getByRole('button', { name: '常见问题' }).click();
    await visible(page.getByTestId('help-reader').getByText('浏览器验证问题', { exact: true }));
    await button('返回编辑').click();
    await button('发布帮助').click();
    await button('取消').click();
    check(writes('/alpha-cloud/publish') === 0);
    await button('发布帮助').click();
    await field('当前密码').fill(adminPassword);
    await delay(30_500 - Date.now() % 30_000);
    await field('验证器中的 6 位验证码').fill(totp(admin.totp));
    const [publication] = await Promise.all([posted('/alpha-cloud/publish'), button('验证并保存').click()]);
    check(publication.status() === 200 && writes('/alpha-cloud/publish') === 1);
    await visible(page.getByText('帮助内容已发布。'));
    await go('/settings/help');
    await button('常见问题').click();
    await visible(page.getByText('浏览器验证问题', { exact: true }));
    await snap('help-questions');
    adminPassword = undefined;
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
