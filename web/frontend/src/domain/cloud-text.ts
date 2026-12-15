// Alpha cloud v2 and the provider count Unicode code points, unlike HTML maxlength.
export const questionLimit = 512;
export const contextLimit = 4000;

/** Match the provider's plain-text rules without normalizing the reviewed text. */
export function cloudTextLength(text: string): number | null {
  let count = 0;
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127
      || (code >= 0xd800 && code <= 0xdfff)) return null;
    count++;
  }
  return count;
}

export function validCloudText(text: unknown, limit: number, allowEmpty = false): text is string {
  if (typeof text !== 'string' || text.length > limit * 2) return false;
  const count = cloudTextLength(text);
  return count !== null && count <= limit && (allowEmpty || !!text.trim());
}
