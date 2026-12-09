import { useState } from 'react';
import styles from './classroom.module.css';

/**
 * Continue a stopped transcription for the one reason the page shows. A window whose result is unknown may
 * already have been charged: resending it needs the same explicit duplicate-billing confirmation as an AI retry.
 */
export function TranscriptionRetry({ reason, disabled, onRetry }: { reason: string; disabled: boolean; onRetry: (reason: string) => void }) {
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const charged = reason === 'RESULT_UNKNOWN';
  const ready = !charged || confirmed === reason;
  return <>
    {charged && <label className={`${styles.checkbox} ${styles.small}`}><input type="checkbox" checked={confirmed === reason} onChange={event => setConfirmed(event.target.checked ? reason : null)} /><span>我知道原请求可能已收费，继续转写可能重复计费</span></label>}
    <button type="button" className={styles.buttonSecondary} disabled={disabled || !ready} onClick={() => { setConfirmed(null); onRetry(reason); }}>继续转写</button>
  </>;
}
