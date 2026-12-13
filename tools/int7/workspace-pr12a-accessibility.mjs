// Supplemental PR-12a production-browser probes. Not a first-run score or a WCAG verdict.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openWorkspace } from './workspace-session.mjs';

const link = (scope, name) => scope.getByRole('link', { name, exact: true });
const button = (scope, name) => scope.getByRole('button', { name, exact: true });
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true });
const courseName = page => page.getByLabel('课程名称（必填）', { exact: true });
const barStop = page => button(page.getByTestId('capture-bar'), '结束');
const mobile = { width: 320, height: 800 };
const desktop = { width: 1440, height: 900 };

async function onScreen(target) {
  await expect(target).toBeInViewport();
  // Sample inside the current visible box. Do not scroll a hidden control into view.
  await expect.poll(() => target.evaluate(element => {
    const r = element.getBoundingClientRect();
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    const w = Math.min(innerWidth, r.right) - x, h = Math.min(innerHeight, r.bottom) - y;
    const points = [.2, .5, .8];
    return w > 0 && h > 0 && points.some(i => points.some(j =>
      element.contains(document.elementFromPoint(x + i * w, y + j * h))));
  })).toBe(true);
}

async function tabTo(page, target) {
  await expect(target).toBeVisible();
  // Bound the search by the DOM size. No scripted focus or forced click.
  const bound = await page.locator('button,a,input,select,textarea,[tabindex],[contenteditable]').count() + 2;
  for (let i = 0; i < bound; i++) {
    if (await target.evaluate(element => element.matches(':focus-visible'))) break;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused();
  assert.ok(await target.evaluate(element => element.matches(':focus-visible')));
  await onScreen(target);
}

async function modalCycle(page, modal, trigger) {
  await expect(modal).toBeVisible();
  const within = () => modal.evaluate(root => root.contains(document.activeElement));
  await expect.poll(within).toBe(true);
  const controls = await modal.locator('button,a,input,select,textarea,[tabindex]').count();
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i <= controls; i++) {
      await page.keyboard.press(key);
      assert.ok(await within());
    }
  }
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(trigger).toBeFocused();
  await onScreen(trigger);
}

async function dashboard(page) {
  await page.goto('/dashboard');
  await expect(page.getByTestId('dashboard')).toContainText('Synthetic course');
}

async function keyboard({ page, details, shot }) {
  details.stage = 'skip';
  await dashboard(page);
  await tabTo(page, link(page, '跳至主要内容'));
  await shot('skip');
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();
  details.stage = 'palette';
  await dashboard(page);
  const trigger = link(page.getByTestId('header-actions'), '搜索');
  await tabTo(page, trigger);
  await page.keyboard.press('Control+k');
  const modal = dialog(page, '搜索');
  await expect(modal.getByRole('searchbox', { name: '关键词' })).toBeFocused();
  await shot('palette');
  await modalCycle(page, modal, trigger);
}

async function courseForm({ page, details }) {
  details.stage = 'required-name';
  await page.goto('/courses/new');
  const name = courseName(page);
  await tabTo(page, name);
  await page.keyboard.press('Enter');
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(name).toHaveAccessibleDescription('请输入课程名称。');
  await onScreen(name);
}

async function cancelDelete({ page, doc, api, details, shot }) {
  details.stage = 'delete-preview';
  const { course_id: id } = await api('/class-sessions/' + doc.class_session_id);
  await page.goto('/courses/' + id + '/overview');
  const trigger = button(page.getByTestId('course-detail'), '删除…');
  await tabTo(page, trigger);
  await page.keyboard.press('Enter');
  const modal = page.getByRole('dialog', { name: /删除课程.*Synthetic course/ });
  await expect(button(modal, '确认删除')).toBeEnabled();
  await shot('preview');
  await modalCycle(page, modal, trigger);
  assert.equal(details.deletes, 0);
  assert.equal((await api('/courses/' + id)).name, 'Synthetic course');
}

async function doubleText(page, target) {
  const size = () => target.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  const original = await size();
  await page.evaluate(async () => {
    await document.fonts.ready;
    const nodes = Array.from(document.querySelectorAll('body,body *'));
    const sizes = nodes.map(node => parseFloat(getComputedStyle(node).fontSize));
    nodes.forEach((node, index) => {
      if (Number.isFinite(sizes[index])) node.style.setProperty('font-size', 2 * sizes[index] + 'px', 'important');
    });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect.poll(size).toBeCloseTo(original * 2, 1);
  await expect(target).toBeVisible();
}

// Sample the actual backdrop under selected and unselected mobile text. Black/white
// masks locate glyphs only. Antialiased edge pixels do not supply the foreground.
async function labelContrast(label) {
  const raster = color => label.screenshot({ animations: 'disabled', style:
    '[data-testid="mobile-nav"] a > span { -webkit-text-fill-color: ' + color + ' !important }' });
  const background = await raster('transparent');
  const black = await raster('black');
  const white = await raster('white');
  if (!background.equals(await raster('transparent'))) return { manual: 'moving-background' };
  return label.evaluate(async (element, layers) => {
    for (let el = element; el; el = el.parentElement) {
      const css = getComputedStyle(el);
      if (css.opacity !== '1' || css.filter !== 'none' || css.mixBlendMode !== 'normal') {
        return { manual: 'group-effects' };
      }
    }
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const pixels = [];
    for (const encoded of layers) {
      const png = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
      if (pixels.length && (bitmap.width !== canvas.width || bitmap.height !== canvas.height)) {
        bitmap.close();
        return { manual: 'unstable-label' };
      }
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      pixels.push(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
    }
    const style = getComputedStyle(element);
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = style.webkitTextFillColor;
    ctx.fillRect(0, 0, 1, 1);
    const fg = ctx.getImageData(0, 0, 1, 1).data;
    if (fg[3] !== 255 || style.textShadow !== 'none') return { manual: 'non-solid-text' };
    const lin = byte => byte / 255 <= .04045 ? byte / (255 * 12.92) : ((byte / 255 + .055) / 1.055) ** 2.4;
    const lum = (p, i) => .2126 * lin(p[i]) + .7152 * lin(p[i + 1]) + .0722 * lin(p[i + 2]);
    const [bg, dark, light] = pixels;
    let minimum = Infinity, samples = 0;
    const foreground = lum(fg, 0);
    for (let i = 0; i < bg.length; i += 4) {
      if (light[i] === dark[i] && light[i + 1] === dark[i + 1] && light[i + 2] === dark[i + 2]) continue;
      const backdrop = lum(bg, i);
      minimum = Math.min(minimum, (Math.max(foreground, backdrop) + .05) / (Math.min(foreground, backdrop) + .05));
      samples++;
    }
    const px = parseFloat(style.fontSize);
    const required = px >= 24 || (px >= 14 * 4 / 3 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    return samples ? { samples, minimum, px, required } : { manual: 'no-glyph-mask' };
  }, [background, black, white].map(image => image.toString('base64')));
}

const overflow = page => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
async function reflow({ page, doc, seedBody, shot, details }, theme) {
  await page.emulateMedia({ colorScheme: theme === 'night' ? 'dark' : 'light' });
  await page.setViewportSize(mobile);
  const nav = page.getByTestId('mobile-nav');
  details.pages = {};
  for (const [key, path, ready] of [
    ['home', '/dashboard', () => expect(page.getByTestId('dashboard')).toContainText('Synthetic course')],
    ['reader', '/review/items/' + doc.id, () => expect(page.getByTestId('reader')).toContainText(seedBody)],
    ['appearance', '/settings/appearance', () => expect(page.getByTestId('settings')).toBeVisible()],
    ['form', '/courses/new', () => expect(courseName(page)).toBeVisible()],
  ]) {
    details.stage = key;
    await page.goto(path);
    await ready();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const result = details.pages[key] = { overflowPx: await overflow(page) };
    const sample = page.locator('main h1').first();
    await expect(sample).toBeVisible();
    if (key === 'home') {
      await page.evaluate(async () => { await document.fonts.ready; });
      await expect(link(nav, '首页')).toHaveAttribute('aria-current', 'page');
      await shot('home-100');
      details.contrast = {
        selected: await labelContrast(link(nav, '首页').locator('span')),
        idle: await labelContrast(link(nav, '课程').locator('span')),
      };
    }
    await doubleText(page, sample);
    result.doubledOverflowPx = await overflow(page);
    await shot(key + '-200');
    result.smallestNavSidePx = [];
    for (const name of ['首页', '课程', '课堂', '复习']) {
      const item = link(nav, name);
      await onScreen(item);
      const geometry = await item.evaluate(element => {
        const r = element.getBoundingClientRect(), label = element.querySelector('span').getBoundingClientRect();
        return { side: Math.min(r.width, r.height), inside: label.left >= r.left && label.right <= r.right
          && label.top >= r.top && label.bottom <= r.bottom };
      });
      result.smallestNavSidePx.push(geometry.side);
      assert.ok(geometry.inside);
    }
  }
  await link(nav, '课程').tap();
  await expect(page.getByTestId('course-list')).toBeVisible();
  for (const view of Object.values(details.pages)) assert.ok(view.overflowPx <= 0 && view.doubledOverflowPx <= 0);
  details.stage = 'contrast-samples';
  for (const value of Object.values(details.contrast)) {
    if (!value.manual) assert.ok(value.minimum >= value.required);
  }
}

async function forcedColors({ page, context, details, shot, origin, spa }) {
  details.stage = 'forced-colors';
  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  await dashboard(page);
  assert.ok(await page.evaluate(() =>
    matchMedia('(forced-colors:active)').matches && matchMedia('(prefers-reduced-motion:reduce)').matches));
  const nav = page.getByTestId('desktop-nav');
  await expect(nav).toHaveCSS('backdrop-filter', 'none');
  await expect(link(nav, '首页')).toHaveAttribute('aria-current', 'page');
  await tabTo(page, link(nav, '课程'));
  await shot('focused');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('course-list')).toContainText('Synthetic course');
  await expect(link(nav, '课程')).toHaveAttribute('aria-current', 'page');
  details.stage = 'offline-notice';
  // Open a fresh filter directly, independently of input focus, debounce and
  // router transitions. Record only the synthetic probe and network error.
  const query = 'offline-probe';
  const isProbe = req => {
    const url = new URL(req.url());
    return req.method() === 'GET' && url.origin === origin && url.pathname === '/api/web/v1/courses'
      && url.searchParams.get('q') === query;
  };
  page.on('request', req => { if (isProbe(req)) details.probeSent = true; });
  await context.setOffline(true);
  try {
    const [failed] = await Promise.all([
      page.waitForEvent('requestfailed', { predicate: isProbe }),
      spa('/courses?q=' + query),
    ]);
    assert.equal(details.probeSent, true);
    details.offlineRead = failed.failure()?.errorText;
    assert.match(details.offlineRead, /INTERNET_DISCONNECTED/);
    const warning = page.getByTestId('offline-banner');
    await expect(warning).toHaveRole('status');
    await expect(warning).toContainText('当前离线');
    details.legacyOfflineText = (await warning.innerText()).includes('学习缓存与离线同步尚未启用');
    assert.equal(details.legacyOfflineText, false);
    await shot('offline');
  } finally {
    await context.setOffline(false);
  }
  await expect(page.getByTestId('offline-banner')).toBeHidden();
}

async function start(run) {
  const { page, doc, details } = run;
  details.stage = 'synthetic-capture';
  await run.spa('/classrooms/' + doc.class_session_id + '/live');
  const prep = page.getByTestId('classroom-prep');
  await expect(prep).toContainText('此构建使用合成音频');
  await expect(page.getByTestId('capture-consents')).toBeVisible();
  const retain = prep.getByLabel(/加密保留本次待传录音/);
  await expect(retain).toBeVisible();
  await expect(retain).not.toBeChecked();
  await prep.getByLabel(/我已了解以上用途/).check();
  const room = '/class-sessions/' + doc.class_session_id;
  const response = action => page.waitForResponse(res => res.request().method() === 'POST'
    && res.url() === origin + '/api/web/v1' + room + '/capture/' + action);
  const [acquire] = await Promise.all([response('acquire'), button(prep, '开始采集').click()]);
  assert.equal(acquire.status(), 201);
  const lease = await acquire.json();
  assert.equal(lease.class_session_id, doc.class_session_id);
  assert.ok(lease.id && lease.capture_epoch_id && lease.fence_token > 0);
  details.bindingSha256 = createHash('sha256')
    .update([lease.id, lease.capture_epoch_id, lease.fence_token].join('/')).digest('hex');
  await expect(page.locator('main')).toHaveAttribute('data-phase', 'live');
  await expect(barStop(page)).toBeEnabled();
  return {
    async durable() {
      const manifest = await run.api(room + '/audio-manifest?capture_epoch_id=' + lease.capture_epoch_id);
      assert.equal(manifest.class_session_id, doc.class_session_id);
      assert.equal(manifest.capture_epoch_id, lease.capture_epoch_id);
      return Math.max(0, ...manifest.durable_ranges.map(range => range.last_seq));
    },
    async stop(target, openDialog) {
      await tabTo(page, target);
      if (openDialog) await expect(openDialog).toBeVisible();
      const [stopped] = await Promise.all([response('stop'), page.keyboard.press('Enter')]);
      assert.equal(stopped.status(), 200);
      const sent = stopped.request().postDataJSON();
      assert.equal(sent.capture_epoch_id, lease.capture_epoch_id);
      assert.equal(sent.fence_token, lease.fence_token);
      const confirmed = await stopped.json();
      assert.equal(confirmed.capture_epoch_id, lease.capture_epoch_id);
      assert.equal(confirmed.class_session_id, doc.class_session_id);
      await expect(page.getByTestId('capture-bar')).toHaveCount(0);
      assert.equal(details.acquires, 1);
      assert.equal(details.stops, 1);
      details.sameCaptureStopped = true;
    },
  };
}

async function activeCapture(run) {
  const { page, shot, details } = run;
  const capture = await start(run);
  details.stage = 'flows';
  const flows = page.getByTestId('classroom-flows');
  await expect(flows.locator('[data-flow]')).toHaveCount(5);
  for (const [key, name] of Object.entries({ capture: '录音', upload: '上传', asr: '转写', ai: 'AI', sync: '同步' })) {
    const state = flows.locator('[data-flow="' + key + '"]');
    await expect(state).toBeVisible();
    await expect(state).toHaveAttribute('data-state', /\S/);
    await expect(state).toContainText(new RegExp(name + '：\\S'));
  }
  await expect.poll(capture.durable, { timeout: 30_000 }).toBeGreaterThan(0);
  details.before = await capture.durable();
  details.stage = 'classroom-layout';
  const layout = page.getByTestId('classroom-columns').locator('..');
  await expect(layout).toHaveAttribute('data-layout', 'three');
  const split = page.getByRole('separator', { name: '调整原文与AI 解释的宽度' });
  await tabTo(page, split);
  const before = await split.getAttribute('aria-valuenow');
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Number(await split.getAttribute('aria-valuenow'))).toBeLessThan(Number(before));
  await page.keyboard.press('Enter');
  await expect(split).toHaveAttribute('aria-valuenow', before);
  await shot('three');
  for (const [width, mode] of [[1000, 'two'], [320, 'one']]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(layout).toHaveAttribute('data-layout', mode);
    await onScreen(barStop(page));
    await shot(mode);
  }
  await page.setViewportSize(desktop);
  const nav = page.getByTestId('desktop-nav');
  for (const [name, ready] of [['课程', 'course-list'], ['复习', 'library-list'], ['设置', 'settings']]) {
    details.stage = ready;
    await link(nav, name).click();
    await expect(page.getByTestId(ready)).toBeVisible();
    await expect(barStop(page)).toBeEnabled();
    await onScreen(barStop(page));
    await shot(ready);
  }
  details.stage = 'theme';
  const html = page.locator('html');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'night');
  for (const value of ['day', 'night', 'system']) {
    await page.locator('input[name=theme][value=' + value + ']').check();
    await expect(html).toHaveAttribute('data-theme', value === 'system' ? 'night' : value);
    await onScreen(barStop(page));
  }
  await page.getByLabel('低特效模式').check();
  await expect(html).toHaveAttribute('data-effects', 'reduced');
  await expect(page.getByTestId('capture-bar')).toHaveCSS('backdrop-filter', 'none');
  const afterSwitch = await capture.durable();
  await expect.poll(capture.durable, { timeout: 30_000 }).toBeGreaterThan(afterSwitch);
  details.after = await capture.durable();
  assert.ok(details.after > details.before);
  details.stage = 'mobile-stop';
  await page.setViewportSize(mobile);
  await doubleText(page, barStop(page));
  details.doubledOverflowPx = await overflow(page);
  await onScreen(barStop(page));
  await shot('active-200');
  await capture.stop(barStop(page));
  assert.ok(details.doubledOverflowPx <= 0);
}

async function modalStop(run, name, trigger) {
  const { page, details, shot } = run;
  const capture = await start(run);
  details.stage = 'open-modal';
  if (trigger) await button(page.getByTestId('classroom-toolbar'), trigger).click();
  else await page.keyboard.press('Control+k');
  const modal = dialog(page, name);
  await expect(modal).toBeVisible();
  details.stage = 'modal-stop';
  await shot('active-dialog');
  const action = { name: /(?:停止|结束).*(?:录音|采集|课堂)|^(?:停止|结束)$/ };
  const inside = modal.getByRole('button', action);
  // An accessible action in a separate layer also counts if keyboard focus can reach it
  // without dismissing the dialog. Radix hides ordinary background actions from the tree.
  const stop = await inside.count() ? inside.first() : page.getByRole('button', action).first();
  details.stopWhileOpen = await stop.isVisible() && await stop.isEnabled();
  if (!details.stopWhileOpen) {
    // Preserve the failure before dismissing. Cleanup through the normal bar cannot satisfy this case.
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await capture.stop(barStop(page));
    assert.fail('No accessible stop action while the modal is open');
  }
  await capture.stop(stop, modal);
}

const scenarios = {
  keyboard, course_form: courseForm, cancel_delete: cancelDelete,
  day: run => reflow(run, 'day'), night: run => reflow(run, 'night'), forced_colors: forcedColors,
  active_capture: activeCapture,
  search_stop: run => modalStop(run, '搜索'),
  details_stop: run => modalStop(run, '课堂详情', '详情'),
  slides_stop: run => modalStop(run, '课件图片', '课件'),
};

async function guard(context, page, details) {
  await context.exposeBinding('__pr12aMediaDenied', () => { details.mediaAttempts++; });
  await context.addInitScript(() => {
    if (!navigator.mediaDevices) return;
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: async () => {
        await window.__pr12aMediaDenied();
        throw new DOMException('Synthetic input only', 'NotAllowedError');
      },
    });
  });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    details.externalBlocked++;
    return route.abort('blockedbyclient');
  });
  page.on('pageerror', () => { details.pageErrors++; });
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (req.method() === 'DELETE' || (req.method() === 'POST' && path.endsWith('/delete'))) details.deletes++;
    if (req.method() !== 'POST') return;
    if (path.endsWith('/capture/acquire')) details.acquires++;
    if (path.endsWith('/capture/stop')) details.stops++;
    if (path.endsWith('/asr-streams')) details.asrAttempts++;
    if (/\/(questions|automatic-explanation|generation-plans|generation-plans\/[^/]+\/execute|tasks|tasks\/[^/]+\/retry)$/.test(path)) {
      details.taskRequests++;
    }
  });
  page.on('response', res => {
    if (res.ok() && res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/asr-streams')) {
      details.acceptedAsr++;
    }
  });
}

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const { origin, spki, playwrightModule, emails, password, output, commit } = JSON.parse(input);
assert.match(origin, /^https:\/\/127\.0\.0\.1:\d+$/);
assert.match(commit, /^[0-9a-f]{40}$/);
assert.deepEqual(Object.keys(emails), Object.keys(scenarios));
assert.equal(new Set(Object.values(emails)).size, Object.keys(scenarios).length);
for (const email of Object.values(emails)) assert.match(email, /^[^@]+@example\.test$/);
const { chromium, request, expect: base } = await import(pathToFileURL(playwrightModule).href);
const expect = base.configure({ timeout: 15_000 });
const browser = await chromium.launch({ headless: true, chromiumSandbox: true, args: [
  '--no-proxy-server', '--ignore-certificate-errors-spki-list=' + spki,
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
] });
const report = { commit, chromium: browser.version(), synthetic: true, automatedChecksPassed: false,
  manualPending: ['screen-reader', 'composited-contrast', 'device-keyboard', 'zoom', 'usability'],
  scenarios: {}, details: {} };
const persist = () => writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
try {
  for (const [name, scenario] of Object.entries(scenarios)) {
    const dir = join(output, name);
    await mkdir(dir);
    const details = report.details[name] = { stage: 'login', externalBlocked: 0, pageErrors: 0, mediaAttempts: 0,
      acquires: 0, stops: 0, deletes: 0, taskRequests: 0, asrAttempts: 0, acceptedAsr: 0 };
    report.scenarios[name] = false;
    await persist();
    const context = await browser.newContext({ baseURL: origin, locale: 'zh-CN', serviceWorkers: 'block',
      viewport: desktop, colorScheme: 'light', hasTouch: ['day', 'night'].includes(name) });
    context.setDefaultTimeout(15_000);
    const page = await context.newPage();
    const shot = label => page.screenshot({ path: join(dir, label + '.png'), timeout: 8000,
      mask: [page.locator('input,textarea,pre,code,[contenteditable=true]'), page.getByText(/@example\.test/)] });
    try {
      await guard(context, page, details);
      const run = await openWorkspace({ name, client: { page, context }, origin, request, expect,
        email: emails[name], password, shot, trustDevice: false, record: () => {} });
      await scenario(Object.assign(run, { details }));
      details.stage = 'safety';
      await shot('final');
      for (const field of ['pageErrors', 'externalBlocked', 'mediaAttempts', 'taskRequests', 'acceptedAsr']) {
        assert.equal(details[field], 0);
      }
      details.stage = 'complete';
      report.scenarios[name] = true;
    } catch (error) {
      details.frame = String(error?.stack).match(/workspace-[a-z0-9-]+\.mjs:\d+:\d+/)?.[0];
      details.kind = error?.code === 'ERR_ASSERTION' ? 'assertion' : error?.name === 'TimeoutError' ? 'timeout' : 'driver';
      await shot('failure').catch(() => {});
    } finally {
      await context.close();
      await persist();
    }
  }
  report.automatedChecksPassed = Object.values(report.scenarios).every(Boolean);
  await persist();
  if (!report.automatedChecksPassed) process.exitCode = 1;
} finally {
  await browser.close();
}
