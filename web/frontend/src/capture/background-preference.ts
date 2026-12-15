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
function read(key: string) {
  if (!key) return 'unavailable';
  if (failed.has(key)) return 'unsaved';
  try {
    const value = localStorage.getItem(key);
    if (value === null || value === '1') return 'on';
    if (value === '0') return 'off';
  } catch { /* Storage blocked or unavailable. */ }
  return 'unavailable';
}

export function backgroundAllowed(ownerId: string): boolean {
  return read(storageKey(ownerId)) === 'on';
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
      const value = enabled ? '1' : '0';
      localStorage.setItem(key, value);
      if (localStorage.getItem(key) === value) failed.delete(key);
      else failed.add(key);
    } catch { failed.add(key); }
    window.dispatchEvent(new Event(changed));
  }, [key]);
  const error = current === 'unavailable' ? '无法读取本机设置，后台录音已关闭。'
    : current === 'unsaved' ? '保存失败。本页已关闭后台录音，其他标签页和下次打开时可能仍沿用原设置。' : '';
  return { enabled: current === 'on', setEnabled, error };
}
