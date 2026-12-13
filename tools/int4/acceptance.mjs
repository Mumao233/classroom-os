// Milestone 1 on the running INT-3 stack: the production page, real HTTPS and real synthetic accounts.
// Invitation, mail verification, login, semester, course, material, classroom, every signed-in page, search, the same
// data in a second browser, nothing of it for another account, and the administrator pages.
import { randomBytes } from 'node:crypto';
import { acceptance, accounts, check, login, origin, person, refused, register, step, visit } from './stack.mjs';

// The preceding composition suite signed in this same administrator.
const nextCounter = (Math.floor(Date.now() / 30_000) + 1) * 30_000;
const stamp = Date.now().toString(36);
const learner = { email: `learner-${stamp}@int4.example.test`, password: randomBytes(18).toString('base64url') };
const names = { semester: `合成学期 ${stamp}`, course: `合成课程 ${stamp}`, classroom: `合成课堂 ${stamp}`, nickname: `合成昵称 ${stamp}` };

await acceptance(1, async () => {
  const page = await person('first');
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
  // The session cookie is not overwritten on logout. After a successful POST,
  // the UI must verify that the same jar no longer holds a signed-in session.
  const sessionUrl = origin + '/api/web/v1/auth/session';
  let ended = false;
  const watchLogout = response => {
    if (response.url() === origin + '/api/web/v1/auth/logout'
        && response.request().method() === 'POST' && response.status() === 200) ended = true;
  };
  second.on('response', watchLogout);
  second.expected = (url, status) => ended && url.href === sessionUrl && status === 401;
  try {
    const [probe] = await Promise.all([
      second.waitForResponse(r => ended && r.url() === sessionUrl && r.request().method() === 'GET'),
      second.getByRole('button', { name: '退出当前会话', exact: true }).click(),
    ]);
    check(probe.status() === 401, 'the ended session is still readable');
    await second.getByRole('heading', { name: '登录课间', exact: true }).waitFor();
  } finally {
    second.expected = undefined;
    second.off('response', watchLogout);
  }
  // Only the second browser signed out.
  await visit(page, '/dashboard', `你好，${names.nickname}`);

  // The addresses exist; neither another student nor an administrator learns anything from them.
  const secrets = [names.semester, names.course, names.classroom, '合成大纲'];
  const addresses = [`/classrooms/${classroom}/live`, `/classrooms/${classroom}/record`, `/courses/${course}/materials`, '/courses', '/classrooms'];
  step('other-student');
  const other = await person('other');
  await login(other, accounts.student);
  await refused(other, addresses, secrets);

  step('administrator');
  const admin = await person('admin');
  if (Date.now() < nextCounter) await admin.waitForTimeout(nextCounter - Date.now() + 100);
  await login(admin, accounts.admin);
  for (const [address, title] of [['/admin/users', '用户'], ['/admin/invites', '邀请'], ['/admin/usage', '用量'], ['/admin/runtime', '运行状态']])
    await visit(admin, address, title);
  await admin.getByTestId('admin-health').waitFor();
  await refused(admin, addresses, secrets);
});
