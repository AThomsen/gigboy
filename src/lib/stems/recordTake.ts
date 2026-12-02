/**
 * Turning microphone input captured by the stem mixer into a recorded part. The mixer tags every
 * batch of input frames with the song position it was playing at that moment (stemMixer.worklet.ts),
 * so placing the take in the song only needs the round-trip latency subtracted. Kept free of Web
 * Audio so it can be tested in node.
 */

import { DELAY_CONFIDENCE_THRESHOLD, DELAY_PROMINENCE_THRESHOLD, estimateDelay, type DelayEstimate, type DelayWeighting } from './delayEstimate';

/** Input frames as captured: contiguous, recorded while the song played from `position`. */
export interface InputBatch {
  /** Song position (stem samples, fractional) the mixer played when the first frame came in. */
  position: number;
  /** Player speed (percent) during the batch. */
  speed: number;
  /** Audio-clock frame of the first frame (lines the input up with `ReferenceBatch`es). */
  frame?: number;
  /** Mono input at the AudioContext's rate. */
  frames: Float32Array;
}

/** What the player sent to the speakers, on the same audio clock as the input. */
export interface ReferenceBatch {
  frame: number;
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

/** Highest gain (dB) that keeps the loudest peak of `pcm` under the ceiling. */
export function peakLimitGainDb(pcm: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) {
    const a = Math.abs(pcm[i]);
    if (a > peak) peak = a;
  }
  return peak > 0 ? Math.round((NORMALIZE_PEAK_CEILING_DB - 20 * Math.log10(peak)) * 10) / 10 : 40;
}

/** Length (seconds) of the crossfades at each end of a replaced section. */
export const SPLICE_FADE_SECONDS = 0.02;

/**
 * Replaces song samples [from, to) of a recorded part with a new take (both in song samples at
 * the same rate, the take covering a little either side of the section). Equal-power crossfades
 * of `fade` samples centred on each edge hide the joins. The result spans the old part and the
 * section; a gap between them is silence.
 */
export function spliceTake(options: {
  old: Float32Array;
  oldStart: number;
  take: Float32Array;
  takeStart: number;
  from: number;
  to: number;
  fade: number;
}): { pcm: Float32Array; startSample: number } {
  const { old, oldStart, take, takeStart, fade } = options;
  const from = Math.round(options.from);
  const to = Math.max(from, Math.round(options.to));
  const start = Math.min(oldStart, from);
  const end = Math.max(oldStart + old.length, to);
  const pcm = new Float32Array(end - start);
  pcm.set(old, oldStart - start);
  const half = Math.max(1, Math.floor(fade / 2));
  const oldAt = (t: number) => (t >= oldStart && t < oldStart + old.length ? old[t - oldStart] : 0);
  const takeAt = (t: number) => (t >= takeStart && t < takeStart + take.length ? take[t - takeStart] : 0);
  for (let t = Math.max(start, from - half); t < Math.min(end, to + half); t++) {
    // 0 → 1 over the fade in, 1 → 0 over the fade out (the section may be shorter than a fade).
    const fadeIn = Math.min(1, Math.max(0, (t - (from - half)) / (2 * half)));
    const fadeOut = Math.min(1, Math.max(0, ((to + half) - t) / (2 * half)));
    const w = Math.min(fadeIn, fadeOut);
    const newGain = Math.sin((w * Math.PI) / 2);
    const oldGain = Math.cos((w * Math.PI) / 2);
    pcm[t - start] = oldAt(t) * oldGain + takeAt(t) * newGain;
  }
  return { pcm, startSample: start };
}

/**
 * Keeps song samples [from, to) of a take that starts at song sample `startSample`, faded in and
 * out over `fade` samples so the part doesn't start or end with a click. Null when nothing of
 * the take is inside.
 */
export function trimTake(pcm: Float32Array, startSample: number, from: number, to: number, fade: number): { pcm: Float32Array; startSample: number } | null {
  const a = Math.max(startSample, Math.round(from));
  const b = Math.min(startSample + pcm.length, Math.round(to));
  if (b <= a) return null;
  const out = pcm.slice(a - startSample, b - startSample);
  const n = Math.min(Math.round(fade), Math.floor(out.length / 2));
  for (let i = 0; i < n; i++) {
    const g = Math.sin(((i + 0.5) / n) * (Math.PI / 2));
    out[i] *= g;
    out[out.length - 1 - i] *= g;
  }
  return { pcm: out, startSample: a };
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/** What the browser reports about the round trip, all in seconds. */
export interface LatencyParts {
  /** AudioContext.baseLatency: graph to audio system. */
  baseLatency?: number;
  /** AudioContext.outputLatency: audio system to the speaker (Safari ≥ 18.4, Chrome ≥ 102). */
  outputLatency?: number;
  /** MediaTrackSettings.latency of the microphone (Chrome only, and not very telling). */
  inputLatency?: number;
  /** Delay of the pitch shifters, while they're in the path. */
  shifterLatency?: number;
}

const positive = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * Round trip from the player's output to the microphone's input as the browser reports it:
 * base and output latency are consecutive stages (both count), plus the input latency. Browsers
 * under-report — iOS before 18.4 has no outputLatency at all — so a measured correction is added.
 */
export function reportedRoundTrip(parts: LatencyParts): number {
  return positive(parts.baseLatency) + positive(parts.outputLatency) + positive(parts.inputLatency);
}

/**
 * Seconds to take off a take: from the mixer (where input is tagged with song positions) through
 * the pitch shifters, out, and back in through the microphone.
 */
export function estimateLatencySeconds(parts: LatencyParts & { calibration?: number }): number {
  const calibration = Number.isFinite(parts.calibration) ? parts.calibration! : 0;
  return Math.max(0, reportedRoundTrip(parts) + calibration) + positive(parts.shifterLatency);
}

/**
 * The input and the reference as two arrays on one timeline (by audio-clock frame), over the
 * stretch where both exist. Gaps (input isn't kept while the mixer waits for audio) are silence.
 */
export function alignOnClock(input: InputBatch[], reference: ReferenceBatch[]): { input: Float32Array; reference: Float32Array } | null {
  const tagged = input.filter((b): b is InputBatch & { frame: number } => typeof b.frame === 'number');
  if (tagged.length === 0 || reference.length === 0) return null;
  const first = Math.max(reference[0].frame, tagged[0].frame);
  const lastRef = reference[reference.length - 1];
  const lastIn = tagged[tagged.length - 1];
  const end = Math.min(lastRef.frame + lastRef.frames.length, lastIn.frame + lastIn.frames.length);
  if (end <= first) return null;
  const place = (batches: Array<{ frame: number; frames: Float32Array }>) => {
    const out = new Float32Array(end - first);
    for (const b of batches) {
      const from = Math.max(0, first - b.frame);
      const to = Math.min(b.frames.length, end - b.frame);
      if (to > from) out.set(b.frames.subarray(from, to), b.frame + from - first);
    }
    return out;
  };
  return { input: place(tagged), reference: place(reference) };
}

export interface RoundTripAnalysis {
  /** The best match, trusted or not (null: too little audio to compare). */
  best: DelayEstimate | null;
  /** Loudest input sample: tells "heard nothing" from "heard something unclear". */
  inputPeak: number;
}

/** Matches what was played against what the microphone heard (see delayEstimate.ts). */
export function analyzeRoundTrip(
  input: InputBatch[],
  reference: ReferenceBatch[],
  sampleRate: number,
  weighting: DelayWeighting = 'coherence',
): RoundTripAnalysis {
  const aligned = alignOnClock(input, reference);
  if (!aligned) return { best: null, inputPeak: 0 };
  let inputPeak = 0;
  for (let i = 0; i < aligned.input.length; i++) inputPeak = Math.max(inputPeak, Math.abs(aligned.input[i]));
  return { best: estimateDelay(aligned.reference, aligned.input, sampleRate, 0.8, weighting), inputPeak };
}

/** Whether a measurement of Measure's test sounds (analysed with `phat`) can be trusted. */
export function isClearCalibration(estimate: DelayEstimate | null): boolean {
  return estimate !== null && estimate.prominence >= DELAY_PROMINENCE_THRESHOLD;
}

/**
 * The real round trip from the speakers back into the microphone, found in a take (or in the
 * calibration sweeps) by matching what was played against what was heard. Null when the
 * microphone didn't pick up enough of the playback to be sure.
 */
export function measureRoundTrip(input: InputBatch[], reference: ReferenceBatch[], sampleRate: number): DelayEstimate | null {
  const { best } = analyzeRoundTrip(input, reference, sampleRate);
  return best && best.confidence >= DELAY_CONFIDENCE_THRESHOLD ? best : null;
}
