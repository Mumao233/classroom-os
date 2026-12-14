import type { CaptureSource } from '../capture/session';
import { ALPHA_BETA, OWNER_ONLY } from './access';
import { SYNTHETIC_SOURCE_NOTICE, openSyntheticSource } from '../capture/synthetic-source';

/**
 * What this build records. Only a build made with VITE_CAPTURE_SOURCE=synthetic can capture, and it opens no
 * device; every other build shows that capture is unavailable. The microphone needs its own authorization (PR-12b).
 */
export const captureInput: { open: CaptureSource; notice: string } | null =
  !OWNER_ONLY && !ALPHA_BETA && import.meta.env.VITE_CAPTURE_SOURCE === 'synthetic' ? { open: openSyntheticSource, notice: SYNTHETIC_SOURCE_NOTICE } : null;
