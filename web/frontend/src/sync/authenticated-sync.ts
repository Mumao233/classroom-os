import type { AuthClient } from '../api/auth-client';
import type { components } from '../generated/openapi';
import { AuthenticatedCache } from '../cache/auth-cache';
import type { CacheOptions } from '../cache/types';
import { AuthenticatedSyncClient } from './client';
import { OfflineSyncRuntime, SyncError } from './runtime';

export type OfflineSyncOptions = Omit<CacheOptions, 'recordingEnabled'> & { reportPending?: boolean | (() => boolean) };

class OfflineSyncCache extends AuthenticatedCache {
  protected override get allowsSyncRecords(): boolean { return true; }
}

/** Default-off normal entry point for the authenticated application and downstream editors. */
export class AuthenticatedOfflineSync extends OfflineSyncRuntime {
  private readonly unsubscribe: () => void;
  private reporting = false;
  private reportAgain = false;
  private reportsRefused = false;
  private deviceId: string | null = null;
  private reported: { key: string; items: number } | null = null;
  constructor(private readonly auth: AuthClient, private readonly configuration: OfflineSyncOptions = {}) {
    const options = configuration;
    let identity: string | null = null;
    super(new OfflineSyncCache(auth, { ...options, recordingEnabled: false }), new AuthenticatedSyncClient(auth), { enabled: options.enabled, identity: () => identity });
    this.unsubscribe = auth.subscribeSession(session => { this.deviceId = session?.device_id ?? null; identity = session ? JSON.stringify([session.user.id, session.device_id, session.session_id]) : null; });
    if (options.enabled) this.addEventListener('change', () => { void this.reportPending(); });
  }

  /**
   * Advisory only. A zero count can predate offline edits and never resolves a draft key or cancels reminders.
   */
  private async reportPending(): Promise<void> {
    const allowed = this.configuration.reportPending;
    if (this.reportsRefused || allowed === false || (typeof allowed === 'function' && !allowed())) return;
    if (this.reporting) { this.reportAgain = true; return; }
    this.reporting = true;
    try {
      do {
        this.reportAgain = false;
        const cache = this.cache as OfflineSyncCache;
        const key = this.snapshot().unlocked ? cache.openKeyId('drafts') : null;
        if (!key || !this.deviceId) return;
        const items = Math.min((await cache.pendingDraftReferences()).length, 100_000);
        if (typeof allowed === 'function' && !allowed()) return;
        if (this.reported?.key === key && this.reported.items === items) continue;
        const body: components['schemas']['CachePendingReport'] = { device_id: this.deviceId, key_id: key, pending_items: items };
        await this.auth.request('/me/cache-pending', body);
        this.reported = { key, items };
      } while (this.reportAgain);
    } catch (error) {
      // A deployment without cache recovery, or a device the server does not trust, is not asked again.
      if (['SERVICE_DISABLED', 'FORBIDDEN', 'NOT_FOUND'].includes((error as { code?: string }).code ?? '')) this.reportsRefused = true;
    } finally { this.reporting = false; }
  }

  override async unlock(password: string, mfaCode?: string) {
    if (!this.configuration.enabled) throw new SyncError('DISABLED');
    const session = await this.auth.bootstrap();
    if (!session) throw new SyncError('LOCKED');
    await super.unlock(password, mfaCode);
    // An empty queue restores without a change event. Report that observation explicitly.
    void this.reportPending();
  }

  override async unlockLearning(password: string, mfaCode?: string) {
    if (!this.configuration.enabled) throw new SyncError('DISABLED');
    if (!await this.auth.bootstrap()) throw new SyncError('LOCKED');
    await super.unlockLearning(password, mfaCode);
  }

  override close() { this.unsubscribe(); super.close(); }
}
