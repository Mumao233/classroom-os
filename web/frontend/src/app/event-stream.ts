import type { components } from '../generated/openapi';
import type { NotificationCreated, TaskChanged, TranscriptFinal, TranscriptPartial } from '../generated/events';

export type AccountEvent = TranscriptPartial | TranscriptFinal | TaskChanged | NotificationCreated;
const PATH = '/api/web/v1/ws/events';
const HANDLED = new Set<string>(['transcript.partial', 'transcript.final', 'task.changed', 'notification.created']);
const REMEMBERED = 500;
const MAX_RETRY_MS = 30_000;

/**
 * This account's event stream. It only speeds up what the pages can read anyway: after a gap the server cannot
 * replay (`onGap`), the pages read again. Every connection uses a new single-use ticket and continues after the
 * last durable event applied here.
 */
export function createEventStream(options: {
  ticket: () => Promise<components['schemas']['WsTicket']>;
  onEvent: (event: AccountEvent) => void;
  /** Connected without a replay position, or the server dropped it: anything may have changed. */
  onGap: () => void;
  retryMs?: number;
}) {
  const base = options.retryMs ?? 1000;
  let cursor: string | null = null;
  const seen = new Set<string>();

  return {
    /** Connects and reconnects until the returned function is called. */
    start(): () => void {
      let stopped = false;
      let socket: WebSocket | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let failures = 0;
      const again = () => {
        if (stopped) return;
        timer = setTimeout(() => void connect(), Math.min(MAX_RETRY_MS, base * 2 ** Math.min(failures++, 5)));
      };
      const receive = (raw: unknown) => {
        const event = JSON.parse(String(raw)) as { type?: unknown; event_id?: unknown; cursor?: unknown; data?: unknown };
        if (typeof event.type !== 'string' || typeof event.data !== 'object' || event.data === null) throw new Error('INVALID_EVENT');
        failures = 0;
        if (event.type === 'resync.required') { cursor = null; options.onGap(); return; }
        if (event.type === 'replay.complete') { const next = (event.data as { cursor?: unknown }).cursor; if (typeof next === 'string') cursor = next; return; }
        // Replay may repeat an event that was already applied.
        const repeated = typeof event.event_id === 'string' && seen.has(event.event_id);
        if (!repeated && HANDLED.has(event.type)) options.onEvent(event as AccountEvent);
        if (typeof event.event_id === 'string') { seen.add(event.event_id); if (seen.size > REMEMBERED) seen.delete(seen.values().next().value!); }
        if (typeof event.cursor === 'string') cursor = event.cursor;
      };
      async function connect() {
        let ticket: components['schemas']['WsTicket'];
        try { ticket = await options.ticket(); } catch { again(); return; }
        if (stopped) return;
        if (ticket.path !== PATH) { again(); return; }
        const url = new URL(PATH, location.href);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const opened = new WebSocket(url, ticket.subprotocol);
        socket = opened;
        opened.addEventListener('open', () => {
          if (stopped || socket !== opened) return;
          opened.send(JSON.stringify({ type: 'authenticate', ticket: ticket.ticket }));
          if (cursor) opened.send(JSON.stringify({ type: 'resume.after', cursor }));
          else options.onGap();
        });
        opened.addEventListener('message', message => { if (stopped || socket !== opened) return; try { receive(message.data); } catch { opened.close(); } });
        opened.addEventListener('close', () => { if (socket === opened) { socket = null; again(); } });
      }
      void connect();
      return () => { stopped = true; clearTimeout(timer); socket?.close(); socket = null; };
    },
  };
}
