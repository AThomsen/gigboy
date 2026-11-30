/**
 * Turning microphone input captured by the stem mixer into a recorded part. The mixer tags every
 * batch of input frames with the song position it was playing at that moment (stemMixer.worklet.ts),
 * so placing the take in the song only needs the round-trip latency subtracted. Kept free of Web
 * Audio so it can be tested in node.
 */

/** Input frames as captured: contiguous, recorded while the song played from `position`. */
export interface InputBatch {
  /** Song position (stem samples, fractional) the mixer played when the first frame came in. */
  position: number;
  /** Player speed (percent) during the batch. */
  speed: number;
  /** Mono input at the AudioContext's rate. */
  frames: Float32Array;
}

export interface AssembledTake {
  /** Mono input in real time at `inputRate`, gaps (buffering) filled with silence. */
  pcm: Float32Array;
  inputRate: number;
  /** Song position (stem samples, fractional) of `pcm[0]`, latency already taken off. */
  startPosition: number;
  /** Player speed (percent) while recording; 100 means `pcm` is already in song time. */
  speed: number;
}

/**
 * Joins input batches into one take. Batches are placed by their song positions, so a dropout
 * (the mixer waiting for audio) leaves silence instead of shifting everything after it.
 * `latencySeconds` is the round trip from the mixer's output to its input: what was recorded at
 * mixer position p was played against position p − latency.
 */
export function assembleTake(
  batches: InputBatch[],
  options: { inputRate: number; stemRate: number; latencySeconds: number },
): AssembledTake | null {
  const usable = batches.filter((b) => b.frames.length > 0);
  if (usable.length === 0) return null;
  const speed = usable[0].speed;
  const first = usable[0].position;
  // Real (input) frames per song sample.
  const framesPerSample = (options.inputRate * 100) / (options.stemRate * speed);
  const placed: Array<{ at: number; frames: Float32Array }> = [];
  let end = 0;
  for (const batch of usable) {
    if (batch.speed !== speed) break; // speed is locked while recording; stop at a change
    const at = Math.round((batch.position - first) * framesPerSample);
    if (at < end - 2) continue; // went backwards (a seek): not part of this take
    const start = Math.max(at, end); // tiny rounding overlaps: keep the earlier frames
    placed.push({ at: start, frames: batch.frames.subarray(start - at) });
    end = start + batch.frames.length - (start - at);
  }
  const pcm = new Float32Array(end);
  for (const { at, frames } of placed) pcm.set(frames, at);
  const latencySamples = (options.latencySeconds * options.stemRate * speed) / 100;
  return { pcm, inputRate: options.inputRate, startPosition: first - latencySamples, speed };
}

/**
 * Trims a take that, after latency compensation, starts before the song does. Returns the take
 * at integer `startSample` and the samples from there on.
 */
export function clampTakeStart(pcm: Float32Array, startPosition: number): { pcm: Float32Array; startSample: number } {
  const startSample = Math.round(startPosition);
  if (startSample >= 0) return { pcm, startSample };
  return { pcm: pcm.subarray(Math.min(pcm.length, -startSample)), startSample: 0 };
}

/** Level the normalization aims for (gated RMS, dBFS), like a well-recorded stem. */
export const NORMALIZE_TARGET_DB = -20;
/** Peaks stay at or below this (dBFS) after the gain. */
export const NORMALIZE_PEAK_CEILING_DB = -1;
/** Blocks quieter than this (dBFS) are pauses and don't count toward the level. */
const GATE_DB = -50;
const BLOCK = 1024;

/**
 * Gain (dB) that brings a take to NORMALIZE_TARGET_DB, measured over the parts where something
 * plays (pauses don't drag the level down), capped so the loudest peak stays under the ceiling.
 * Applied at playback; the stored audio is untouched.
 */
export function normalizationGainDb(pcm: Float32Array): number {
  let peak = 0;
  let power = 0;
  let blocks = 0;
  for (let from = 0; from < pcm.length; from += BLOCK) {
    const to = Math.min(pcm.length, from + BLOCK);
    let sum = 0;
    for (let i = from; i < to; i++) {
      const v = pcm[i];
      sum += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
    }
    const mean = sum / (to - from);
    if (10 * Math.log10(mean || 1e-12) > GATE_DB) {
      power += mean;
      blocks += 1;
    }
  }
  if (blocks === 0 || peak === 0) return 0;
  const levelDb = 10 * Math.log10(power / blocks);
  const peakDb = 20 * Math.log10(peak);
  const gain = Math.min(NORMALIZE_TARGET_DB - levelDb, NORMALIZE_PEAK_CEILING_DB - peakDb);
  return Math.round(Math.min(40, Math.max(-24, gain)) * 10) / 10;
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/** Inputs to the round-trip latency estimate, all in seconds. */
export interface LatencyParts {
  /** AudioContext.outputLatency (0/undefined where the browser doesn't report it). */
  outputLatency?: number;
  /** AudioContext.baseLatency. */
  baseLatency?: number;
  /** MediaTrackSettings.latency of the microphone, where reported. */
  inputLatency?: number;
  /** Delay of the pitch shifter, while it's in the path. */
  shifterLatency?: number;
  /** The user's measured or entered correction for this device. */
  calibration?: number;
}

/**
 * Round trip from the mixer to the ears and back through the microphone. Browsers under-report
 * (Bluetooth is the worst); calibration covers what they miss.
 */
export function estimateLatencySeconds(parts: LatencyParts): number {
  const finite = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const output = finite(parts.outputLatency) || finite(parts.baseLatency);
  const total = output + finite(parts.inputLatency) + finite(parts.shifterLatency) + (Number.isFinite(parts.calibration) ? parts.calibration! : 0);
  return Math.max(0, total);
}

/**
 * Finds click onsets in a recording of the calibration clicks: the first sample of each click
 * that rises above half the loudest peak, after at least `minGap` quiet samples.
 */
export function findOnsets(pcm: Float32Array, minGap: number): number[] {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  if (peak < 0.01) return [];
  const threshold = peak * 0.5;
  const onsets: number[] = [];
  let last = -Infinity;
  for (let i = 0; i < pcm.length; i++) {
    if (Math.abs(pcm[i]) >= threshold && i - last >= minGap) {
      onsets.push(i);
      last = i;
    } else if (Math.abs(pcm[i]) >= threshold) {
      last = i;
    }
  }
  return onsets;
}

/**
 * Latency (seconds) from a calibration take: each expected click (song samples) is matched to the
 * first onset after it, and the median delay wins. Null when too few clicks came through.
 */
export function measureLatencyFromClicks(
  take: AssembledTake,
  expectedClicks: number[],
  stemRate: number,
): number | null {
  // `take.startPosition` was computed with zero latency, so onset positions are raw mixer positions.
  const framesPerSample = (take.inputRate * 100) / (stemRate * take.speed);
  const onsets = findOnsets(take.pcm, Math.round(take.inputRate * 0.15)).map((i) => take.startPosition + i / framesPerSample);
  const delays: number[] = [];
  for (const click of expectedClicks) {
    const onset = onsets.find((o) => o >= click - 1 && o - click < stemRate * 0.5);
    if (onset !== undefined) delays.push((onset - click) / stemRate);
  }
  if (delays.length < Math.ceil(expectedClicks.length / 2)) return null;
  delays.sort((a, b) => a - b);
  return delays[Math.floor(delays.length / 2)];
}
