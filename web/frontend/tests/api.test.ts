import { describe, expect, it, vi } from 'vitest';
import { ApiClientError, createApiClient } from '../src/api/client';

describe('account-scoped HTTP client', () => {
  it('uses one same-origin request entry point and returns the typed course payload', async () => {
    const payload = { items: [], next_cursor: null };
    const transport = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
    const client = createApiClient({ epoch: 3, isCurrent: epoch => epoch === 3 }, transport);
    expect(await client.getCourses()).toEqual(payload);
    expect(transport).toHaveBeenCalledWith('/api/web/v1/courses', expect.objectContaining({ method: 'GET', credentials: 'same-origin', cache: 'no-store' }));
  });

  it('rejects a late response even if transport cannot be cancelled', async () => {
    let current = 1;
    let resolve!: (response: Response) => void;
    const transport = vi.fn(() => new Promise<Response>(done => { resolve = done; }));
    const client = createApiClient({ epoch: 1, isCurrent: epoch => epoch === current }, transport);
    const pending = client.getCourses();
    current = 2;
    resolve(new Response(JSON.stringify({ items: [], next_cursor: null }), { status: 200 }));
    await expect(pending).rejects.toMatchObject({ kind: 'stale' });
    await expect(client.getCourses()).rejects.toMatchObject({ kind: 'stale' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('maps HTTP and network errors without exposing server messages in the error message', async () => {
    const scope = { epoch: 1, isCurrent: () => true };
    const client = createApiClient(scope, async () => new Response(JSON.stringify({ code: 'UNAUTHENTICATED' }), { status: 401 }));
    await expect(client.getCourses()).rejects.toMatchObject({ kind: 'http', status: 401 });
    const offline = createApiClient(scope, async () => { throw new TypeError('network details'); });
    await expect(offline.getCourses()).rejects.toEqual(new ApiClientError('network'));
  });

  it('a full traversal never treats a page without an explicit null cursor as the last one (revocation R1)', async () => {
    const scope = { epoch: 1, isCurrent: () => true };
    for (const page of [{ items: [] }, { items: [], next_cursor: false }, { items: [], next_cursor: '' }, { next_cursor: null }]) {
      const client = createApiClient(scope, async () => new Response(JSON.stringify(page), { status: 200 }));
      await expect(client.allClassSessions({ course_id: 'k1' })).rejects.toMatchObject({ kind: 'invalid_response' });
    }
    const pages = [{ items: [{ id: 'c1' }], next_cursor: 'p2' }, { items: [{ id: 'c2' }], next_cursor: null }];
    const client = createApiClient(scope, async () => new Response(JSON.stringify(pages.shift()), { status: 200 }));
    expect((await client.allClassSessions({ course_id: 'k1' })).items.map(item => item.id)).toEqual(['c1', 'c2']);
  });
});

describe('INT-6 export file download', () => {
  const scope = { epoch: 1, isCurrent: () => true };
  const file = Uint8Array.from({ length: 9_000_000 }, (_, index) => index % 251);
  const hex = async (bytes: Uint8Array<ArrayBuffer>) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
  /** The server's rules: single ranges only, a ticket that can run out, and the file named by the first answer. */
  async function server(change: { digest?: string; whole?: boolean; expireAt?: number; failAt?: number; nextVersion?: string } = {}) {
    const sha256 = change.digest ?? await hex(file);
    const seen: { tickets: (string | null)[]; ranges: string[] } = { tickets: [], ranges: [] };
    let failed = false;
    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const url = String(input);
      if (init?.method === 'POST') {
        seen.tickets.push(headers.get('X-Asset-Version'));
        const number = seen.tickets.length;
        return new Response(JSON.stringify({ download_path: `/api/web/v1/media/a/content?ticket=${number}`, expires_at: '2026-12-03T00:00:00Z', requires_session: true }),
          { status: 200, headers: { 'X-Asset-Version': number > 1 ? change.nextVersion ?? 'v1' : 'v1', 'X-Archive-SHA256': sha256, 'X-Archive-Length': String(file.length) } });
      }
      const range = headers.get('Range') ?? '';
      seen.ranges.push(range);
      const [first, last] = range.slice('bytes='.length).split('-').map(Number) as [number, number];
      if (change.whole) return new Response(file, { status: 200 });
      if (first === change.expireAt && url.endsWith('ticket=1')) return new Response(JSON.stringify({ error: { code: 'FORBIDDEN' } }), { status: 403 });
      if (first === change.failAt && !failed) { failed = true; throw new TypeError('lost'); }
      return new Response(file.slice(first, last + 1), { status: 206, headers: { 'Content-Range': `bytes ${first}-${last}/${file.length}`, 'Content-Type': 'application/zip' } });
    });
    return { seen, client: createApiClient(scope, transport as typeof fetch) };
  }
  const signal = () => new AbortController().signal;

  it('reads the file in ranges, renews an expired ticket for the same version and repeats a lost range', async () => {
    const { seen, client } = await server({ expireAt: 4_000_000, failAt: 8_000_000 });
    const progress: number[] = [];
    const { blob, name } = await client.exportFile('a', signal(), received => progress.push(received));
    expect(name).toBe('classroom-export.zip');
    expect(blob.size).toBe(file.length);
    expect(seen.tickets).toEqual([null, 'v1']);
    expect(seen.ranges).toEqual(['bytes=0-3999999', 'bytes=4000000-7999999', 'bytes=4000000-7999999', 'bytes=8000000-8999999', 'bytes=8000000-8999999']);
    expect(progress).toEqual([4_000_000, 8_000_000, 9_000_000]);
  });

  it('gives out no file when the bytes, the version or the answer are not the announced ones', async () => {
    for (const change of [{ digest: '0'.repeat(64) }, { whole: true }, { expireAt: 4_000_000, nextVersion: 'v2' }]) {
      const { client } = await server(change);
      await expect(client.exportFile('a', signal(), () => undefined)).rejects.toMatchObject({ kind: 'invalid_response' });
    }
  });

  it('stops when the page is left', async () => {
    const { seen, client } = await server();
    const leaving = new AbortController();
    const pending = client.exportFile('a', leaving.signal, () => leaving.abort());
    await expect(pending).rejects.toBeDefined();
    expect(seen.ranges).toHaveLength(1);
  });
});
