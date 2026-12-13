// An authorized task page can end early even when fewer than limit rows were returned.
// Keep the original filters on every request and never include a cursor in diagnostics.
export async function allRows(read, path, { key = 'id', limit = 100 } = {}) {
  const base = path + (path.includes('?') ? '&' : '?') + 'limit=' + limit;
  const items = [], seen = new Set(), cursors = new Set();
  let url = base;
  for (let index = 0; index < 1000; index++) {
    const page = await read(url);
    if (!Array.isArray(page?.items) || page.items.length > limit) throw new Error('invalid list page');
    for (const item of page.items) {
      const id = item?.[key];
      if (typeof id !== 'string' || !id || seen.has(id)) throw new Error('missing or repeated list identity');
      seen.add(id);
      items.push(item);
    }
    const cursor = page.next_cursor;
    if (cursor === null) return items;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('invalid list continuation');
    cursors.add(cursor);
    url = base + '&cursor=' + encodeURIComponent(cursor);
  }
  throw new Error('incomplete list');
}
