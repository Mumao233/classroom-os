import type { CaptureSource } from './session';
import { attachPcmWorklet } from './worklet';

/**
 * A generated tone through the real worklet, for builds made with VITE_CAPTURE_SOURCE=synthetic. It opens no
 * device. The microphone source is not part of this build: it needs its own authorization (PR-12b).
 */
export const SYNTHETIC_SOURCE_NOTICE = '此构建使用合成音频：不会打开麦克风，也不会采集真实声音。';
export const openSyntheticSource: CaptureSource = async append => {
  const context = new AudioContext({ sampleRate: 16_000 });
  try {
    const tone = new OscillatorNode(context, { frequency: 220 });
    const level = new GainNode(context, { gain: 0.05 });
    tone.connect(level);
    await context.resume();
    const worklet = await attachPcmWorklet(context, level, append);
    tone.start();
    return {
      failed: () => worklet.status().failed,
      async stop() { tone.stop(); try { await worklet.stop(); } finally { await context.close(); } },
    };
  } catch (error) { await context.close(); throw error; }
};
