import { useMemo, useSyncExternalStore } from 'react';
import type { FlowStates, PresentedFlows } from '../domain/flows';
import type { OfflineSyncRuntime, PendingDraft } from '../sync/runtime';
import { unconfirmed } from '../sync/receipt-state';
import { useAppData } from './data';
import { useClassroomShell } from './classroom';
import { useOfflineState } from './offline-review';

type Sync = PresentedFlows['sync'];
export type DraftStatusPort = { read(classId: string): Promise<boolean>; channel: string };

/** Invalidate peer observations without transmitting any classroom ID, counts or draft metadata. */
export function shareDraftChanges(port: DraftStatusPort, runtime: OfflineSyncRuntime) {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const channel = new BroadcastChannel(port.channel);
  const changed = () => channel.postMessage('check');
  runtime.addEventListener('change', changed);
  runtime.addEventListener('editorrisk', changed);
  return () => {
    runtime.removeEventListener('change', changed);
    runtime.removeEventListener('editorrisk', changed);
    channel.close();
  };
}

/** Check even with the feature switched off: another build can have left encrypted records.
 * A lock clears the runtime's rows. It does not acknowledge any of them. */
export function observeDrafts(port: DraftStatusPort | undefined, id: string, runtime?: OfflineSyncRuntime | null) {
  let present: boolean | null = port ? null : false;
  return {
    snapshot: () => present,
    subscribe(notify: () => void) {
      if (!port || !id) return () => undefined;
      let version = 0;
      let active = true;
      let reading = false;
      // Coalesce bursts during bulk replay. An outdated empty read can never clear a newer warning.
      const check = async () => {
        reading = true;
        while (active) {
          const request = version;
          const found = await port.read(id).catch(() => null);
          if (active && request === version) { present = found; notify(); break; }
        }
        reading = false;
      };
      const refresh = () => {
        version++;
        present = null;
        notify();
        if (!reading) void check();
      };
      const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(port.channel);
      if (channel) channel.onmessage = refresh;
      runtime?.addEventListener('change', refresh);
      runtime?.addEventListener('editorrisk', refresh);
      window.addEventListener('pageshow', refresh);
      window.addEventListener('focus', refresh);
      refresh();
      return () => {
        active = false;
        channel?.close();
        runtime?.removeEventListener('change', refresh);
        runtime?.removeEventListener('editorrisk', refresh);
        window.removeEventListener('pageshow', refresh);
        window.removeEventListener('focus', refresh);
      };
    },
  };
}

/** Merge this classroom's outstanding generations. Only an actual queue row can assert local persistence.
 * Offline and failed refreshes with no stronger evidence say only that the last answer is stale. */
export function classroomSync(cloud: FlowStates['sync'], pending: readonly PendingDraft[], id: string,
  fresh: boolean, edited: boolean, stored: boolean | null): Sync {
  const rows = pending.filter(row => row.reference.ancestry.classSessionId?.toLowerCase() === id.toLowerCase());
  if (cloud === 'conflict' || rows.some(row => row.state === 'conflict')) return 'conflict';
  if (cloud === 'failed' || rows.some(row => row.state === 'restricted' || (row.state === 'failed' && !unconfirmed(row)))) return 'failed';
  if (edited) return 'editing';
  if (rows.some(unconfirmed)) return 'unconfirmed';
  if (cloud === 'local_only' || rows.some(row => row.state === 'local_only')) return 'local_only';
  if (cloud === 'syncing' || rows.some(row => row.state === 'syncing')) return 'syncing';
  return fresh && stored === false ? 'synced' : 'unconfirmed';
}

export function useClassroomSync(id: string, cloud: FlowStates['sync'] | undefined, stale: boolean) {
  const { online, offline, draftStatus } = useAppData();
  const queue = useOfflineState(offline);
  const { drafts } = useClassroomShell();
  useSyncExternalStore(drafts.subscribe, drafts.version, drafts.version);
  const store = useMemo(() => observeDrafts(draftStatus, id, offline), [draftStatus, id, offline]);
  const stored = useSyncExternalStore(store.subscribe, store.snapshot);
  const edited = drafts.pendingEdits(id) > 0;
  return { sync: classroomSync(cloud ?? 'synced', queue?.pending ?? [], id, !!cloud && online && !stale, edited, stored), edited };
}
