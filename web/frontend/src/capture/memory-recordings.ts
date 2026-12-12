import type { Descriptor, RecordingCachePort } from './ports';

/**
 * Unconfirmed audio of this page only: it is gone when the page closes, so the shell warns before leaving.
 * This path is also used whenever this recording has no explicit local recovery authorization.
 */
export function createMemoryRecordings(): RecordingCachePort {
  const chunks = new Map<string, Uint8Array<ArrayBuffer>>();
  const states = new Map<string, Uint8Array<ArrayBuffer>>();
  const key = (item: Pick<Descriptor, 'capture_epoch_id' | 'seq'>) => `${item.capture_epoch_id}:${item.seq}`;
  return {
    putRecording: async (descriptor, bytes) => { chunks.set(key(descriptor), bytes.slice()); },
    readRecording: async descriptor => chunks.get(key(descriptor))?.slice() ?? null,
    acknowledgeRecording: async receipt => { chunks.delete(key(receipt.descriptor)); },
    saveCaptureState: async (_classroom, epoch, state) => { states.set(epoch, state.slice()); },
    readCaptureState: async (_classroom, epoch) => states.get(epoch)?.slice() ?? null,
  };
}
