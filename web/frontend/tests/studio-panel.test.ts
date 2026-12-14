// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAlphaCloudClient } from '../src/api/alpha-cloud';
import { AlphaCloudPanel } from '../src/capture/AlphaCloudPanel';
import { createLocalRecorder } from '../src/capture/local-recording';

afterEach(() => { cleanup(); });

function mount() {
  const classId = crypto.randomUUID();
  const config = { configured: true, revision: 4, model: 'model-1', host: 'qa.example.com', api_url: null };
  const status = vi.fn(async () => ({ asr: config, ai: config }));
  const ask = vi.fn(async () => ({ answer: '合成答复', reasoning_content: '合成分析' }));
  const api = { ...createAlphaCloudClient(() => null, vi.fn()), status, ask };
  const recorder = createLocalRecorder();
  const original = recorder.snapshot();
  const values = {
    ...original, classId, phase: 'paused' as const, bytes: 32000 * 72, cloud: 'finished' as const,
    captions: ['较早的定稿。', '近处的定稿。'], captionTimes: [5, 70], partial: '未定稿的后半句',
  };
  const snapshot = vi.fn<typeof recorder.snapshot>(() => values);
  const controlsTarget = document.createElement('div');
  const props = { recorder: { ...recorder, snapshot }, api, classId, title: '练习', disabled: false, controlsTarget };
  const result = render(createElement(AlphaCloudPanel, props));
  const refresh = (next: ReturnType<typeof recorder.snapshot>) => {
    snapshot.mockReturnValue(next);
    result.rerender(createElement(AlphaCloudPanel, props));
  };
  return { status, ask, controlsTarget, values, original, refresh };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const field = (name: string) => screen.getByLabelText(name) as HTMLTextAreaElement;
const material = () => field('补充材料（可选）');
const edit = (target: HTMLTextAreaElement, value: string) => fireEvent.change(target, { target: { value } });

describe('studio classroom', () => {
  it('keeps a single control in the assigned slot and sends only the reviewed selection once', async () => {
    const env = mount();
    expect(env.controlsTarget.querySelector('[data-cloud-action="start"]')?.textContent).toBe('继续录音并转写');
    expect(screen.queryByRole('button', { name: '继续录音并转写' })).toBeNull();
    click('近 30 秒');
    expect(material().value).toBe('近处的定稿。');
    env.refresh({ ...env.values, captions: [...env.values.captions, '后到的定稿。'] });
    expect(material().value).toBe('近处的定稿。');
    edit(field('提问内容'), '解释这句');
    expect(env.status).not.toHaveBeenCalled();
    await act(async () => { click('核对发送内容'); });
    expect(screen.getByRole('dialog').textContent).toContain('qa.example.com');
    expect(env.ask).not.toHaveBeenCalled();
    await act(async () => { click('确认发送'); });
    expect(env.ask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ confirmed: true }),
      '解释这句', '近处的定稿。', expect.anything());
    expect(material().value).toBe('');
    click('引用原文 01:10');
    expect(screen.getByText('近处的定稿。').closest('[data-line]')?.getAttribute('data-active')).toBe('true');
  });

  it('keeps bookmarks and notes local and clears the source references on discard', () => {
    const env = mount();
    click('添加书签 00:05');
    click('书签 1');
    expect(screen.queryByText('近处的定稿。')).toBeNull();
    click('全部原文');
    click('整理当前意群');
    click('基于本段提问');
    expect(material().value).toBe('近处的定稿。');
    env.refresh(env.original);
    expect(material().value).toBe('');
    expect(screen.queryByText('书签 1')).toBeNull();
    expect(screen.queryByText('近处的定稿。')).toBeNull();
    expect(env.status).not.toHaveBeenCalled();
    expect(env.ask).not.toHaveBeenCalled();
  });

  it('removes jump links after manual editing and does not attach the previous answer to a new question', async () => {
    const env = mount();
    click('当前意群');
    edit(material(), '自己输入');
    edit(field('提问内容'), '解释材料');
    await act(async () => { click('核对发送内容'); });
    await act(async () => { click('确认发送'); });
    expect(screen.queryByText(/引用原文/)).toBeNull();
    edit(field('提问内容'), '新问题');
    await act(async () => { click('核对发送内容'); });
    expect(screen.getByRole('dialog').textContent).not.toContain('合成答复');
    expect(screen.getByRole('dialog').textContent).not.toContain('合成分析');
    await act(async () => { click('确认发送'); });
    expect(env.ask).toHaveBeenLastCalledWith(expect.anything(), '新问题', '', expect.anything());
  });
});
