// Milestone 1 on the running INT-3 stack: the production page, real HTTPS and real synthetic accounts.
// Invitation, mail verification, login, semester, course, material, classroom, every signed-in page, search, the same
// data in a second browser, nothing of it for another account, and the administrator pages.
import { createHash, createHmac, randomBytes, X509Certificate } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const origin = process.env.INT3_ORIGIN;
const evidence = process.env.INT3_EVIDENCE_DIR;
const { chromium } = await import(pathToFileURL(path.join(process.env.INT3_NODE_MODULES, '@playwright/test/index.mjs')));
const accounts = JSON.parse(await readFile(process.env.INT3_ACCOUNTS_FILE, 'utf8'));
const cert = new X509Certificate(await readFile(path.join(path.dirname(process.env.INT3_ACCOUNTS_FILE), 'localhost.pem')));
const pin = createHash('sha256').update(cert.publicKey.export({ format: 'der', type: 'spki' })).digest('base64');
const id = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const stamp = Date.now().toString(36);
const learner = { email: `learner-${stamp}@int4.example.test`, password: randomBytes(18).toString('base64url') };
const names = { semester: `合成学期 ${stamp}`, course: `合成课程 ${stamp}`, classroom: `合成课堂 ${stamp}`, nickname: `合成昵称 ${stamp}` };

const steps = [], problems = [];
let browser, page, passed = false, stage = 'launch';
const step = name => { stage = name; steps.push(name); };
const check = (value, message) => { if (!value) throw new Error(message); };

/** A separate profile: no shared cookie, storage or cache. Only this stack may be reached. */
async function person(label) {
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false, locale: 'zh-CN' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const opened = await context.newPage();
  const report = (kind, detail) => problems.push({ person: label, stage, kind, ...detail });
  opened.on('pageerror', error => report('page-error', { name: error.name }));
  opened.on('response', response => {
    const url = new URL(response.url());
    if (response.status() < 400 || opened.expected?.(url.pathname, response.status())) return;
    report('response', { method: response.request().method(), path: url.pathname.replace(id, '{id}'), status: response.status() });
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

async function login(target, account) {
  // The signed-out page asks who the visitor is, and the server answers 401.
  target.expected = (url, status) => status === 401 && url.startsWith('/api/web/v1/auth/');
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

/** The account exists only after an invitation, and works only after the mailed link. */
async function register(target, account) {
  target.expected = (url, status) => status === 401 && url.startsWith('/api/web/v1/auth/');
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
async function visit(target, address, title) {
  await target.goto(origin + address);
  await target.locator('#main-content h1').first().waitFor();
  await target.waitForLoadState('networkidle');
  const shown = (await target.locator('#main-content h1').first().innerText()).trim();
  check(title === undefined || shown === title, `${address.replace(id, '{id}')} shows another page`);
  check(shown !== '页面不可用' && shown !== '这个页面暂时无法显示', `${address.replace(id, '{id}')} is not available`);
  const alerts = (await target.getByRole('alert').allInnerTexts()).map(text => text.trim()).filter(Boolean);
  if (alerts.length) problems.push({ stage, kind: 'alert', path: address.replace(id, '{id}'), texts: alerts.map(text => text.slice(0, 120)) });
}

try {
  browser = await chromium.launch({ headless: true, args: [
    '--disable-background-networking', '--disable-sync', '--no-first-run', '--ignore-certificate-errors-spki-list=' + pin] });
  page = await person('first');
  step('register');
  await register(page, learner);
  step('login');
  await login(page, learner);

  step('semester');
  await visit(page, '/semesters/new');
  await page.getByLabel('学期名称（必填）', { exact: true }).fill(names.semester);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.waitForURL(/\/courses\?semester=/);
  const semester = new URL(page.url()).searchParams.get('semester');

  step('course');
  await visit(page, `/courses/new?semester=${semester}`);
  await page.getByLabel('课程名称（必填）', { exact: true }).fill(names.course);
  await page.getByRole('button', { name: '创建课程', exact: true }).click();
  await page.waitForURL(/\/courses\/[0-9a-f-]{36}\/overview/);
  const course = page.url().match(/courses\/([0-9a-f-]{36})/)[1];
  await page.getByRole('heading', { level: 1, name: names.course }).waitFor();

  step('material');
  await visit(page, `/courses/${course}/materials`, names.course);
  await page.getByLabel('课程大纲', { exact: true }).fill('合成大纲：特征值与特征向量。');
  await page.getByRole('button', { name: '添加术语', exact: true }).click();
  await page.getByLabel('术语 1', { exact: true }).fill('特征值');
  await page.getByLabel('释义 1', { exact: true }).fill('合成释义');
  await page.getByRole('button', { name: '保存资料', exact: true }).click();
  await page.getByText('已保存到云端（版本 2）。', { exact: true }).waitFor();

  step('classroom');
  await visit(page, `/classrooms?course=${course}`, '课堂');
  await page.getByLabel('课堂标题', { exact: true }).fill(names.classroom);
  await page.getByLabel('语言', { exact: true }).selectOption('zh');
  await page.getByRole('button', { name: '创建并进入准备', exact: true }).click();
  await page.waitForURL(/\/classrooms\/[0-9a-f-]{36}\/live/);
  const classroom = page.url().match(/classrooms\/([0-9a-f-]{36})/)[1];
  await page.getByRole('heading', { level: 1, name: names.classroom, exact: true }).waitFor();

  step('deep-link-reload');
  await visit(page, `/classrooms/${classroom}/live`, names.classroom);

  step('student-pages');
  for (const [address, title] of [
    ['/dashboard'], ['/courses'], [`/courses/${course}/overview`, names.course],
    [`/courses/${course}/classrooms`, names.course], [`/courses/${course}/review`, names.course], [`/courses/${course}/edit`],
    [`/semesters/${semester}/edit`], ['/classrooms', '课堂'],
    [`/classrooms/${classroom}/processing`, names.classroom], [`/classrooms/${classroom}/record`, names.classroom],
    [`/classrooms/${classroom}/review`, names.classroom], ['/review'], ['/notifications', '通知'], ['/search', '搜索'],
    ['/feedback', '问题反馈'], ['/settings/profile', '个人资料'], ['/settings/security'], ['/settings/sessions'],
    ['/settings/trust'], ['/settings/appearance'], ['/settings/ai'], ['/settings/usage'], ['/settings/about'],
  ]) await visit(page, address, title);

  step('profile');
  await visit(page, '/settings/profile', '个人资料');
  await page.getByLabel('昵称', { exact: true }).fill(names.nickname);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('已保存。', { exact: true }).waitFor();

  step('student-has-no-console');
  await page.goto(origin + '/admin/users');
  await page.getByTestId('admin-denied').waitFor();

  step('second-browser');
  const second = await person('second');
  await login(second, learner);
  await visit(second, '/dashboard', `你好，${names.nickname}`);
  await visit(second, `/classrooms/${classroom}/live`, names.classroom);
  await visit(second, `/courses/${course}/overview`, names.course);
  await visit(second, `/courses/${course}/materials`, names.course);
  check(await second.getByLabel('课程大纲', { exact: true }).inputValue() === '合成大纲：特征值与特征向量。', 'the second browser shows another syllabus');
  await visit(second, `/courses?semester=${semester}`);
  await second.getByText(names.course).first().waitFor();

  step('search');
  await visit(second, '/search', '搜索');
  await second.getByRole('searchbox').or(second.getByRole('combobox')).first().fill(names.classroom);
  await second.keyboard.press('Enter');
  await second.getByText(names.classroom).first().waitFor();

  step('logout');
  await second.goto(origin + '/account/security');
  await second.getByRole('button', { name: '退出当前会话', exact: true }).click();
  await second.getByRole('heading', { name: '登录课间', exact: true }).waitFor();
  // Only the second browser signed out.
  await visit(page, '/dashboard', `你好，${names.nickname}`);

  // The addresses exist; neither another student nor an administrator learns anything from them.
  const secrets = [names.semester, names.course, names.classroom, '合成大纲'];
  const refused = async target => {
    target.expected = (url, status) => [403, 404].includes(status) && (url.includes(classroom) || url.includes(course));
    for (const address of [`/classrooms/${classroom}/live`, `/classrooms/${classroom}/record`, `/courses/${course}/materials`, '/courses', '/classrooms']) {
      await target.goto(origin + address);
      await target.waitForLoadState('networkidle');
      const shown = await target.content();
      check(!secrets.some(text => shown.includes(text)), 'another account read private course data');
    }
    target.expected = undefined;
  };
  step('other-student');
  const other = await person('other');
  await login(other, accounts.student);
  await refused(other);

  step('administrator');
  const admin = await person('admin');
  await login(admin, accounts.admin);
  for (const [address, title] of [['/admin/users', '用户'], ['/admin/invites', '邀请'], ['/admin/usage', '用量'], ['/admin/runtime', '运行状态']])
    await visit(admin, address, title);
  await admin.getByTestId('admin-health').waitFor();
  await refused(admin);

  step('problems');
  check(problems.length === 0, 'pages reported failed requests or errors');
  passed = true;
} catch (error) {
  process.exitCode = 1;
  problems.push({ stage, kind: 'stopped', name: error.name, message: String(error.message).split('\n')[0].replace(id, '{id}').slice(0, 300) });
  // Every name and account on the page is synthetic. Password fields render as dots.
  await page?.screenshot({ path: path.join(evidence, 'acceptance-first.png') }).catch(() => {});
} finally {
  await browser?.close();
  await writeFile(path.join(evidence, 'acceptance.json'), JSON.stringify({ milestone: 1, passed, stage, steps, problems }, null, 1) + '\n');
}
