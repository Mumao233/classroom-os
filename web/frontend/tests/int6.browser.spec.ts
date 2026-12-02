import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE = 'http://127.0.0.1:19309';
const shots = resolve(process.cwd(), '../../outputs/int6/screenshots');
mkdirSync(shots, { recursive: true });
const shot = (page: Page, name: string) => page.screenshot({ path: resolve(shots, `${name}.png`), fullPage: true });

async function spa(page: Page, path: string) {
  await page.evaluate(target => { history.pushState(null, '', target); dispatchEvent(new PopStateEvent('popstate')); }, path);
}
async function liveClass(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(BASE);
  await expect(page.getByText('Mock API 已连接')).toBeVisible();
  await spa(page, '/classrooms');
  await page.getByLabel('课堂标题').fill('解释与引用');
  await page.getByRole('button', { name: '创建并进入准备' }).click();
  await expect(page.getByTestId('capture-consents')).toContainText('合成授权文本');
  await shot(page, 'prep-consents');
  await page.getByLabel(/我已了解以上用途/).check();
  await page.getByRole('button', { name: '开始采集' }).click();
  await expect(page.getByTestId('capture-phase')).toHaveText('采集中');
  for (let i = 0; i < 4; i++) await page.getByRole('button', { name: '推进转写' }).click();
}
async function confirmPlan(page: Page) {
  const dialog = page.getByTestId('plan-dialog');
  await dialog.getByLabel(/确认把上述内容发送给/).check();
  await dialog.getByRole('button', { name: '确认发送' }).click();
  await expect(dialog).toHaveCount(0);
}

test.describe('INT-6 classroom results', () => {
  test('an explanation shows its whole answer, and its source opens the frozen text (UI-CLASS-09)', async ({ page }) => {
    await liveClass(page);
    await page.getByRole('button', { name: '解释最近 2 分钟' }).click();
    await confirmPlan(page);
    await page.getByRole('button', { name: '任务 → 完成' }).click();
    const answer = page.getByTestId('explanation');
    await expect(answer).toContainText('合成解释');
    await expect(page.getByRole('list', { name: '本节课的问题' })).toHaveCount(0);
    const source = answer.getByRole('button', { name: '来源 S1' });
    await source.click();
    await expect(source).toHaveAttribute('aria-expanded', 'true');
    await expect(answer.getByTestId('citation-source').locator('blockquote')).not.toBeEmpty();
    await shot(page, 'explanation-source');
    await source.click();
    await expect(answer.getByTestId('citation-source')).toHaveCount(0);
  });

  test('an unknown question is retried only after accepting that it may be billed twice', async ({ page }) => {
    await liveClass(page);
    await page.getByLabel(/向 AI 提问/).fill('为什么特征向量不唯一？');
    await page.getByRole('button', { name: '准备发送' }).click();
    await confirmPlan(page);
    await page.getByRole('button', { name: '任务 → 生成中' }).click();
    await page.getByRole('button', { name: /任务 → 结果未知/ }).click();
    const unknown = page.getByTestId('task-list').locator('li[data-task-state="unknown"]');
    const retry = unknown.getByRole('button', { name: '重试' });
    await expect(retry).toBeDisabled();
    await unknown.getByLabel(/重试可能重复计费/).check();
    await retry.click();
    await expect(unknown).toContainText('已有新的重试任务');
    await expect(page.getByTestId('task-list').locator('li[data-task-state="queued"]')).toHaveCount(1);
    await page.getByRole('button', { name: '任务 → 完成' }).click();
    await expect(page.getByRole('list', { name: '本节课的问题' })).toContainText('合成回答');
  });

  test('an export is requested from settings and listed there', async ({ page }) => {
    await page.goto(`${BASE}/settings/data`);
    await expect(page.getByText('Mock API 已连接')).toBeVisible();
    const panel = page.getByTestId('data-export');
    await expect(panel).toContainText('不包含录音');
    await panel.getByLabel('范围').selectOption('account');
    await panel.getByRole('button', { name: '生成导出文件' }).click();
    await expect(panel.getByRole('status').filter({ hasText: '已开始生成' })).toBeVisible();
    await panel.getByRole('button', { name: '下载' }).click();
    await expect(panel.getByRole('alert')).toContainText('暂未开放');
    await shot(page, 'export');
  });
});
