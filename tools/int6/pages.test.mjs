import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allRows } from './pages.mjs';

test('follow short and empty pages until an explicit end, preserving classroom and cursor', async () => {
  const replies = [
    { items: [{ id: 'a' }], next_cursor: 'a+b/=' },
    { items: [], next_cursor: 'b&c' },
    { items: [{ id: 'b' }], next_cursor: null },
  ];
  const urls = [];
  const rows = await allRows(async url => { urls.push(url); return replies.shift(); }, '/tasks?class_session_id=x');
  assert.deepEqual(rows, [{ id: 'a' }, { id: 'b' }]);
  const base = '/tasks?class_session_id=x&limit=100';
  assert.deepEqual(urls, [base, base + '&cursor=a%2Bb%2F%3D', base + '&cursor=b%26c']);
});

test('identify audio manifests by epoch', async () => {
  const manifest = { capture_epoch_id: 'a' };
  const rows = await allRows(async url => {
    assert.equal(url, '/manifests?limit=100');
    return { items: [manifest], next_cursor: null };
  }, '/manifests', { key: 'capture_epoch_id' });
  assert.deepEqual(rows, [manifest]);
});

for (const [reason, reply, error] of [
  ['absent continuation', { items: [] }, /invalid list continuation/],
  ['empty continuation', { items: [], next_cursor: '' }, /invalid list continuation/],
  ['cycle', { items: [], next_cursor: 'first' }, /invalid list continuation/],
  ['missing items', { next_cursor: null }, /invalid list page/],
  ['missing identity', { items: [{}], next_cursor: null }, /missing or repeated/],
  ['duplicate across pages', { items: [{ id: 'a' }], next_cursor: null }, /missing or repeated/],
]) {
  test('reject ' + reason, async () => {
    const pages = [{ items: [{ id: 'a' }], next_cursor: 'first' }, reply];
    await assert.rejects(allRows(async () => pages.shift(), '/tasks'), error);
    assert.equal(pages.length, 0);
  });
}
