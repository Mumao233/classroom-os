import { cloudTextLength, contextLimit, questionLimit, validCloudText } from '../domain/cloud-text';
import { ApiClientError, readSmallJson } from './client';

export type CloudModel = { configured: boolean; model: string; revision: number; host: string; api_url: string | null };
export type CaptionBatch = { partial: string; finals: string[] };
export type CloudAnswer = { answer: string; reasoning_content?: string };
export type CloudOffer = { classId: string; config: CloudModel; confirmed: true };
export const cloudDefaults = {
  asr: { url: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference', models: ['fun-asr-realtime', 'fun-asr-realtime-2026-02-28'] },
  ai: { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', models: ['qwen-plus', 'qwen-flash'] },
};
export type CloudKind = keyof typeof cloudDefaults;
export type CloudStatus = Record<CloudKind, CloudModel>;
export type HelpContent = Record<'guide' | 'faq', { title: string; body: string }[]>;
export type SiteLimits = {
  enabled: boolean; email_day: number; ip_hour: number; site_day: number; site_total: number;
  cooldown_seconds: number; expires_in: number; max_attempts: number; verify_ip: number; verify_total: number;
  cloud_month: number; asr_month: number; ai_month: number; asr_minutes: number; ai_requests: number;
  asr_enabled: boolean; ai_enabled: boolean;
};
export type SiteSection = 'mail' | 'cloud' | 'help';
export type SiteSettings = SiteLimits & {
  revision: number; sent_total: number; sent_day: number; help_content: HelpContent | null;
  recent: { revision: number; section: SiteSection; saved_at: string }[];
};
export type ProviderUsage = {
  day: string; user_id: string; email: string | null; kind: CloudKind; model: string;
  requests: number; reported: number; missing: number; pending: number;
  input_tokens: number | null; output_tokens: number | null; total_tokens: number | null; asr_seconds: number | null;
};
type UsagePage = { month: string; next_cursor: string | null; items: ProviderUsage[] };
export type CloudChange = {
  kind: CloudKind; model: string; revision: number; api_url: string; price_confirmed: boolean;
  key: string | null; password: string; mfa_code: string;
};
const privateSuffixes = new Set(['localhost', 'local', 'internal', 'localdomain', 'lan', 'home', 'corp', 'invalid', 'test', 'onion', 'arpa']);
function validHost(host: string) {
  if (typeof host !== 'string' || host.length > 253) return false;
  const labels = host.split('.');
  const suffix = labels[labels.length - 1];
  return labels.length > 1 && /^[a-z]{2,63}$/.test(suffix) && !privateSuffixes.has(suffix)
    && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}
// Parse the literal spelling. URL() would silently normalise dot segments and explicit ports.
export function cloudHost(kind: CloudKind, url: string): string | null {
  if (typeof url !== 'string' || url.length > 512) return null;
  const match = /^(wss|https):\/\/([a-z0-9.-]+)\/([A-Za-z0-9._~:/-]+)$/.exec(url);
  if (!match || match[1] !== (kind === 'asr' ? 'wss' : 'https') || !validHost(match[2])
    || match[3].split('/').some(part => !part || part === '.' || part === '..')) return null;
  return match[2];
}
// Only expand the administrator's input. Stored URLs, wire validation and ASR
// must continue to use the literal endpoint selected for that revision.
export function resolveCloudUrl(kind: CloudKind, input: string) {
  if (kind !== 'ai' || input.length > 512) return input;
  const base = /^(https:\/\/(?:[a-z0-9.-]+|api\.deepseek\.com\/v1))\/?$/.exec(input);
  if (!base) return input;
  const endpoint = base[1] + '/chat/completions';
  return cloudHost(kind, endpoint) ? endpoint : input;
}
export const validCloudModel = (value: string) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(value);
export const customPrice = (kind: CloudKind, url: string, model: string) =>
  url !== cloudDefaults[kind].url || !cloudDefaults[kind].models.includes(model);
export function validCloudKey(value: string, host: string) {
  if (typeof value !== 'string' || value.length < 16 || value.length > 512) return false;
  return host === 'dashscope.aliyuncs.com' ? /^sk-(?!sp-)[a-zA-Z0-9._-]{13,509}$/.test(value)
    : /^[A-Za-z0-9._~+/-]+={0,2}$/.test(value);
}
type PCM = Uint8Array<ArrayBuffer>;
const prefix = '/api/web/v1/alpha-cloud';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = (): never => { throw new ApiClientError('invalid_response'); };
const count = (n: number | null): n is number => Number.isSafeInteger(n) && n !== null && n >= 0;

function validUsage(row: ProviderUsage, month: string) {
  if (!row || typeof row.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.day) || row.day.slice(0, 7) !== month
    || !Number.isFinite(Date.parse(row.day)) || new Date(row.day).toISOString().slice(0, 10) !== row.day
    || typeof row.user_id !== 'string' || !uuid.test(row.user_id)
    || (row.email !== null && (typeof row.email !== 'string' || !row.email || row.email.length > 254))
    || (row.kind !== 'ai' && row.kind !== 'asr') || !validCloudModel(row.model)
    || ![row.requests, row.reported, row.missing, row.pending].every(count)
    || row.requests !== row.reported + row.missing + row.pending) return false;
  const tokens = row.kind === 'ai' && row.reported > 0;
  const seconds = row.kind === 'asr' && row.reported > 0;
  return (tokens ? count(row.input_tokens) && count(row.output_tokens) && count(row.total_tokens)
      && row.input_tokens + row.output_tokens === row.total_tokens
    : row.input_tokens === null && row.output_tokens === null && row.total_tokens === null)
    && (seconds ? count(row.asr_seconds) && row.asr_seconds > 0 : row.asr_seconds === null);
}

function validSelection(kind: CloudKind, model: string, revision: number) {
  return (kind === 'asr' || kind === 'ai') && validCloudModel(model)
    && Number.isSafeInteger(revision) && revision >= 0 && revision < Number.MAX_SAFE_INTEGER;
}
function model(kind: CloudKind, value: CloudModel): CloudModel {
  if (typeof value?.configured !== 'boolean' || !validSelection(kind, value.model, value.revision)
    || !validHost(value.host) || (value.api_url !== null && cloudHost(kind, value.api_url) !== value.host)) invalid();
  return { configured: value.configured, model: value.model, revision: value.revision, host: value.host, api_url: value.api_url };
}
function status(value: CloudStatus): CloudStatus {
  return { asr: model('asr', value?.asr), ai: model('ai', value?.ai) };
}
function offer(kind: CloudKind, { classId, config, confirmed }: CloudOffer) {
  if (confirmed !== true || !uuid.test(classId) || !model(kind, config).configured) invalid();
  return { class_session_id: classId, confirmed: true, host: config.host, model: config.model, revision: config.revision, consent: 'alpha-cloud-v2' };
}
function batch(value: CaptionBatch): CaptionBatch {
  if (!validCloudText(value?.partial, 8192, true) || !Array.isArray(value.finals) || value.finals.length > 128) invalid();
  let remaining = 16_384;
  for (const line of value.finals) {
    if (typeof line !== 'string' || !line.trim()) invalid();
    const count = cloudTextLength(line);
    if (count === null || count > 8192 || count > remaining) return invalid();
    remaining -= count;
  }
  return { partial: value.partial, finals: value.finals };
}
function stream(id: string) {
  if (!uuid.test(id)) invalid();
  return '/streams/' + id;
}

export type CloudSessionEvents = { verify: () => void; ended: () => void };

/** Session-scoped requests. Every send is one attempt, including after a missing response. */
export function createAlphaCloudClient(token: () => string | null, transport: typeof fetch = fetch, session?: CloudSessionEvents) {
  async function request<T>(path: string, body: object | undefined, timeout: number, signal?: AbortSignal): Promise<T> {
    const csrf = token();
    if (!csrf || signal?.aborted) throw new ApiClientError('stale');
    const stop = new AbortController();
    const abort = () => stop.abort();
    const timer = setTimeout(abort, timeout);
    signal?.addEventListener('abort', abort, { once: true });
    const assertSession = (unread?: Response) => {
      const stale = signal?.aborted || csrf !== token();
      if (stale || stop.signal.aborted) void unread?.body?.cancel().catch(() => undefined);
      if (stale) throw new ApiClientError('stale');
      if (stop.signal.aborted) throw new ApiClientError('network');
    };
    try {
      const binary = body instanceof Uint8Array;
      const headers: Record<string, string> = { 'X-CSRF-Token': csrf };
      if (body) {
        headers['Idempotency-Key'] = crypto.randomUUID();
        headers['Content-Type'] = binary ? 'application/octet-stream' : 'application/json';
      }
      const response = await transport.call(globalThis, prefix + path, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: stop.signal,
        method: body ? 'POST' : 'GET', headers,
        body: binary ? body as PCM : body ? JSON.stringify(body) : undefined,
      });
      assertSession(response);
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        // Configuration also checks the operator's password. A refusal there
        // needs a session check, never a replay of the settings or credentials.
        if (response.status === 403 || (response.status === 401 && (path === '/configuration' || path === '/publish'))) session?.verify();
        else if (response.status === 401) session?.ended();
        throw new ApiClientError('http', response.status);
      }
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (response.status !== 200 || type !== 'application/json') {
        void response.body?.cancel().catch(() => undefined);
        invalid();
      }
      const result = await readSmallJson(response, stop.signal).catch(invalid);
      assertSession();
      return result as T;
    } catch (error) {
      assertSession();
      if (error instanceof ApiClientError) throw error;
      throw new ApiClientError('network');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
  return {
    async status(signal: AbortSignal) {
      return status(await request<CloudStatus>('/status', undefined, 10_000, signal));
    },
    async settings(signal: AbortSignal) {
      return request<SiteSettings>('/settings', undefined, 10_000, signal);
    },
    async publish(change: { revision: number; section: SiteSection; values: Partial<SiteLimits> | HelpContent;
      password: string; mfa_code: string }, signal: AbortSignal) {
      const saved = await request<SiteSettings>('/publish', change, 20_000, signal);
      if (saved?.revision !== change.revision + 1) invalid();
      return saved;
    },
    async usage(month: string, signal: AbortSignal) {
      if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)) invalid();
      const csrf = token();
      const rows: ProviderUsage[] = [];
      const seen = new Set<string>();
      let cursor: string | null = null;
      do {
        if (csrf !== token()) throw new ApiClientError('stale');
        const path: string = '/usage?month=' + month + (cursor ? '&cursor=' + cursor : '');
        const page: UsagePage = await request<UsagePage>(path, undefined, 15_000, signal);
        if (page?.month !== month || !Array.isArray(page.items) || page.items.length > 64) invalid();
        for (const row of page.items) {
          if (!validUsage(row, month)) invalid();
          const id = [row.day, row.user_id, row.kind, row.model].join('|');
          if (seen.has(id)) invalid();
          seen.add(id);
          rows.push(row);
        }
        cursor = page.next_cursor;
        if (cursor !== null) {
          if (typeof cursor !== 'string' || !/^[0-9a-f]{72}$/.test(cursor) || seen.has(cursor) || !page.items.length) invalid();
          seen.add(cursor);
        }
      } while (cursor);
      return rows;
    },
    async configure({ kind, model, revision, api_url, price_confirmed, key, password, mfa_code }: CloudChange, signal: AbortSignal) {
      const host = cloudHost(kind, api_url);
      if (!host || !validSelection(kind, model, revision)
        || price_confirmed !== (key !== null && customPrice(kind, api_url, model))
        || (key !== null && (!validCloudKey(key, host) || api_url.includes(key) || model.includes(key)))
        || typeof password !== 'string' || !password || [...password].length > 1024
        || typeof mfa_code !== 'string' || !/^[0-9]{6}$/.test(mfa_code)) invalid();
      const updated = status(await request<CloudStatus>('/configuration', {
        kind, model, revision, api_url, price_confirmed, key, password, mfa_code,
      }, 15_000, signal));
      const saved = updated[kind];
      if (saved.revision !== revision + 1 || saved.model !== model || saved.api_url !== api_url
        || saved.configured !== (key !== null)) invalid();
      return updated;
    },
    async open(input: CloudOffer, signal: AbortSignal) {
      const result = await request<{ stream_id: string }>('/open', offer('asr', input), 10_000, signal);
      if (typeof result?.stream_id !== 'string' || !uuid.test(result.stream_id)) invalid();
      return result.stream_id;
    },
    async frame(id: string, sequence: number, bytes: PCM, signal: AbortSignal) {
      if (!Number.isSafeInteger(sequence) || sequence < 0 || !bytes.length || bytes.length % 2 || bytes.length > 32000) invalid();
      return batch(await request<CaptionBatch>(stream(id) + '/frames/' + sequence, bytes, 12_000, signal));
    },
    async finish(id: string, signal: AbortSignal) {
      return batch(await request<CaptionBatch>(stream(id) + '/finish', {}, 15_000, signal));
    },
    async abort(id: string) {
      const result = await request<{ accepted: boolean }>(stream(id) + '/abort', {}, 7_000);
      if (result?.accepted !== true) invalid();
    },
    async ask(input: CloudOffer, question: string, context: string, signal: AbortSignal): Promise<CloudAnswer> {
      if (!validCloudText(question, questionLimit) || !validCloudText(context, contextLimit, true)) invalid();
      const result = await request<CloudAnswer>('/ask', { ...offer('ai', input), question, context }, 32_000, signal);
      if (!validCloudText(result?.answer, 16_384)
        || (result.reasoning_content !== undefined && !validCloudText(result.reasoning_content, 16_384))) invalid();
      return { answer: result.answer, reasoning_content: result.reasoning_content };
    },
  };
}
export type AlphaCloudClient = ReturnType<typeof createAlphaCloudClient>;

export function cloudError(error: unknown) {
  switch (error instanceof ApiClientError ? error.status : undefined) {
    case 401: case 403: return '当前登录或授权已失效，请先核对账号。';
    case 409: return '服务忙或模型配置已变化，请稍后重新核对。';
    case 429: return '服务繁忙或已达本站费用上限，请稍后再试或联系管理员。';
    case 502: case 503: return '云端服务暂不可用，请稍后查看或联系管理员。';
    default: return '未收到有效结果，调用可能已计费，不会自动重试。';
  }
}
