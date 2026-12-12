import { sha256 } from '../capture/ports';
import type { LiveClassroom } from './live-classroom';
import type { OfflineSyncRuntime } from '../sync/runtime';

export type ExitPage = { audio: ReturnType<LiveClassroom['exitAudio']>; edits: number; elsewhere: boolean | null; fingerprint: string };
const pages = new Map<string, { room: LiveClassroom; trackEdits: boolean; close(): void }>();
let pageId: string | undefined;

// Lock names are visible to this origin. Publish only a risk flag under an opaque session scope.
const scope = async (sessionId: string) => 'classroom-os:unsaved:' + await sha256(new TextEncoder().encode(sessionId)) + ':';
function webLocks(): LockManager | undefined {
  try { return navigator.locks; } catch { return undefined; }
}

/** One signed-in workspace per page. No text, recording data or counts are sent to peers or persisted. */
export function registerExitPage(sessionId: string, room: LiveClassroom, trackEdits: boolean, runtime?: OfflineSyncRuntime | null): () => void {
  pages.get(sessionId)?.close();
  const manager = webLocks();
  let name: string | undefined;
  let release: (() => void) | undefined;
  const update = () => {
    if (!manager || !name) return;
    // The local exit count excludes encrypted audio, but peers must wait for that sender too.
    if (!room.unsafeToLeave() && !room.hasPendingAudio() && !(trackEdits && room.drafts.pendingEdits()) && !runtime?.hasUnsavedEditorDrafts()) {
      release?.(); release = undefined; return;
    }
    if (release) return;
    const held = new Promise<void>(resolve => { release = resolve; });
    const mine = release;
    // A closed tab automatically gives up the lock, even if its effect cleanup never ran.
    void manager.request(name, () => held).catch(() => { if (release === mine) release = undefined; });
  };
  const unsubscribe = room.subscribe(update);
  const unsubscribeEdits = trackEdits ? room.drafts.subscribe(update) : undefined;
  runtime?.addEventListener('editorrisk', update);
  const close = () => {
    if (pages.get(sessionId)?.close !== close) return;
    pages.delete(sessionId);
    unsubscribe();
    unsubscribeEdits?.();
    runtime?.removeEventListener('editorrisk', update);
    release?.();
  };
  pages.set(sessionId, { room, trackEdits, close });
  if (manager) void scope(sessionId).then(prefix => {
    if (pages.get(sessionId)?.close !== close) return;
    pageId ??= crypto.randomUUID();
    name = prefix + pageId;
    update();
  }).catch(() => undefined);
  return close;
}

/** Read the local room last so a final audio tail or a session change during the query is observed. */
export async function readExitPage(sessionId: string): Promise<ExitPage> {
  const manager = webLocks();
  let elsewhere: boolean | null = false;
  if (manager) {
    try {
      const prefix = await scope(sessionId);
      const { held, pending } = await manager.query();
      elsewhere = [...held ?? [], ...pending ?? []].some(lock => lock.name?.startsWith(prefix) && lock.name !== prefix + pageId);
    } catch { elsewhere = null; }
  }
  const page = pages.get(sessionId);
  const audio = page?.room.exitAudio() ?? { active: false, pending: 0, unsafe: false, fingerprint: '' };
  const drafts = page?.trackEdits ? page.room.drafts : undefined;
  const edits = drafts?.pendingEdits() ?? 0;
  const fingerprint = JSON.stringify([audio.fingerprint, edits, edits && drafts?.version(), elsewhere]);
  return { audio, edits, elsewhere, fingerprint };
}
