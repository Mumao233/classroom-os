import { sha256Hex } from '../domain/sha256';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

const prefix = 'classroom-os.background.v1.';
const changed = prefix + 'changed';

// The visibility handler must check a persisted opt-out synchronously.
// Partition only this device preference. Never persist the account or session.
function storageKey(ownerId: string) {
  if (typeof ownerId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(ownerId)) return '';
  return prefix + sha256Hex('background:v1:' + ownerId.toLowerCase());
}

// Failed writes must not silently restore an older "on" value in this page.
const failed = new Set<string>();
// Every explicit re-enable starts a different preference revision. A background
// tab can see the final value before either of two queued storage events.
const enabledValue = (value: string) => value === '1' || /^1:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
function read(key: string) {
  if (!key) return 'unavailable';
  if (failed.has(key)) return 'unsaved';
  try {
    const value = localStorage.getItem(key);
    if (value === null) return '1';
    if (enabledValue(value)) return value;
    if (value === '0') return 'off';
  } catch { /* Storage blocked or unavailable. */ }
  return 'unavailable';
}

export function backgroundAllowed(ownerId: string): boolean {
  return backgroundGrant(ownerId) !== null;
}

export function backgroundGrant(ownerId: string): string | null {
  const value = read(storageKey(ownerId));
  return enabledValue(value) ? value : null;
}

// This stream of revocations is distinct from the current checkbox state.
// Do not coalesce a close followed by an open into a single React snapshot.
export function watchBackgroundRevocation(ownerId: string, revoke: () => void) {
  const key = storageKey(ownerId);
  const storage = (event: StorageEvent) => {
    if (event.key === null || (event.key === key && !enabledValue(event.newValue ?? ''))) revoke();
  };
  const local = () => { if (!enabledValue(read(key))) revoke(); };
  window.addEventListener('storage', storage);
  window.addEventListener(changed, local);
  return () => {
    window.removeEventListener('storage', storage);
    window.removeEventListener(changed, local);
  };
}

export function useBackgroundPreference(ownerId: string) {
  const key = useMemo(() => storageKey(ownerId), [ownerId]);
  const subscribe = useCallback((notify: () => void) => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === key || event.key === null) notify();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(changed, notify);
    window.addEventListener('pageshow', notify);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(changed, notify);
      window.removeEventListener('pageshow', notify);
    };
  }, [key]);
  const current = useSyncExternalStore(subscribe, () => read(key));
  const setEnabled = useCallback((enabled: boolean) => {
    if (!key) return;
    try {
      const value = enabled ? '1:' + crypto.randomUUID() : '0';
      localStorage.setItem(key, value);
      if (localStorage.getItem(key) === value) failed.delete(key);
      else failed.add(key);
    } catch { failed.add(key); }
    window.dispatchEvent(new Event(changed));
  }, [key]);
  const error = current === 'unavailable' ? '无法读取本机设置，后台录音已关闭。'
    : current === 'unsaved' ? '保存失败。本页已关闭后台录音，其他标签页和下次打开时可能仍沿用原设置。' : '';
  return { enabled: enabledValue(current), setEnabled, error };
}
