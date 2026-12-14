import type { AuthClient } from '../api/auth-client';
import type { components } from '../generated/openapi';
import { onLocalClock } from './auth-cache';
import { accountMetadata } from './exit-inventory';
import { DATABASE_NAME, cacheTransaction, deleteCacheRecord } from './indexed-db';
import { TrustedCache } from './trusted-cache';
import { CacheError, isCaptureState, namespaceOf } from './types';
import type { CacheMetadata, CacheOptions, CacheScope, CacheWrite } from './types';

type S = components['schemas'];
export type RecoverableKey = S['RecoverableCacheKey'];

/** Unsynced ciphertext one earlier device of this account left in this browser under one key. Metadata only. */
export type Leftover = { deviceId: string; keyId: string; scope: CacheScope; items: number; lastUsedAt: number };

const leftoverDevice = (namespace: string, ownerId: string): string | null => {
  try {
    const [owner, device] = JSON.parse(namespace) as unknown[];
    return owner === ownerId && typeof device === 'string' ? device : null;
  } catch { return null; }
};

/**
 * Drafts and recordings that earlier devices of `ownerId` left here. Each complete sign-in is a new device, so its
 * predecessor's partition stays on disk, encrypted. Other accounts' partitions are neither counted nor mentioned.
 */
export async function listLeftovers(ownerId: string, currentDeviceId: string, databaseName = DATABASE_NAME, includeCompleted = false): Promise<Leftover[]> {
  const records = await cacheTransaction<CacheMetadata[]>(databaseName, 'readonly', (tx, done) => {
    const request = accountMetadata(tx, ownerId);
    request.onsuccess = () => done(request.result as CacheMetadata[]);
  });
  const found = new Map<string, Leftover>();
  const counted = new Set<string>();
  for (const { namespace, header, accessedAt } of records) {
    const deviceId = leftoverDevice(namespace, ownerId);
    if (!deviceId || header.deviceId !== deviceId || header.ownerId !== ownerId || deviceId === currentDeviceId
      || (header.scope !== 'drafts' && header.scope !== 'recording_recovery') || isCaptureState(header)) continue;
    const id = JSON.stringify([deviceId, header.keyId, header.scope]);
    const entry = found.get(id) ?? { deviceId, keyId: header.keyId, scope: header.scope, items: 0, lastUsedAt: 0 };
    // Count a resolution alone after an interrupted acknowledgement, as in the exit inventory.
    const original = header.resolutionOf ?? header;
    const slot = JSON.stringify([id, header.objectId, original.operationId, original.revision, original.generation]);
    if (!counted.has(slot)) { entry.items++; counted.add(slot); }
    entry.lastUsedAt = Math.max(entry.lastUsedAt, accessedAt);
    found.set(id, entry);
  }
  // Acknowledged ciphertext may be gone before the user explicitly resolves
  // the key. Keep only a same-browser completion marker, never plaintext.
  if (includeCompleted) {
    const ids = await cacheTransaction<IDBValidKey[]>(databaseName, 'readonly', (tx, done) => {
      const request = tx.objectStore('namespaces').getAllKeys(IDBKeyRange.bound(
        ['draft-finish-v1', ownerId], ['draft-finish-v1', ownerId, []]));
      request.onsuccess = () => done(request.result);
    });
    for (const id of ids) {
      if (!Array.isArray(id) || id.length !== 4 || id[1] !== ownerId || id[2] === currentDeviceId
        || typeof id[2] !== 'string' || typeof id[3] !== 'string') continue;
      const slot = JSON.stringify([id[2], id[3], 'drafts']);
      if (!found.has(slot)) found.set(slot, { deviceId: id[2], keyId: id[3], scope: 'drafts', items: 0, lastUsedAt: 0 });
    }
  }
  return [...found.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
}

/** Deletes what one earlier device left here under one key. The caller has the user's decision and the server's answer. */
export async function removeLeftover(ownerId: string, currentDeviceId: string, leftover: Pick<Leftover, 'deviceId' | 'keyId' | 'scope'>, databaseName = DATABASE_NAME): Promise<void> {
  if (leftover.deviceId === currentDeviceId) throw new CacheError('INVALID_INPUT');
  const namespace = namespaceOf({ ownerId, deviceId: leftover.deviceId, sessionId: '' });
  await cacheTransaction<void>(databaseName, 'readwrite', (tx, done) => {
    if (leftover.scope === 'drafts') tx.objectStore('namespaces').delete(['draft-finish-v1', ownerId, leftover.deviceId, leftover.keyId]);
    const request = tx.objectStore('metadata').index('namespace').getAll(namespace);
    request.onsuccess = () => {
      for (const record of request.result as CacheMetadata[]) {
        const { header } = record;
        if (header.keyId === leftover.keyId && header.scope === leftover.scope && header.ownerId === ownerId
          && header.deviceId === leftover.deviceId) deleteCacheRecord(tx, record.id);
      }
      done();
    };
  });
}

/**
 * An earlier device's partition, opened for reading with a recovered historical key. It can decrypt, and delete what the
 * server acknowledged or the user gave up. It can never store anything: the key has no encrypt usage.
 */
export class HistoricalCache extends TrustedCache {
  private readonly unsubscribe: () => void;
  private session: S['SessionContext'] | null = null;
  private recovered = false;
  private readonly recoveryDatabase: string;

  constructor(private readonly auth: AuthClient, private readonly source: RecoverableKey, options: CacheOptions = {}) {
    super({ ...options, recordingEnabled: source.scope === 'recording_recovery' && options.recordingEnabled === true });
    this.recoveryDatabase = options.databaseName ?? DATABASE_NAME;
    this.unsubscribe = auth.subscribeSession(session => {
      const same = session && this.session && session.session_id === this.session.session_id
        && session.user.id === this.session.user.id && session.device_id === this.session.device_id;
      if (this.session && !same) {
        this.recovered = false;
        void this.invalidate().catch(() => this.lock());
      }
      this.session = session;
      this.bind(session ? { ownerId: session.user.id, deviceId: source.source_device_id, sessionId: session.session_id } : null);
    });
  }

  protected override get allowsSyncRecords(): boolean { return true; }
  protected override get keyUsages(): KeyUsage[] { return ['decrypt']; }
  /** This session holds (or held) the recovered key, which the server requires before it records a resolution. */
  get wasRecovered() { return this.recovered; }

  protected override localDeadline(expiresAt: string) {
    return Date.parse(onLocalClock(expiresAt, this.auth.serverClockOffset?.() ?? null));
  }

  async unlockScope(scope: CacheScope, password: string, mfaCode?: string): Promise<void> {
    if (scope !== this.source.scope || (scope === 'recording_recovery' && (!this.source.class_session_id || !this.source.capture_epoch_id))) throw new CacheError('INVALID_INPUT');
    await this.unlock(scope, this.source.class_session_id, async () => {
      const grant = await this.release(password, mfaCode);
      grant.key_epoch = grant.key_version;
      grant.expires_at = onLocalClock(grant.expires_at, this.auth.serverClockOffset?.() ?? null);
      return grant;
    }, this.source.capture_epoch_id);
    const session = this.session;
    if (session && scope === 'drafts' && this.source.scope === 'drafts') {
      const id = ['draft-finish-v1', session.user.id, this.source.source_device_id, this.source.key_id];
      await cacheTransaction<void>(this.recoveryDatabase, 'readwrite', (tx, done) => {
        tx.objectStore('namespaces').put({ id, generation: 0 });
        done();
      });
    }
  }

  /** Proves the recovery to the server without opening anything here, for a key whose content is not in this browser. */
  async confirmOnly(password: string, mfaCode?: string): Promise<void> {
    (await this.release(password, mfaCode)).key_material_b64 = '';
  }

  private async release(password: string, mfaCode?: string): Promise<S['CacheRecoverResult']> {
    const session = this.session;
    if (!session) throw new CacheError('LOCKED');
    const devices = await this.auth.request<S['TrustedDevicePage']>('/me/devices');
    const device = devices.items.find(value => value.id === session.device_id);
    if (!device || device.revoked_at) throw new CacheError('LOCKED');
    const { source } = this;
    const body: S['CacheRecoverRequest'] = { device_id: session.device_id, key_epoch: device.key_epoch, source_device_id: source.source_device_id,
      key_id: source.key_id, scope: source.scope, class_session_id: source.class_session_id, recovery_confirmed: true,
      ...(source.capture_epoch_id ? { capture_epoch_id: source.capture_epoch_id } : {}) };
    const grant = await this.auth.change('recoverCache', { kind: 'device', id: session.device_id }, body, password, mfaCode, '/me/cache-recover') as S['CacheRecoverResult'];
    if (this.session?.session_id !== session.session_id) { grant.key_material_b64 = ''; throw new CacheError('STALE_OPERATION'); }
    if (grant.key_id !== source.key_id || grant.source_device_id !== source.source_device_id || grant.key_version !== source.key_version
      || grant.scope !== source.scope || grant.key_epoch !== device.key_epoch || grant.capture_epoch_id !== source.capture_epoch_id
      || (source.scope === 'recording_recovery' && (!source.capture_epoch_id || !grant.recording_destroy_at
        || Date.parse(grant.recording_destroy_at) > Date.parse(source.destroy_at)))) { grant.key_material_b64 = ''; throw new CacheError('INVALID_GRANT'); }
    this.recovered = true;
    return grant;
  }

  /** The partition can hold drafts of other keys (an earlier key version). Those belong to their own list entry. */
  override async pendingDraftReferences(): Promise<CacheWrite[]> {
    return (await super.pendingDraftReferences()).filter(reference => (reference as CacheWrite & { keyId?: string }).keyId === this.source.key_id);
  }

  override put(): Promise<void> { return Promise.reject(new CacheError('DISABLED')); }
  override saveRecoveryDraft(): Promise<void> { return Promise.reject(new CacheError('DISABLED')); }

  override close() { this.unsubscribe(); super.close(); }
}
