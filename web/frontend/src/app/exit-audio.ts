import { sha256 } from '../capture/ports';
import type { LiveClassroom } from './live-classroom';

export type ExitAudio = ReturnType<LiveClassroom['exitAudio']> & { elsewhere: boolean };
const pages = new Map<string, { room: LiveClassroom; close(): void }>();
let pageId: string | undefined;

// Lock names are visible to this origin. Publish only a risk flag under an opaque session scope.
const scope = async (sessionId: string) => 'classroom-os:audio:' + await sha256(new TextEncoder().encode(sessionId)) + ':';
function webLocks(): LockManager | undefined {
  try { return navigator.locks; } catch { return undefined; }
}

/** One signed-in workspace per page. No recording data or counts are sent to peers or persisted. */
export function registerExitAudio(sessionId: string, room: LiveClassroom): () => void {
  pages.get(sessionId)?.close();
  const manager = webLocks();
  let name: string | undefined;
  let release: (() => void) | undefined;
  const update = () => {
    if (!manager || !name) return;
    if (!room.unsafeToLeave()) { release?.(); release = undefined; return; }
    if (release) return;
    const held = new Promise<void>(resolve => { release = resolve; });
    const mine = release;
    // A closed tab automatically gives up the lock, even if its effect cleanup never ran.
    void manager.request(name, () => held).catch(() => { if (release === mine) release = undefined; });
  };
  const unsubscribe = room.subscribe(update);
  const close = () => {
    if (pages.get(sessionId)?.close !== close) return;
    pages.delete(sessionId);
    unsubscribe();
    release?.();
  };
  pages.set(sessionId, { room, close });
  if (manager) void scope(sessionId).then(prefix => {
    if (pages.get(sessionId)?.close !== close) return;
    pageId ??= crypto.randomUUID();
    name = prefix + pageId;
    update();
  }).catch(() => undefined);
  return close;
}

/** Read the local room last so a final audio tail or a session change during the query is observed. */
export async function readExitAudio(sessionId: string): Promise<ExitAudio> {
  const manager = webLocks();
  let elsewhere = false;
  if (manager) {
    const prefix = await scope(sessionId);
    const { held, pending } = await manager.query();
    elsewhere = [...held ?? [], ...pending ?? []].some(lock => lock.name?.startsWith(prefix) && lock.name !== prefix + pageId);
  }
  const audio = pages.get(sessionId)?.room.exitAudio() ?? { active: false, pending: 0, unsafe: false, fingerprint: '' };
  return { ...audio, elsewhere, fingerprint: elsewhere ? audio.fingerprint + ':other' : audio.fingerprint };
}
