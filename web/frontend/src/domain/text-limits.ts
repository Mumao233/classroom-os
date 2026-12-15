/** JSON Schema and Python count Unicode code points. HTML maxlength counts
 * UTF-16 units and would truncate valid pasted text before we can review it. */
export function codePointLength(text: string) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.codePointAt(i)! > 0xffff) i++;
    count++;
  }
  return count;
}

export function exceedsLimit(text: string, limit: number) {
  return text.length > limit * 2 || (text.length > limit && codePointLength(text) > limit);
}

// PostgreSQL text has no NUL. Unpaired surrogates cannot be encoded as UTF-8.
export const invalidText = (text: string) => text.includes('\0') || /[\ud800-\udfff]/u.test(text);
