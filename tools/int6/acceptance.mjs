// Milestone 2 on the running INT-3 stack: one class from capture to review, then the same record on a second device.
// The audio is the generated tone of a synthetic build, and transcription, answers and summary are the server's
// simulated services. No microphone is opened and nothing leaves the guest.
import { readFile } from 'node:fs/promises';
import { acceptance, accounts, check, login, person, refused, step, visit } from '../int4/stack.mjs';
import { allRows } from './pages.mjs';

const stamp = Date.now().toString(36);
const names = { classroom: `合成课堂 ${stamp}`, question: `合成问题 ${stamp}？` };
const SUBTITLE = '合成课堂字幕。', ANSWER = '合成课堂回答。', EXPLANATION = '合成课堂解释。', SUMMARY = '用于验证结构化总结与版本流程的合成内容。';
const SERVER = { timeout: 60_000 }; // Work of the server and its worker, which the page learns about by itself.

async function confirmPlan(page) {
  const dialog = page.getByTestId('plan-dialog');
  await dialog.getByLabel(/确认把上述内容发送给/).check();
  // Every simulated subtitle has the same words, and the server keeps repeated words once. That is a partial scope.
  const partial = dialog.getByLabel(/我知道材料不完整/);
  if (await partial.count()) await partial.check();
  await dialog.getByRole('button', { name: '确认发送', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
}
const phase = (page, text) => page.getByTestId('capture-phase').filter({ hasText: text }).waitFor(SERVER);
const finals = page => page.getByTestId('transcript-timeline').locator('li[data-status="final"]');
/** The page needs to submit nothing more at this point. The server may still be working on the last window. */
async function transcribed(page, classroom) {
  const read = path => page.evaluate(async path => {
    const reply = await fetch('/api/web/v1' + path, { cache: 'no-store' });
    if (!reply.ok) throw new Error('classroom read failed');
    return reply.json();
  }, path);
  for (const deadline = Date.now() + SERVER.timeout; Date.now() < deadline; await page.waitForTimeout(1000)) {
    const items = await allRows(read, `/tasks?class_session_id=${classroom}`);
    const asr = items.filter(task => task.kind === 'asr_live');
    if (asr.length && asr.every(task => task.class_session_id === classroom && task.state === 'succeeded') &&
        (await read(`/class-sessions/${classroom}`)).flows.asr === 'succeeded') return;
  }
  check(false, 'the transcription did not finish');
}
/** Every formal subtitle with its time, as the record page shows it. */
async function recorded(page, classroom) {
  await visit(page, `/classrooms/${classroom}/record`, names.classroom);
  await finals(page).filter({ hasText: SUBTITLE }).first().waitFor();
  return finals(page).allInnerTexts();
}

await acceptance(2, async () => {
  const page = await person('first');
  step('login');
  await login(page, accounts.student);

  step('prepare');
  await visit(page, `/classrooms?course=${accounts.course_id}`, '课堂');
  await page.getByLabel('课堂标题', { exact: true }).fill(names.classroom);
  await page.getByRole('button', { name: '创建并进入准备', exact: true }).click();
  await page.waitForURL(/\/classrooms\/[0-9a-f-]{36}\/live/);
  const classroom = page.url().match(/classrooms\/([0-9a-f-]{36})/)[1];
  await page.getByTestId('capture-consents').waitFor();
  const start = page.getByRole('button', { name: '开始采集', exact: true });
  check(await start.isDisabled(), 'capture can start without consent');

  step('capture');
  await page.getByLabel(/我已了解以上用途/).check();
  await start.click();
  await phase(page, '采集中');

  step('partial-subtitle');
  await page.getByTestId('transcript-timeline').locator('li[data-status="partial"]').first().waitFor(SERVER);

  // The simulated service ends its sentence when the stream ends, and a pause ends the stream.
  step('pause');
  await page.waitForTimeout(5000);
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await phase(page, '已暂停');
  step('final-subtitle');
  await finals(page).filter({ hasText: SUBTITLE }).first().waitFor(SERVER);

  const beforeResume = await finals(page).count();

  step('resume');
  await page.getByRole('button', { name: '继续', exact: true }).click();
  await phase(page, '采集中');

  step('mark');
  await page.getByRole('button', { name: '重点', exact: true }).click();
  await page.getByText(/^已标记重点/).waitFor();

  step('slide');
  await page.getByRole('button', { name: '课件', exact: true }).click();
  await page.getByLabel(/^添加课件图片/).setInputFiles({ name: 'synthetic.png', mimeType: 'image/png',
    buffer: await page.screenshot({ clip: { x: 0, y: 0, width: 320, height: 240 } }) });
  await page.getByRole('dialog').getByRole('list', { name: '课件图片' }).getByRole('listitem').first().waitFor(SERVER);
  await page.keyboard.press('Escape');

  step('question');
  // The page first asks for the complete scope, which the server refuses for repeated words, and then offers the partial one.
  page.expected = (url, status) => status === 409 && url.pathname.endsWith('/generation-plans');
  await page.getByLabel(/^向 AI 提问/).fill(names.question);
  await page.getByRole('button', { name: '准备发送', exact: true }).click();
  await confirmPlan(page);
  await page.getByRole('list', { name: '本节课的问题' }).getByText(ANSWER).waitFor(SERVER);

  step('explanation');
  await page.getByRole('button', { name: '解释当前意群', exact: true }).click();
  await confirmPlan(page);
  page.expected = undefined;
  const explanation = page.getByTestId('explanation');
  await explanation.getByText(EXPLANATION).waitFor(SERVER);
  await explanation.getByRole('button', { name: /^来源 / }).first().click();
  await explanation.getByTestId('citation-source').getByText(SUBTITLE).waitFor();

  step('end');
  await page.getByRole('button', { name: '结束课堂', exact: true }).click();
  await page.waitForURL(/\/processing$/);
  await page.getByTestId('leave-safe').waitFor(SERVER);
  await transcribed(page, classroom);

  // How many windows a stretch takes depends on how long the steps above took. Both stretches have subtitles.
  step('record');
  const record = await recorded(page, classroom);
  check(record.length > beforeResume, 'the record holds no subtitle of the resumed capture');
  await visit(page, `/classrooms/${classroom}/processing`, names.classroom);

  // Nothing is missing once the audio is confirmed and transcribed, so the summary covers the whole class.
  step('summary');
  await page.getByRole('button', { name: '生成课堂总结…', exact: true }).click(SERVER);
  await confirmPlan(page);
  await page.getByTestId('candidate-ready').waitFor(SERVER);

  step('adopt');
  await page.getByRole('link', { name: '查看候选', exact: true }).click();
  await page.getByTestId('class-review-list').getByRole('link', { name: '打开', exact: true }).first().click();
  await page.getByTestId('candidate-warning').waitFor();
  await page.getByTestId('reader').getByText(SUMMARY).first().waitFor();
  const review = new URL(page.url()).pathname;
  await page.getByTestId('version-list').getByRole('button', { name: '采用此版本', exact: true }).first().click();
  await page.getByTestId('document-state').filter({ hasText: '已有采用版本' }).waitFor();

  step('export');
  await visit(page, '/settings/data');
  const exported = page.getByTestId('data-export');
  await exported.getByLabel('课堂', { exact: true }).selectOption(classroom);
  await exported.getByRole('button', { name: '生成导出文件', exact: true }).click();
  const button = exported.getByRole('button', { name: '下载', exact: true }).first();
  await button.waitFor(SERVER);
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  check((await readFile(await download.path())).subarray(0, 4).toString('latin1') === 'PK\x03\x04', 'the export is not a ZIP file');

  step('second-device');
  const second = await person('second');
  await login(second, accounts.student);
  check(JSON.stringify(await recorded(second, classroom)) === JSON.stringify(record), 'another device shows other subtitles');
  for (const text of ['重点', names.question, ANSWER]) await second.locator('#main-content').getByText(text, { exact: true }).first().waitFor();
  await second.getByRole('list', { name: '课件图片' }).getByRole('listitem').first().waitFor();
  await visit(second, `/classrooms/${classroom}/processing`, names.classroom);
  await second.getByTestId('candidate-ready').waitFor();
  await visit(second, review);
  await second.getByTestId('document-state').filter({ hasText: '已有采用版本' }).waitFor();
  await second.getByTestId('reader').getByText(SUMMARY).first().waitFor();

  step('administrator');
  const admin = await person('admin');
  await login(admin, accounts.admin);
  await refused(admin, [`/classrooms/${classroom}/record`, `/classrooms/${classroom}/review`, review], [names.classroom, names.question, SUBTITLE, SUMMARY]);
});
