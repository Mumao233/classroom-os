import { useEffect, useState, useSyncExternalStore } from 'react';
import type { components } from '../generated/openapi';
import type { OfflineSyncRuntime, PendingDraft } from '../sync/runtime';

type S = components['schemas'];
/** What the learning cache keeps for one review document: the document and the one revision cached with it. */
export type OfflineReviewCopy = { document: S['ReviewDocument']; revision: S['ReviewRevision'] };

/**
 * The server refused this document if either read was refused (anything but a transport failure): it checks the
 * revisions' source access apart from the document's, so a refused revision list withholds the cached copy too.
 */
export function readerDenied(reads: ReadonlyArray<{ isError: boolean; error: unknown }>, transportFailure: (error: unknown) => boolean): boolean {
  return reads.some(read => read.isError && !transportFailure(read.error));
}

/**
 * Whether the editor saves the draft to the encrypted queue on the user's behalf at an expiry event: before the
 * draft window closes, and (when opened on the offline copy, which leaves the screen with learning) before the
 * learning window closes. Only a changed draft is saved: text copied from the version and left as it was is no edit.
 */
export function autoQueueOn(scope: string | undefined, draft: { fromCopy: boolean; canQueue: boolean; body: string; untouched: boolean; pending: boolean }): boolean {
  return (scope === 'drafts' || (draft.fromCopy && scope === 'learning')) && draft.canQueue && draft.body.trim() !== '' && !draft.untouched && !draft.pending;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Re-renders whenever the offline runtime changes (unlock, expiry, queue progress). */
export function useOfflineState(runtime: OfflineSyncRuntime | null | undefined) {
  const json = useSyncExternalStore(
    listener => {
      if (!runtime) return () => undefined;
      runtime.addEventListener('change', listener);
      runtime.addEventListener('locked', listener);
      return () => { runtime.removeEventListener('change', listener); runtime.removeEventListener('locked', listener); };
    },
    () => runtime ? JSON.stringify(runtime.snapshot()) : 'null',
  );
  return JSON.parse(json) as { unlocked: boolean; unlockedScopes: string[]; pending: PendingDraft[]; revocations?: Record<string, number> } | null;
}

/**
 * INT-7 reader port. While learning is unlocked and the server answered, the revision on screen is kept in the
 * encrypted learning cache. When the server cannot be reached and nothing was loaded on this page, the cached
 * copy of the revision the reader opens by default (or of the revision linked here) is read back. Only a
 * transport failure falls back: a refusal by the server (`denied`) drops this document's grants and shows nothing.
 */
export function useOfflineReview(runtime: OfflineSyncRuntime | null | undefined, input: {
  documentId: string; document: S['ReviewDocument'] | undefined; shown: S['ReviewRevision'] | null; reachable: boolean; denied: boolean;
  linkedRevision: string | null; openingRevisionId: string | null;
  /** Nothing from the server can be shown: no document, or no revision after the revisions read failed in transport. */
  missing: boolean;
  /** The server's complete revision list for this document and when it arrived, when its last read succeeded. */
  listed: { items: ReadonlyArray<{ id: string }>; at: number } | null;
}): OfflineReviewCopy | null {
  const state = useOfflineState(runtime);
  const learning = state?.unlockedScopes.includes('learning') ?? false;
  const { document, shown, reachable, denied, linkedRevision, openingRevisionId, missing, listed } = input;
  // The route may spell the UUID in any case; the cache and its grants use the server's canonical form.
  const documentId = input.documentId.toLowerCase();
  // Advances whenever the runtime learns that the server refused or withdrew something of this document.
  const revocation = state?.revocations?.[documentId] ?? 0;
  const [copy, setCopy] = useState<{ value: OfflineReviewCopy; revocation: number } | null>(null);
  const listedItems = listed?.items, listedAt = listed?.at;

  // A revision the server no longer lists is withdrawn too, even though the document itself stays readable. Applied
  // first (effects run in order), so withdrawing one revision does not cancel the caching of the one shown next.
  useEffect(() => {
    if (runtime && listedItems && listedAt !== undefined) runtime.listedRevisions(documentId, listedItems.map(item => item.id), listedAt);
  }, [runtime, listedItems, listedAt, documentId]);

  // Keep what the server just showed. A write that is already cached, or a failure, changes nothing on screen.
  useEffect(() => {
    if (!runtime || !learning || !reachable || !document || !shown || shown.document_id !== document.id) return;
    if (shown.id === openingRevisionId) runtime.rememberDefaultRevision(document.id, document.revision, shown.id);
    const reference = runtime.reviewReference(document.id, shown.id);
    if (!reference || reference.revision !== document.revision) return;
    void runtime.cacheLearning(reference, async () => ({
      objectId: document.id, revision: document.revision, contentRevisionId: shown.id,
      bytes: encoder.encode(JSON.stringify({ document, revision: shown } satisfies OfflineReviewCopy)),
    })).catch(() => undefined);
  }, [runtime, learning, reachable, document, shown, openingRevisionId]);

  // The server refused this document: nothing cached for it may be shown again in this session.
  useEffect(() => { if (runtime && denied) runtime.revokeDocument(documentId); }, [runtime, denied, documentId]);

  // Nothing to show from the server, which could not be reached: read the cached copy instead.
  useEffect(() => {
    setCopy(null);
    if (!runtime || !learning || denied || !missing) return;
    // With the document just read from the server (only the revisions read failed), the copy must be of that very
    // document version and of the revision it opens (the link, else the adopted one): never an older adoption.
    const reference = runtime.reviewReference(documentId, linkedRevision ?? document?.adopted_revision_id ?? null);
    if (!reference) return;
    let current = true;
    void runtime.readLearning(reference).then(bytes => {
      if (!bytes) return;
      try {
        const value = JSON.parse(decoder.decode(bytes)) as OfflineReviewCopy;
        if (current && value.document?.id === documentId && value.revision?.id === reference.contentRevisionId
          && (!document || value.document.revision === document.revision)) setCopy({ value, revocation });
      } finally { bytes.fill(0); }
    }).catch(() => undefined);
    return () => { current = false; };
  }, [runtime, learning, denied, missing, document, documentId, linkedRevision, revocation]);

  // A closed learning window or a refusal takes the plaintext off the screen, in the same render: a copy read before
  // the latest refusal of this document is not shown while the effect above asks for it again.
  return learning && !denied && copy?.revocation === revocation ? copy.value : null;
}
