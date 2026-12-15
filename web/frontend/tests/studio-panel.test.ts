// @vitest-environment jsdom
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MathText } from '../src/ui/MathText';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAlphaCloudClient } from '../src/api/alpha-cloud';
import { AlphaCloudPanel } from '../src/capture/AlphaCloudPanel';
import { createLocalRecorder } from '../src/capture/local-recording';
import { groupCaptions } from '../src/capture/studio-segments';

afterEach(() => { cleanup(); });

it('typesets inline and displayed equations without interpreting HTML or accepting links', async () => {
  const text = String.raw`增长率 \(g=\sqrt{x}\)，\[r=\frac{a}{b}\] <img src=x> $\href{https://example.org}{X}$ $\badcommand{x}$`;
  const { container, rerender } = render(createElement(MathText, { text, allowSource: true }));
  await waitFor(() => expect(container.querySelectorAll('math msqrt, math mfrac')).toHaveLength(2));
  expect(container.querySelector('img, a, [href], [src]')).toBeNull();
  expect(container.textContent).toContain('<img src=x>');
  expect(container.textContent).toContain('\\badcommand{x}');
  expect(container.querySelector('math[display=block] mfrac')).not.toBeNull();
  fireEvent.click(screen.getByText('查看 LaTeX 原文'));
  expect(container.firstElementChild?.textContent).toBe(text);
  expect(container.querySelector('math, img, a')).toBeNull();
  fireEvent.click(screen.getByText('显示排版'));
  await waitFor(() => expect(container.querySelector('math[display=block] mfrac')).not.toBeNull());
  rerender(createElement(MathText, { text: '普通文字' }));
  expect(container.textContent).toBe('普通文字');
  expect(container.querySelector('math')).toBeNull();
});

function mount() {
  const classId = crypto.randomUUID();
  const config = { configured: true, revision: 4, model: 'model-1', host: 'qa.example.com', api_url: null };
  const status = vi.fn(async () => ({ asr: config, ai: config }));
  const ask = vi.fn(async () => ({ answer: '合成答复', reasoning_content: '合成分析' }));
  const api = { ...createAlphaCloudClient(() => null, vi.fn()), status, ask };
  const recorder = createLocalRecorder();
  const original = recorder.snapshot();
  const captions = ['较早的定稿。', '近处的定稿。'], captionTimes = [5, 70];
  const values = {
    ...original, classId, phase: 'paused' as const, bytes: 32000 * 72, cloud: 'finished' as const,
    captions, captionTimes, captionGroups: groupCaptions(captions, captionTimes), partial: '未定稿的后半句',
  };
  const snapshot = vi.fn<typeof recorder.snapshot>(() => values);
  const controlsTarget = document.createElement('div');
  const props = { recorder: { ...recorder, snapshot }, api, classId, title: '练习', disabled: false, controlsTarget };
  const result = render(createElement(AlphaCloudPanel, props));
  const refresh = (next: ReturnType<typeof recorder.snapshot>) => {
    const previous = snapshot();
    const captionGroups = next.captions === previous.captions && next.captionTimes === previous.captionTimes
      ? previous.captionGroups : groupCaptions(next.captions, next.captionTimes);
    snapshot.mockReturnValue({ ...next, captionGroups });
    result.rerender(createElement(AlphaCloudPanel, props));
  };
  return { status, ask, controlsTarget, values, original, refresh };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const field = (name: string) => screen.getByLabelText(name) as HTMLTextAreaElement;
const material = () => field('补充材料（可选）');
const edit = (target: HTMLTextAreaElement, value: string) => fireEvent.change(target, { target: { value } });

describe('studio classroom', () => {
  it('updates previews and recent selection windows without re-reading finalized text on each clock tick', () => {
    const env = mount();
    const read = vi.fn();
    const captions = new Proxy(env.values.captions, {
      get(target, key, receiver) {
        if (key === '0' || key === '1') read(key);
        return Reflect.get(target, key, receiver);
      },
    });
    const next = { ...env.values, captions };
    env.refresh(next);
    expect(read).toHaveBeenCalled();
    read.mockClear();
    env.refresh({ ...next, partial: '新的暂定字幕', bytes: 32_000 * 101 });
    expect(screen.getByText('暂定 · 新的暂定字幕')).toBeTruthy();
    expect((screen.getByRole('button', { name: '近 30 秒' }) as HTMLButtonElement).disabled).toBe(true);
    expect(read).not.toHaveBeenCalled();
    click('添加书签 00:05');
    click('书签 1');
    expect(screen.getByText('较早的定稿。')).toBeTruthy();
    expect(screen.queryByText('近处的定稿。')).toBeNull();
  });

  it('keeps a single control in the assigned slot and sends only the reviewed selection once', async () => {
    const env = mount();
    expect(env.controlsTarget.querySelector('[data-cloud-action="start"]')?.textContent).toBe('继续录音并转写');
    expect(screen.queryByRole('button', { name: '继续录音并转写' })).toBeNull();
    click('近 30 秒');
    expect(material().value).toBe('近处的定稿。');
    env.refresh({ ...env.values, captions: [...env.values.captions, '后到的定稿。'], captionTimes: [5, 70, 72] });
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

  it('counts code points, preserves over-limit edits and reviews exactly the corrected draft', async () => {
    const env = mount();
    const question = '𠮷'.repeat(512), context = '🎵'.repeat(4000);
    click('补充材料');
    edit(field('提问内容'), question + '？');
    edit(material(), context);
    expect(field('提问内容').value).toBe(question + '？');
    expect(screen.getByRole('alert').textContent).toContain('512');
    click('核对发送内容');
    edit(field('提问内容'), question);
    edit(material(), context + '。');
    expect(screen.getByRole('alert').textContent).toContain('4000');
    click('核对发送内容');
    expect(env.status).not.toHaveBeenCalled();
    edit(material(), context);
    expect(screen.getByText('512/512')).toBeTruthy();
    expect(screen.getByText('补充材料 4000/4000')).toBeTruthy();
    await act(async () => { click('核对发送内容'); });
    expect(env.ask).not.toHaveBeenCalled();
    await act(async () => { click('确认发送'); });
    expect(env.ask).toHaveBeenCalledExactlyOnceWith(expect.anything(), question, context, expect.anything());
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

  it('clears a text-only visit on pagehide and ignores a late answer without resending it', async () => {
    const env = mount();
    env.refresh(env.original);
    edit(field('提问内容'), '上一条问题');
    await act(async () => { click('核对发送内容'); });
    await act(async () => { click('确认发送'); });
    expect(screen.getByText('合成答复')).toBeTruthy();

    type Reply = Awaited<ReturnType<typeof env.ask>>;
    let answer!: (reply: Reply) => void;
    const pending = new Promise<Reply>(resolve => { answer = resolve; });
    env.ask.mockReturnValueOnce(pending);
    edit(field('提问内容'), '另一条问题');
    click('补充材料');
    edit(material(), '本次材料');
    await act(async () => { click('核对发送内容'); });
    await act(async () => { click('确认发送'); });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(screen.queryByText('合成答复')).toBeNull();
    expect(screen.queryByText('合成分析')).toBeNull();
    expect(field('提问内容').value).toBe('');
    expect(material().value).toBe('');
    await act(async () => { answer({ answer: '迟到的答复', reasoning_content: '迟到的分析' }); await pending; });
    expect(screen.queryByText('迟到的答复')).toBeNull();
    expect(screen.queryByText('迟到的分析')).toBeNull();
    expect(env.ask).toHaveBeenCalledTimes(2);
  });

  it('closes an unconfirmed preview on navigation without carrying the question into the next visit', async () => {
    const env = mount();
    env.refresh(env.original);
    edit(field('提问内容'), '留在当前页面');
    await act(async () => { click('核对发送内容'); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(field('提问内容').value).toBe('');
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
