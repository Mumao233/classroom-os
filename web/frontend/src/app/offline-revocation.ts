import type { RevocationLedger } from '../features/revocation';
import type { OfflineSyncRuntime } from '../sync/runtime';

/** The ledger knows that access changed before sync can poll for the exact affected sources. */
export function watchOfflineRevocations(ledger: Pick<RevocationLedger, 'subscribe'>, runtime: OfflineSyncRuntime, ownerId: string) {
  // Same origin and account only. No draft, deletion or session identifiers are sent.
  const peers = new BroadcastChannel('classroom-os:offline-revocation:' + ownerId);
  peers.onmessage = event => { if (event.data === 'lock') runtime.lockNow(); };
  const stop = ledger.subscribe(documentId => {
    runtime.lockNow(documentId);
    peers.postMessage('lock');
  });
  return () => { stop(); peers.close(); };
}
