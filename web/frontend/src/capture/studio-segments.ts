import { contextLimit, validCloudText } from '../domain/cloud-text';

/** Inclusive indices into the recorder's immutable list of finalized captions.
 * Times are offsets when a line was received, not word-level alignments. */
export type Passage = { first: number; last: number };
export type Quote = { text: string; sources: Passage[] };
export const emptyQuote: Quote = { text: '', sources: [] };

export function timestamp(seconds: number) {
  const value = Math.max(0, Math.floor(seconds));
  return [Math.floor(value / 60), value % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function passageTime(times: number[], { first, last }: Passage) {
  if (!Number.isFinite(times[first]) || !Number.isFinite(times[last])) {
    return first === last ? '第 ' + (first + 1) + ' 句' : '第 ' + (first + 1) + '–' + (last + 1) + ' 句';
  }
  const from = timestamp(times[first]), to = timestamp(times[last]);
  return from === to ? from : from + ' – ' + to;
}

const topic = /^(?:接下来|下面(?:我们|来看)|回到|下一(?:个|节|部分)|换个|另外一个|另一个|第[一二三四五六七八九十\d]+[点步节章、]|首先|其次|最后[，,]|(?:next|firstly|secondly|finally|moving on)\b)/i;
const link = /^(?:所以|因此|这就|也就是|因为|但是|而且|换句话说|比如|例如|举个|可是|不过|那么|于是|可见|从而|(?:because|but|for example|so|therefore|in other words)\b)/i;
const final = /[。！？.!?]["'”’）)]?$/;
const question = /[?？]["'”’）)]?$/;

/** Bounded segments. A long interval between finals may also include speech or
 * transport lag. Keep short answers and connective phrases with their lead. */
export function groupCaptions(lines: string[], times: number[], prefix: Passage[] = []): Passage[] {
  // Only pass a prefix from this recording when appending immutable finals.
  // All boundaries except the last group are then fixed.
  const result = prefix.slice(0, -1);
  let start = prefix.at(-1)?.first ?? 0, size = 0;
  for (let i = start; i < lines.length; i++) {
    if (i > start) {
      const previous = lines[i - 1].trimEnd(), text = lines[i].trimStart();
      const gap = times[i] - times[i - 1];
      const connected = link.test(text) || question.test(previous) || /[，,:：、]$/.test(previous);
      const boundary = topic.test(text) || (final.test(previous) && !connected &&
        (gap >= 9 || question.test(text) || i - start >= 5 || size >= 180));
      if (boundary || gap >= 24 || times[i] - times[start] >= 100 || i - start >= 8 || size + text.length > 360) {
        result.push({ first: start, last: i - 1 });
        start = i;
        size = 0;
      }
    }
    size += lines[i].length;
  }
  if (lines.length) result.push({ first: start, last: lines.length - 1 });
  return result;
}

/** Extractive only. Preserve original wording and sentence references. */
export function outline(lines: string[], passage: Passage) {
  const phrases = lines.slice(passage.first, passage.last + 1).flatMap((line, offset) =>
    line.split(/(?<=[。！？!?；;])\s*|(?<=\.)\s+/u).map(text => ({ text: text.trim(), index: passage.first + offset }))
      .filter(part => part.text));
  const lead = phrases.find(item => question.test(item.text)) ?? phrases[0];
  const title = (lead?.text ?? '').split(/[，,：:]/, 1)[0];
  const points = [...title];
  const heading = points.length > 26 ? points.slice(0, 26).join('') + '…' : title;
  const key = [...phrases].reverse().find(item => /^(?:所以|因此|可见|结论|关键|重点|注意|也就是说|(?:therefore|in short)\b)/i.test(item.text));
  return { heading, phrases, key };
}

// WAV offsets are nondecreasing. Every line from one receipt shares an offset.
function boundary(times: number[], offset: number, after: boolean) {
  let low = 0, high = times.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const value = times[mid];
    if (value < offset || (after && value === offset)) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function recentRange(times: number[], elapsed: number, seconds: 30 | 120): Passage | null {
  if (!Number.isFinite(elapsed)) return null;
  const first = boundary(times, elapsed - seconds, false);
  const last = boundary(times, elapsed, true) - 1;
  return first <= last ? { first, last } : null;
}

/** Explicit selections are frozen now, never enlarged by subsequent captions. */
export function attach(base: Quote, lines: string[], passage: Passage): Quote | null {
  const { first, last } = passage;
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first || last >= lines.length) return null;
  if (base.sources.some(source => source.first <= first && source.last >= last)) return base;
  const source = lines.slice(first, last + 1).join('\n');
  const text = base.text ? base.text + '\n' + source : source;
  return validCloudText(text, contextLimit) ? { text, sources: [...base.sources, passage] } : null;
}
