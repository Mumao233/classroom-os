import { useEffect, useState, useSyncExternalStore } from 'react';
import type { components } from '../generated/openapi';
import type { OfflineSyncRuntime, PendingDraft } from '../sync/runtime';

type S = components['schemas'];
/** What the learning cache keeps for one review document: the document and the one revision cached with it. */
export type OfflineReviewCopy = { document: S['ReviewDocument']; revision: S['ReviewRevision'] };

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
  return JSON.parse(json) as { unlocked: boolean; unlockedScopes: string[]; pending: PendingDraft[] } | null;
}

/**
 * INT-7 reader port. While learning is unlocked and the server answered, the revision on screen is kept in the
 * encrypted learning cache. When the server cannot be reached and nothing was loaded on this page, the cached
 * copy of the document's adopted revision (or of the revision linked here) is read back.
 */
export function useOfflineReview(runtime: OfflineSyncRuntime | null | undefined, input: {
  documentId: string; document: S['ReviewDocument'] | undefined; shown: S['ReviewRevision'] | null; reachable: boolean; linkedRevision: string | null;
}): OfflineReviewCopy | null {
  const state = useOfflineState(runtime);
  const learning = state?.unlockedScopes.includes('learning') ?? false;
  const { documentId, document, shown, reachable, linkedRevision } = input;
  const [copy, setCopy] = useState<OfflineReviewCopy | null>(null);

  // Keep what the server just showed. A write that is already cached, or a failure, changes nothing on screen.
  useEffect(() => {
    if (!runtime || !learning || !reachable || !document || !shown || shown.document_id !== document.id) return;
    const reference = runtime.reviewReference(document.id, shown.id);
    if (!reference || reference.revision !== document.revision) return;
    void runtime.cacheLearning(reference, async () => ({
      objectId: document.id, revision: document.revision, contentRevisionId: shown.id,
      bytes: encoder.encode(JSON.stringify({ document, revision: shown } satisfies OfflineReviewCopy)),
    })).catch(() => undefined);
  }, [runtime, learning, reachable, document, shown]);

  // Nothing loaded and the server is away: read the cached copy instead.
  useEffect(() => {
    setCopy(null);
    if (!runtime || !learning || reachable || document) return;
    const reference = runtime.reviewReference(documentId, linkedRevision);
    if (!reference) return;
    let current = true;
    void runtime.readLearning(reference).then(bytes => {
      if (!bytes) return;
      try {
        const value = JSON.parse(decoder.decode(bytes)) as OfflineReviewCopy;
        if (current && value.document?.id === documentId && value.revision?.id === reference.contentRevisionId) setCopy(value);
      } finally { bytes.fill(0); }
    }).catch(() => undefined);
    return () => { current = false; };
  }, [runtime, learning, reachable, document, documentId, linkedRevision]);

  // A closed learning window takes the plaintext off the screen.
  return learning ? copy : null;
}
