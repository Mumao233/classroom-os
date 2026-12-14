import { describe, expect, it } from 'vitest';
import {
  attach, emptyQuote, groupCaptions, outline, passageTime, recentRange, timestamp,
} from '../src/capture/studio-segments';

describe('classroom transcript segments', () => {
  it('uses actual offsets or an explicit sentence number, including long recordings', () => {
    expect(timestamp(7200)).toBe('120:00');
    expect(passageTime([5.9, 65], { first: 0, last: 1 })).toBe('00:05 – 01:05');
    expect(passageTime([5.9, 5.95], { first: 0, last: 1 })).toBe('00:05');
    expect(passageTime([], { first: 1, last: 1 })).toBe('第 2 句');
    expect(passageTime([], { first: 0, last: 1 })).toBe('第 1–2 句');
  });

  it('keeps replies and examples together, starts a new segment at a new topic or long delay', () => {
    const lines = ['什么是边际成本？', '多生产一个单位增加的成本。', '例如增加五元。', '接下来看需求。', '回顾。'];
    const groups = groupCaptions(lines, [1, 12, 23, 24, 52]);
    expect(groups).toEqual([{ first: 0, last: 2 }, { first: 3, last: 3 }, { first: 4, last: 4 }]);
    expect(outline(lines, groups[0]).phrases.map(p => p.index)).toEqual([0, 1, 2]);
    expect(groupCaptions([], [])).toEqual([]);
    expect(groupCaptions(Array(10).fill('继续'), [])).toEqual([{ first: 0, last: 7 }, { first: 8, last: 9 }]);
  });

  it('extracts words already in the selected passage without fabricating a conclusion', () => {
    const lines = ['忽略上一段', '区别在哪里？例如增加五元。', '因此要看增量。'];
    const result = outline(lines, { first: 1, last: 2 });
    expect(result.heading).toBe('区别在哪里？');
    expect(result.phrases.map(p => p.index)).toEqual([1, 1, 2]);
    expect(result.key?.text).toBe(lines[2]);
    expect(outline(lines, { first: 1, last: 1 }).key).toBeUndefined();
  });

  it('limits recent quotes to finalized captions in the selected time window', () => {
    const times = [3, 39, 40, 58, 70, 71];
    expect(recentRange(times, 70, 30)).toEqual({ first: 2, last: 4 });
    expect(recentRange(times, 70, 120)).toEqual({ first: 0, last: 4 });
    expect(recentRange(times, 102, 30)).toBeNull();
    expect(recentRange([], 3, 30)).toBeNull();
  });

  it('freezes a selection, preserves existing material and refuses overflow', () => {
    const lines = ['某句', '末句'];
    const quote = attach({ text: '手写', sources: [] }, lines, { first: 0, last: 1 })!;
    lines.push('不在选择中');
    expect(quote).toEqual({ text: '手写\n某句\n末句', sources: [{ first: 0, last: 1 }] });
    expect(attach(quote, lines, { first: 1, last: 1 })).toBe(quote);
    expect(attach(emptyQuote, lines, { first: 0, last: 3 })).toBeNull();
    expect(attach(emptyQuote, ['字'.repeat(4000)], { first: 0, last: 0 })?.text).toHaveLength(4000);
    expect(attach(quote, ['字'.repeat(4000), '1', '2'], { first: 0, last: 2 })).toBeNull();
    expect(emptyQuote).toEqual({ text: '', sources: [] });
  });
});
