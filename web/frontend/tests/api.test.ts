import { describe, expect, it, vi } from 'vitest';
import { ApiClientError, createApiClient } from '../src/api/client';

describe('account-scoped HTTP client', () => {
  it('uses one same-origin request entry point and returns the typed course payload', async () => {
    const payload = { items: [], next_cursor: null };
    const transport = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
    const client = createApiClient({ epoch: 3, isCurrent: epoch => epoch === 3 }, transport);
    expect(await client.getCourses()).toEqual(payload);
    expect(transport).toHaveBeenCalledWith('/api/web/v1/courses', expect.objectContaining({ method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error' }));
  });

  it('binds a binary PUT to its upload and refuses redirects', async () => {
    const transport = vi.fn(async () => Response.json({}));
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
    const upload = { id: 'one', asset_id: 'a', state: 'staging' as const, expires_at: '2026-12-14T00:00:00Z',
      upload_path: '/api/web/v1/media/uploads/one/content' };
    const send = (upload_path: string) => client.putMediaContent({ ...upload, upload_path }, new Uint8Array([1]), 'AQ==', 'one');
    await expect(send('/api/web/v1/media/uploads/two/content')).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(transport).not.toHaveBeenCalled();
    await send(upload.upload_path);
    expect(transport).toHaveBeenCalledExactlyOnceWith(upload.upload_path, expect.objectContaining({ method: 'PUT', redirect: 'error' }));
  });

  it('keeps the material read scoped to the latest revision of the selected course', async () => {
    const material = { course_id: 'first', revision: 5, syllabus: '合成大纲', language: 'zh', glossary: [] };
    const transport = vi.fn(async () => Response.json({ items: [material], next_cursor: 'older' }));
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
    expect((await client.materials('first')).items).toEqual([material]);
    expect(transport).toHaveBeenCalledExactlyOnceWith('/api/web/v1/courses/first/materials?limit=1', expect.anything());
    await expect(client.materials('second')).rejects.toMatchObject({ kind: 'invalid_response' });
    transport.mockResolvedValueOnce(Response.json({ items: [material, material], next_cursor: null }));
    await expect(client.materials('first')).rejects.toMatchObject({ kind: 'invalid_response' });
    for (const invalid of [
      { ...material, language: 'missing' },
      { ...material, glossary: [{ term: '合成', meaning: '说明' }] },
      { ...material, glossary: [{ term: ' ', meaning: '说明', language: 'zh' }] },
    ]) {
      transport.mockResolvedValueOnce(Response.json({ items: [invalid], next_cursor: null }));
      await expect(client.materials('first')).rejects.toMatchObject({ kind: 'invalid_response' });
    }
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
    for (const page of [null, { items: [] }, { items: [], next_cursor: false }, { items: [], next_cursor: '' }, { next_cursor: null },
      { items: [], next_cursor: 'x'.repeat(513) }, { items: Array(101).fill({}), next_cursor: null }]) {
      const client = createApiClient(scope, async () => new Response(JSON.stringify(page), { status: 200 }));
      await expect(client.allClassSessions({ course_id: 'k1' })).rejects.toMatchObject({ kind: 'invalid_response' });
    }
    const pages = [{ items: [{ id: 'c1' }], next_cursor: 'p2' }, { items: [{ id: 'c2' }], next_cursor: null }];
    const client = createApiClient(scope, async () => new Response(JSON.stringify(pages.shift()), { status: 200 }));
    expect((await client.allClassSessions({ course_id: 'k1' })).items.map(item => item.id)).toEqual(['c1', 'c2']);
  });

  it.each(['classes', 'manifests'])('stops on the first cursor cycle for %s without returning a partial list', async kind => {
    const cursors = ['one', 'two', 'one', null];
    const transport = vi.fn(async () => Response.json({ items: [], next_cursor: cursors.shift() }));
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
    const pending = kind === 'classes' ? client.allClassSessions({ course_id: 'k1' }) : client.audioManifests('c1');
    await expect(pending).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('makes semesters beyond page one available to the course picker', async () => {
    const calls: string[] = [];
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, async input => {
      calls.push(String(input));
      return Response.json(calls.length === 1 ? { items: [{ id: 'old' }], next_cursor: 'next' }
        : { items: [{ id: 'recent' }], next_cursor: null });
    });
    expect(await client.semesters()).toEqual({ items: [{ id: 'old' }, { id: 'recent' }], next_cursor: null });
    expect(calls).toEqual(['/api/web/v1/semesters?limit=100', '/api/web/v1/semesters?limit=100&cursor=next']);
  });

  it('keeps the course filter and sort order on every catalog page', async () => {
    const paths: string[] = [];
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, async input => {
      paths.push(String(input));
      const next = paths.length === 2;
      return Response.json({ items: [{ id: next ? 'last' : 'first' }], next_cursor: next ? null : 'two' });
    });
    const result = await client.courses({ semester_id: 'spring', archived: false, q: 'learn', sort: 'name' });
    expect(result.items.map(item => item.id)).toEqual(['first', 'last']);
    expect(result.next_cursor).toBeNull();
    const path = '/api/web/v1/courses?semester_id=spring&archived=false&q=learn&sort=name&limit=100';
    expect(paths).toEqual([path, path + '&cursor=two']);
  });

  it('reads account questions to the last page and preserves the filter on single-class reads', async () => {
    const calls: string[] = [];
    const transport: typeof fetch = async input => {
      calls.push(String(input));
      const url = new URL(String(input), 'https://study.invalid');
      const next = url.searchParams.has('cursor');
      const room = url.searchParams.get('class_session_id') ?? (next ? 'second' : 'first');
      return Response.json({ items: [{ id: next ? 'b' : 'a', class_session_id: room }], next_cursor: next ? null : 'later' });
    };
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
    expect((await client.allQuestions()).items.map(item => item.class_session_id)).toEqual(['first', 'second']);
    expect((await client.questions('only')).items.map(item => item.class_session_id)).toEqual(['only', 'only']);
    expect(calls).toEqual([
      '/api/web/v1/questions?limit=100',
      '/api/web/v1/questions?limit=100&cursor=later',
      '/api/web/v1/questions?class_session_id=only&limit=100',
      '/api/web/v1/questions?class_session_id=only&limit=100&cursor=later',
    ]);
  });

  it('does not cache an unscoped question or a row from a different classroom', async () => {
    const response = (row: object) => Response.json({ items: [row], next_cursor: null });
    const transport = vi.fn().mockResolvedValueOnce(response({ id: 'q1' }))
      .mockResolvedValueOnce(response({ id: 'q2', class_session_id: 'another' }));
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
    await expect(client.allQuestions()).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(client.questions('only')).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('stops pagination when the reader closes even if the first page arrives late', async () => {
    const controller = new AbortController();
    const transport = vi.fn(async () => {
      controller.abort();
      return Response.json({ items: [], next_cursor: 'next' });
    });
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
    await expect(client.allTasks(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('discards a single late response without consuming it or publishing the data', async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    const transport = vi.fn(async () => {
      controller.abort();
      return response;
    });
    const client = createApiClient({ epoch: 1, isCurrent: () => true }, transport);
    await expect(client.getCourses(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
    await expect(client.getCourses(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).toHaveBeenCalledOnce();
  });
});

describe('INT-6 export file download', () => {
  const scope = { epoch: 1, isCurrent: () => true };
  const file = Uint8Array.from({ length: 9_000_000 }, (_, index) => index % 251);
  const hex = async (bytes: Uint8Array<ArrayBuffer>) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(value => value.toString(16).padStart(2, '0')).join('');
  /** The server's rules: single ranges only, a ticket that can run out, and the file named by the first answer. */
  async function server(change: { digest?: string; whole?: boolean; expireAt?: number; failAt?: number; nextVersion?: string; asset?: string; session?: boolean } = {}) {
    const sha256 = change.digest ?? await hex(file);
    const seen: { tickets: (string | null)[]; ranges: string[] } = { tickets: [], ranges: [] };
    let failed = false;
    const transport = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const url = String(input);
      if (init?.method === 'POST') {
        seen.tickets.push(headers.get('X-Asset-Version'));
        const number = seen.tickets.length;
        return new Response(JSON.stringify({ download_path: `/api/web/v1/media/${change.asset ?? 'a'}/content?ticket=${number}`, expires_at: '2026-12-03T00:00:00Z', requires_session: change.session ?? true }),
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

  it('removes the retry timer when a download is cancelled during backoff', async () => {
    const { seen, client } = await server({ failAt: 0 });
    const leaving = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = client.exportFile('a', leaving.signal, vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      leaving.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(vi.getTimerCount()).toBe(0);
      expect(seen.ranges).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('checks the declared length and media type before handing a one-range download to the browser', async () => {
    const content = new TextEncoder().encode('示例');
    const digest = await hex(content);
    const size = String(content.length);
    const request = (length: string, mediaType: string, declared: string) => {
      const transport = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'POST'
        ? Response.json({ download_path: '/api/web/v1/media/a/content?ticket=one', requires_session: true },
          { headers: { 'X-Asset-Version': 'v1', 'X-Archive-SHA256': digest, 'X-Archive-Length': length } })
        : new Response(content, { status: 206, headers: { 'Content-Range': `bytes 0-${content.length - 1}/${size}`,
          'Content-Type': mediaType, 'Content-Length': declared } }));
      return createApiClient(scope, transport).exportFile('a', signal(), vi.fn());
    };
    const download = await request(size, 'text/markdown; charset=utf-8', size);
    expect(download.name).toBe('classroom-export.md');
    expect(await download.blob.text()).toBe('示例');
    await expect(request(size + 'e0', 'text/markdown', size)).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(request(size, 'application/octet-stream', size)).rejects.toMatchObject({ kind: 'invalid_response' });
    await expect(request(size, 'application/zip', '1')).rejects.toMatchObject({ kind: 'invalid_response' });
  });

  it('will not read a ticket for a different file or without a session', async () => {
    for (const change of [{ asset: 'b' }, { session: false }]) {
      const { seen, client } = await server(change);
      await expect(client.exportFile('a', signal(), () => undefined)).rejects.toMatchObject({ kind: 'invalid_response' });
      expect(seen.ranges).toHaveLength(0);
    }
  });

  it('enforces the archive limit and exact range size even without a Content-Length', async () => {
    const ticket = (size: number) => Response.json({
      download_path: '/api/web/v1/media/a/content?ticket=one', requires_session: true, expires_at: '2026-12-14T00:00:00Z',
    }, { headers: { 'X-Asset-Version': 'v1', 'X-Archive-SHA256': '0'.repeat(64), 'X-Archive-Length': String(size) } });
    for (const [declared, actual] of [[500_000_001, 0], [4, 3], [4, 5]]) {
      const transport = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'POST' ? ticket(declared)
        : new Response(new Uint8Array(actual), { status: 206, headers: { 'Content-Range': 'bytes 0-3/4', 'Content-Type': 'application/zip' } }));
      const progress = vi.fn();
      await expect(createApiClient(scope, transport).exportFile('a', signal(), progress)).rejects.toMatchObject({ kind: 'invalid_response' });
      expect(transport).toHaveBeenCalledTimes(actual ? 2 : 1);
      expect(progress).not.toHaveBeenCalled();
    }
  });

  it('cancels a whole-file response before consuming its body', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }));
    const transport = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'POST'
      ? Response.json({ download_path: '/api/web/v1/media/a/content?ticket=one', requires_session: true },
        { headers: { 'X-Asset-Version': 'v1', 'X-Archive-SHA256': '0'.repeat(64), 'X-Archive-Length': '4' } })
      : response);
    await expect(createApiClient(scope, transport).exportFile('a', signal(), vi.fn())).rejects.toMatchObject({ kind: 'invalid_response' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('cancels a stalled range read and releases its lock without reissuing the request', async () => {
    const leaving = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2])); }, cancel });
    const transport = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'POST'
      ? Response.json({ download_path: '/api/web/v1/media/a/content?ticket=one', requires_session: true },
        { headers: { 'X-Asset-Version': 'v1', 'X-Archive-SHA256': '0'.repeat(64), 'X-Archive-Length': '4' } })
      : new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-3/4', 'Content-Type': 'application/zip' } }));
    const progress = vi.fn();
    const download = createApiClient(scope, transport).exportFile('a', leaving.signal, progress);
    await vi.waitFor(() => expect(body.locked).toBe(true));
    leaving.abort();
    await expect(download).rejects.toMatchObject({ name: 'AbortError' });
    expect(body.locked).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not issue a cancelled ticket or deliver a file after cancellation on the last range', async () => {
    const { seen, client } = await server();
    const leaving = new AbortController();
    leaving.abort();
    await expect(client.exportFile('a', leaving.signal, () => undefined)).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen.tickets).toHaveLength(0);
    const closing = new AbortController();
    await expect(client.exportFile('a', closing.signal, (received, total) => {
      if (received === total) closing.abort();
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen.ranges).toHaveLength(3);
  });
});
