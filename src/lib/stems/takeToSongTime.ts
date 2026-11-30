import type { AssembledTake } from './recordTake';
import { createPitchShifter } from './pitchShift';
import { resampledLength, resampleRange } from './resample';

/**
 * Converts an assembled take (real time, at the AudioContext's rate) into song time at the stems'
 * rate. At 100 % speed that is only a rate conversion. A take recorded at a slower (or faster)
 * speed is time-stretched back to the song's tempo with the pitch kept: the player already
 * corrected the backing's pitch while recording, so the part was played in tune.
 */
export async function takeToSongTime(take: AssembledTake, stemRate: number): Promise<Float32Array> {
  const pcm =
    take.inputRate === stemRate
      ? take.pcm
      : resampleRange(take.pcm, 0, 0, resampledLength(take.pcm.length, take.inputRate, stemRate), take.inputRate, stemRate);
  if (take.speed === 100 || pcm.length === 0) return pcm;

  const rate = 100 / take.speed;
  const length = Math.max(1, Math.round(pcm.length / rate));
  const ctx = new OfflineAudioContext({ numberOfChannels: 2, length, sampleRate: stemRate });
  const stretch = await createPitchShifter(ctx);
  await stretch.addBuffers([pcm, pcm]);
  await stretch.schedule({ active: true, output: 0, input: 0, rate, semitones: 0 });
  stretch.connect(ctx.destination);
  const rendered = await ctx.startRendering();
  return rendered.getChannelData(0).slice();
}
