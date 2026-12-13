/** A failed attempt can be a lost answer to a committed write. Never infer a definitive rejection from it. */
const UNCONFIRMED = new Set(['SYNC_FAILED', 'RESULT_UNKNOWN', 'RESULT_UNAVAILABLE', 'STORAGE_UNAVAILABLE', 'RATE_LIMITED', 'SERVICE_DISABLED',
  'CAPACITY_EXCEEDED', 'INVALID_RECEIPT', 'LOCKED', 'PENDING']);
export const unconfirmed = (row: { state: string; error?: string | null }) =>
  row.state === 'failed' && UNCONFIRMED.has(row.error ?? 'SYNC_FAILED');
