type Part = { source: string; formula?: string; display?: boolean };
type Open = { start: number; body: number; close: string; environments?: string[] };

const MAX_FORMULA = 4096;
const MAX_PARTS = 64;
const displays = new Set([
  'equation', 'equation*', 'align', 'align*', 'aligned', 'alignat', 'alignat*', 'alignedat',
  'gather', 'gather*', 'gathered', 'split', 'multline', 'multline*', 'cases', 'dcases',
  'array', 'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix',
]);

/** A single forward scan. Text, including malformed input and code, always round-trips. */
export function mathParts(text: string): Part[] {
  const parts: Part[] = [];
  const environment = /\\(begin|end)\{([A-Za-z]{1,16}\*?)\}/y;
  let open: Open | undefined;
  let plain = 0, count = 0, ticks = 0;

  function emit(start: Open, bodyEnd: number, end: number) {
    if (bodyEnd - start.body > MAX_FORMULA) return;
    const formula = text.slice(start.body, bodyEnd);
    if (!formula.trim()) return;
    if (plain < start.start) parts.push({ source: text.slice(plain, start.start) });
    parts.push({ source: text.slice(start.start, end), formula, display: start.close !== '$' && start.close !== '\\)' });
    plain = end;
    count++;
  }

  for (let i = 0; i < text.length && count < MAX_PARTS;) {
    const ch = text[i];
    if (ch === '`') {
      const from = i++;
      while (text[i] === '`') i++;
      const run = i - from;
      if (!ticks) ticks = run;
      else if (run === ticks || (ticks >= 3 && run > ticks)) ticks = 0;
      open = undefined;
      continue;
    }
    if (ticks) { i++; continue; }
    if (open?.close === '$' && (ch === '\n' || ch === '\r')) open = undefined;
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === '(' || next === '[') {
        open = { start: i, body: i + 2, close: next === '(' ? '\\)' : '\\]' };
      } else if (open && (next === ')' || next === ']') && open.close === '\\' + next) {
        emit(open, i, i + 2);
        open = undefined;
      } else if (!open || open.environments) {
        environment.lastIndex = i;
        const match = environment.exec(text);
        if (match && displays.has(match[2])) {
          // Bare environments need both commands in the TeX passed to the renderer.
          if (match[1] === 'begin') {
            open ??= { start: i, body: i, close: '', environments: [] };
            if (i - open.start > MAX_FORMULA) open = undefined;
            else open.environments?.push(match[2]);
          } else if (open?.environments) {
            if (open.environments.pop() !== match[2]) open = undefined;
            else if (!open.environments.length) {
              emit(open, environment.lastIndex, environment.lastIndex);
              open = undefined;
            }
          }
          i = environment.lastIndex;
          continue;
        }
      }
      // A backslash consumes the next character, including escaped $, \ and backtick.
      i += 2;
      continue;
    }
    if (ch !== '$' || (open && open.close !== '$' && open.close !== '$$')) { i++; continue; }
    const double = text[i + 1] === '$';
    if (open?.close === '$$') {
      if (double) { emit(open, i, i + 2); open = undefined; i += 2; }
      else i++;
      continue;
    }
    if (open) {
      // Do not join prices like "$5 to $10" or "从 $5 到 $x$" across prose.
      const validEnd = !/\s/.test(text[i - 1]) && !/[0-9]/.test(text[i + 1]);
      const price = /^\d[\d.,]*(?:[\u3000-\u9fff\uff00-\uffef]|\s+[A-Za-z]{2})/.test(
        text.slice(open.body, Math.min(i, open.body + MAX_FORMULA)));
      if (validEnd && !price) {
        emit(open, i, i + 1);
        open = undefined;
        i++;
        continue;
      }
      open = undefined;
    }
    if (double) open = { start: i, body: i + 2, close: '$$' };
    else if (!/\s/.test(text[i + 1])) open = { start: i, body: i + 1, close: '$' };
    i += double ? 2 : 1;
  }
  if (plain < text.length) parts.push({ source: text.slice(plain) });
  return parts;
}
