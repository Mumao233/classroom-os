import type { AuthClient } from '../api/auth-client';
import type { components } from '../generated/openapi';
import { draftExportId } from '../cache/exit-inventory';
import { HistoricalCache, listLeftovers, removeLeftover } from '../cache/historical-cache';
import type { RecoverableKey } from '../cache/historical-cache';
import { AuthenticatedSyncClient } from './client';
import type { SyncOperation } from './client';
import { OfflineSyncRuntime, SyncError } from './runtime';

type S = components['schemas'];
export type RecoveryOutcome = S['CacheKeyResolution']['outcome'];
export type RecoveredText = { id: string; title: string; text: string };

/** Every historical key of the account, oldest deadline first. */
export async function listRecoverableKeys(auth: Pick<AuthClient, 'request'>): Promise<RecoverableKey[]> {
  const keys = new Map<string, RecoverableKey>();
  let cursor: string | null = null;
  do {
    const page: S['RecoverableCacheKeyPage'] = await auth.request(`/me/cache-recovery?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const key of page.items) keys.set(key.key_id, key);
    if (page.next_cursor === cursor) break;
    cursor = page.next_cursor;
  } while (cursor);
  return [...keys.values()];
}

function describe(operation: SyncOperation): { title: string; text: string } {
  if (operation.object_type !== 'personal_revision') return { title: '修改', text: JSON.stringify(operation.payload, null, 2) };
  const { body_markdown: body, personal_note: note } = operation.payload;
  return { title: '个人稿', text: note ? `${body}\n\n## 个人补充\n\n${note}` : body };
}

/** Read only through the runtime's source-authorized draft and conflict paths, for a current or recovered key. */
export async function exportDraftText(runtime: OfflineSyncRuntime): Promise<{ items: RecoveredText[]; withheld: number }> {
  const window = runtime.authorizationWindow;
  const before = runtime.snapshot();
  if (!before.unlocked) throw new SyncError('LOCKED');
  const items: RecoveredText[] = [];
  let withheld = 0;
  for (const reference of await runtime.draftReferencesForExport()) {
    try { items.push({ id: draftExportId(reference), ...describe(await runtime.readDraftPayload(reference)) }); }
    catch (error) { if (!runtime.snapshot().unlocked) throw error; withheld++; }
  }
  for (const entry of await runtime.listConflictDraftSources()) {
    if (!entry.source) { withheld++; continue; }
    for (const draft of await runtime.readConflictDrafts(entry.source)) {
      items.push({ id: draftExportId(draft.reference), title: '未提交的合并稿', text: draft.note ? `${draft.body}\n\n## 个人补充\n\n${draft.note}` : draft.body });
    }
  }
  // While later entries were being checked, an earlier source may have been withdrawn.
  const after = runtime.snapshot();
  if (!after.unlocked || window !== runtime.authorizationWindow) throw new SyncError('LOCKED');
  if (JSON.stringify(before.revocations) !== JSON.stringify(after.revocations)) throw new SyncError('AUTHORITY_UNAVAILABLE');
  return { items, withheld };
}

/**
 * One earlier device's drafts, opened with its recovered key. Sending, receipts, conflicts and the check that the account
 * may still read each source are the ordinary runtime's; nothing can be edited or stored here.
 */
export class HistoricalRecovery extends OfflineSyncRuntime {
  private readonly unsubscribe: () => void;
  private readonly exported = new Set<string>();
  /** One resolution request: an answer that was lost is asked for again with the same key. */
  private resolution: { outcome: RecoveryOutcome; key: string } | null = null;

  constructor(private readonly auth: AuthClient, readonly source: RecoverableKey, private readonly databaseName?: string) {
    let identity: string | null = null;
    super(new HistoricalCache(auth, source, { enabled: true, databaseName }), new AuthenticatedSyncClient(auth), { enabled: true, identity: () => identity });
    this.unsubscribe = auth.subscribeSession(session => { identity = session ? JSON.stringify([session.user.id, session.device_id, session.session_id]) : null; });
  }

  private get historical() { return this.cache as HistoricalCache; }

  /** Proves the recovery for a key whose content is not in this browser, so it can be given up from here. */
  confirmOnly(password: string, mfaCode?: string) { return this.historical.confirmOnly(password, mfaCode); }

  /** Everything still stored and readable, as text for a file. Content the account may no longer read is only counted. */
  async exportText(): Promise<{ items: RecoveredText[]; withheld: number }> {
    const result = await exportDraftText(this);
    for (const item of result.items) this.exported.add(item.id);
    return result;
  }

  /** What is still stored under this key, and how much of it was not written to an exported file. */
  async remaining(): Promise<{ items: number; unexported: number }> {
    const references = await this.cache.pendingDraftReferences();
    return { items: references.length, unexported: references.filter(reference => !this.exported.has(draftExportId(reference))).length };
  }

  /**
   * Records the outcome on the server, then deletes the ciphertext here. Without the server's answer nothing is deleted.
   * `synced` needs an empty partition and `exported` a file holding every remaining item; otherwise it is an abandonment.
   */
  async finish(outcome: RecoveryOutcome): Promise<S['CacheKeyResolutionResult']> {
    const session = await this.auth.bootstrap();
    if (!session || !this.historical.wasRecovered) throw new SyncError('LOCKED');
    if (outcome !== 'abandoned') {
      const left = await this.remaining();
      if (outcome === 'synced' ? left.items : left.unexported) throw new SyncError('INVALID_RESOLUTION');
    }
    if (this.resolution?.outcome !== outcome) this.resolution = { outcome, key: crypto.randomUUID() };
    const result = await this.auth.request<S['CacheKeyResolutionResult']>(`/me/cache-recovery/${this.source.key_id}/resolve`,
      { outcome, resolution_confirmed: true }, { key: this.resolution.key });
    if (result.key_id !== this.source.key_id || result.outcome !== outcome) throw new SyncError('INVALID_RECEIPT');
    this.historical.lock();
    await removeLeftover(session.user.id, session.device_id,
      { deviceId: this.source.source_device_id, keyId: this.source.key_id, scope: this.source.scope }, this.databaseName);
    return result;
  }

  override close() { this.unsubscribe(); super.close(); }
}

export { listLeftovers, removeLeftover };
export type { Leftover, RecoverableKey } from '../cache/historical-cache';
