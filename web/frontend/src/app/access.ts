/** UI selection only. The private server independently enforces mTLS, identity and route restrictions. */
export const OWNER_ONLY = import.meta.env?.MODE === 'owner';
/** The invitation-only deployment. Its server separately restricts API operations. */
export const ALPHA_BETA = import.meta.env?.MODE === 'alpha';

/** An unsupported browser can still use the authenticated online workspace. */
export function hasOfflineStorage() {
  try {
    return typeof BroadcastChannel === 'function' && typeof indexedDB?.open === 'function'
      && !!crypto.subtle && typeof navigator.locks?.request === 'function';
  } catch { return false; }
}
