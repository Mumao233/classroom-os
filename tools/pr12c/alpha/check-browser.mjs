// Only the synthetic accounts from the disposable PG fixture enter stdin.
import { chromium } from '../../../web/frontend/node_modules/@playwright/test/index.mjs';
import { exercise } from './browser.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

let input = '';
for await (const data of process.stdin) input += data;
const { origin, accounts, spki, output, inbox } = JSON.parse(input);
input = '';
if (!/^https:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin) ||
    !/^[A-Za-z0-9+/]{43}=$/.test(spki) || accounts.length !== 11) throw new Error('guest only');
// Headless Chromium in the VMware service session needs both switches.
// Only the disposable origin receives a virtual device and a virtual prompt.
// Explicitly start the bundled headless shell with its non-platform clipboard.
// It does not expose Browser.getBrowserCommandLine in this Windows build.
const shell = join(process.env.PLAYWRIGHT_BROWSERS_PATH, 'chromium_headless_shell-1248',
  'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
const browser = await chromium.launch({ headless: true, executablePath: shell, args: ['--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream', '--ignore-certificate-errors-spki-list=' + spki] });
const events = [];
try {
  const create = browser.newContext.bind(browser);
  browser.newContext = async opts => {
    const ctx = await create({ ...opts, serviceWorkers: 'block', permissions: [] });
    await ctx.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      return route.abort();
    });
    ctx.on('response', r => {
      const { pathname } = new URL(r.url());
      if (pathname.startsWith('/api/web/v1/')) {
        events.push([r.request().method(), pathname.replace(/[0-9a-f-]{32,}/gi, 'id'), r.status()]);
      }
    });
    return ctx;
  };
  await exercise({ browser, origin, accounts, output, shell, inbox });
} catch (e) {
  // Raw Playwright errors may include input values.
  const stack = String(e.stack ?? '').split('\n').filter(line => /^ +at .+browser\.mjs:\d+:\d+/.test(line));
  console.error('browser check failed', stack.map(line => line.match(/browser\.mjs:\d+:\d+/)[0]));
  process.exitCode = 1;
} finally {
  await browser.close();
  await writeFile(join(output, 'requests.json'), JSON.stringify(events));
}
