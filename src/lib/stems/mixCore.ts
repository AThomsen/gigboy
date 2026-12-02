import { processEffects, type StemEffectState } from './stemEffects';

/**
 * The stem mixer's arithmetic, kept free of Web Audio so it can be tested in node. The
 * AudioWorklet (stemMixer.worklet.ts) runs `renderBlock` for every render quantum: all stems are
 * read at the same integer sample position, so they can never drift apart. Missing audio for any
 * stem holds the playhead for all of them (an underrun), never for one stem alone.
 */

export interface LoopRegion {
  /** First sample of the loop. */
  start: number;
  /** Sample after the last one played before jumping back to `start`. */
  end: number;
}

export interface MixStem {
  channels: number;
  totalSamples: number;
  /**
   * Song sample where this stem's sample 0 plays (recorded parts start mid-song). Before it and
   * after its end the stem is silent and never holds up the others.
   */
  startSample?: number;
  /** Output bus (0 = main). Each bus gets its own pitch shift; see stemPlayer.ts. */
  bus?: number;
  /** Decoded chunks by index; chunk k holds the stem's samples [k·chunkSize, (k+1)·chunkSize). */
  chunks: Map<number, Float32Array[]>;
  gain: number;
  targetGain: number;
  /** A recorded part's effects (stemEffects.ts), run before `gain`. */
  fx?: StemEffectState | null;
  /** Gain before the effects (the part's normalisation), so their thresholds see a steady level. */
  preGain?: number;
  /**
   * Song samples [muteFrom, muteTo) where the stem is silent (a section being re-recorded, or the
   * whole part while its replacement is reviewed). Before its effects, so a reverb tail rings on.
   */
  muteFrom?: number;
  muteTo?: number;
  /** Smoothed gain of the mute window (1 = heard), so it fades in a few ms instead of clicking. */
  muteGain?: number;
}

/** Output buses the mixer renders: the main bus plus three for parts recorded at other transposes. */
export const MAX_BUSES = 4;

export interface MixState {
  chunkSize: number;
  /** Length of the song: the longest stem. */
  totalSamples: number;
  /** Playhead in stem samples. */
  position: number;
  /**
   * Fraction of a stem sample, as a whole number of 1/(outputRate·100) steps, when the output
   * runs at a different rate than the stems or at another speed. Integer arithmetic keeps the
   * playhead exact over hours.
   */
  frac: number;
  stemRate: number;
  outputRate: number;
  /**
   * Playback speed in whole percent (100 = as recorded). This is varispeed: it changes the pitch
   * too, which the player corrects after the mixer (see stemPlayer.ts).
   */
  speed: number;
  playing: boolean;
  loop: LoopRegion | null;
  master: number;
  targetMaster: number;
  /** Per-output-frame smoothing factor for gain changes (~5 ms). */
  smoothing: number;
  /** Stems by id. Add and remove them with setStem/removeStem so `stemList` stays in step. */
  stems: Map<string, MixStem>;
  /** The same stems as a plain array: the render loop iterates it without allocating. */
  stemList: MixStem[];
  /** Per-bus sums of the current frame, reused so the render loop doesn't allocate. */
  busSum: Float64Array;
  /** Effect output of the current frame (left, right), reused likewise. */
  fxOut: Float64Array;
}

export type BlockResult = 'idle' | 'played' | 'underrun' | 'ended';

export function createMixState(options: { chunkSize: number; stemRate: number; outputRate: number }): MixState {
  return {
    chunkSize: options.chunkSize,
    totalSamples: 0,
    position: 0,
    frac: 0,
    stemRate: options.stemRate,
    outputRate: options.outputRate,
    speed: 100,
    playing: false,
    loop: null,
    master: 1,
    targetMaster: 1,
    smoothing: 1 - Math.exp(-1 / (0.005 * options.outputRate)),
    stems: new Map(),
    stemList: [],
    busSum: new Float64Array(MAX_BUSES * 2),
    fxOut: new Float64Array(2),
  };
}

export function setStem(state: MixState, id: string, stem: MixStem): void {
  state.stems.set(id, stem);
  state.stemList = [...state.stems.values()];
}

export function removeStem(state: MixState, id: string): void {
  state.stems.delete(id);
  state.stemList = [...state.stems.values()];
}

/** The sample played after `position`, honouring the loop. */
export function nextPosition(position: number, loop: LoopRegion | null): number {
  const next = position + 1;
  return loop && position < loop.end && next >= loop.end ? loop.start : next;
}

/** Whether every stem has the chunks covering song samples [from, to). */
function rangePresentForAll(state: MixState, from: number, to: number): boolean {
  const list = state.stemList;
  const size = state.chunkSize;
  for (let s = 0; s < list.length; s++) {
    const stem = list[s];
    const offset = stem.startSample ?? 0;
    const lo = Math.max(from - offset, 0);
    const hi = Math.min(to - offset, stem.totalSamples);
    if (hi <= lo) continue;
    for (let k = Math.floor(lo / size), last = Math.floor((hi - 1) / size); k <= last; k++) {
      if (!stem.chunks.has(k)) return false;
    }
  }
  return true;
}

/**
 * True when every stem has the chunks needed to play `frames` output frames from the playhead.
 * Runs on the audio thread every render quantum, so it allocates nothing.
 */
export function hasAudioFor(state: MixState, frames: number): boolean {
  let remaining = Math.ceil((state.frac + frames * state.stemRate * state.speed) / (state.outputRate * 100)) + 2;
  const loop = state.loop;
  let p = state.position;
  while (remaining > 0) {
    let end = p + remaining;
    const wraps = loop !== null && p < loop.end && end >= loop.end && loop.end > loop.start;
    if (wraps) end = loop.end;
    if (!rangePresentForAll(state, p, Math.min(end, state.totalSamples))) return false;
    remaining -= end - p;
    if (!wraps) break;
    p = loop.start;
  }
  return true;
}

function sampleAt(stem: MixStem, chunkSize: number, position: number, channel: number): number {
  const local = position - (stem.startSample ?? 0);
  if (local < 0 || local >= stem.totalSamples) return 0;
  const chunk = stem.chunks.get(Math.floor(local / chunkSize));
  if (!chunk) return 0;
  const data = chunk[Math.min(channel, chunk.length - 1)];
  return data[local % chunkSize] ?? 0;
}

/**
 * Mixes one render quantum and advances the playhead. Bus 0 goes to `left`/`right`; bus b ≥ 1 to
 * `buses[b - 1]` (a [left, right] pair), or to bus 0 when that output isn't there.
 */
export function renderBlock(state: MixState, left: Float32Array, right: Float32Array, buses: Float32Array[][] = []): BlockResult {
  left.fill(0);
  right.fill(0);
  for (let b = 0; b < buses.length; b++) for (const channel of buses[b]) channel.fill(0);
  if (!state.playing) return 'idle';
  if (!state.loop && state.position >= state.totalSamples) {
    state.playing = false;
    return 'ended';
  }
  if (!hasAudioFor(state, left.length)) return 'underrun';

  const { chunkSize, smoothing } = state;
  const step = state.stemRate * state.speed;
  const unit = state.outputRate * 100;
  const stems = state.stemList;
  const interpolate = step !== unit;
  for (let i = 0; i < left.length; i++) {
    const p = state.position;
    const p1 = interpolate ? nextPosition(p, state.loop) : p;
    const t = state.frac / unit;
    const sum = state.busSum;
    sum.fill(0);
    for (let s = 0; s < stems.length; s++) {
      const stem = stems[s];
      stem.gain += (stem.targetGain - stem.gain) * smoothing;
      // A muted part's effects keep running, so it comes back with its echo and compressor in step.
      if (stem.gain === 0 && stem.targetGain === 0 && !stem.fx) continue;
      let sl = sampleAt(stem, chunkSize, p, 0);
      let sr = stem.channels > 1 ? sampleAt(stem, chunkSize, p, 1) : sl;
      if (interpolate && t > 0) {
        const nl = sampleAt(stem, chunkSize, p1, 0);
        const nr = stem.channels > 1 ? sampleAt(stem, chunkSize, p1, 1) : nl;
        sl += (nl - sl) * t;
        sr += (nr - sr) * t;
      }
      if (stem.muteTo !== undefined) {
        const heard = p >= (stem.muteFrom ?? 0) && p < stem.muteTo ? 0 : 1;
        const g = (stem.muteGain ?? 1) + (heard - (stem.muteGain ?? 1)) * smoothing;
        stem.muteGain = Math.abs(g - heard) < 1e-6 ? heard : g;
        sl *= stem.muteGain;
        sr *= stem.muteGain;
      }
      if (stem.fx) {
        // Runs every frame, also past the part's end, so the reverb tail rings out.
        processEffects(stem.fx, (sl + sr) * 0.5 * (stem.preGain ?? 1), state.fxOut, state.speed);
        sl = state.fxOut[0];
        sr = state.fxOut[1];
      }
      const bus = stem.bus !== undefined && stem.bus > 0 && stem.bus <= buses.length ? stem.bus : 0;
      sum[bus * 2] += sl * stem.gain;
      sum[bus * 2 + 1] += sr * stem.gain;
    }
    state.master += (state.targetMaster - state.master) * smoothing;
    left[i] = sum[0] * state.master;
    right[i] = sum[1] * state.master;
    for (let b = 0; b < buses.length; b++) {
      const out = buses[b];
      out[0][i] = sum[(b + 1) * 2] * state.master;
      if (out[1]) out[1][i] = sum[(b + 1) * 2 + 1] * state.master;
    }

    state.frac += step;
    while (state.frac >= unit) {
      state.frac -= unit;
      state.position = nextPosition(state.position, state.loop);
    }
    if (!state.loop && state.position >= state.totalSamples) {
      state.playing = false;
      return 'ended';
    }
  }
  return 'played';
}

/**
 * Chunk indices needed to play `lookahead` samples from `position`, in the order they'll be
 * played (with a loop, the chunks at the loop start follow the ones before its end). For a stem
 * that starts at song sample `offset` and is `length` samples long, the indices are the stem's
 * own chunks, and only those inside the stem.
 */
export function chunksAhead(
  position: number,
  lookahead: number,
  chunkSize: number,
  totalSamples: number,
  loop: LoopRegion | null,
  offset = 0,
  length = Infinity,
): number[] {
  const order: number[] = [];
  const add = (songFrom: number, songTo: number) => {
    const from = Math.max(songFrom - offset, 0);
    const to = Math.min(songTo - offset, length);
    for (let k = Math.floor(from / chunkSize); k * chunkSize < to; k++) if (!order.includes(k)) order.push(k);
  };
  let remaining = lookahead;
  let from = Math.min(position, totalSamples);
  if (loop && from < loop.end) {
    while (remaining > 0) {
      const to = Math.min(loop.end, from + remaining);
      add(from, to);
      remaining -= to - from;
      from = loop.start;
      if (loop.end - loop.start <= 0) break;
    }
  } else {
    add(from, Math.min(totalSamples, from + remaining));
  }
  return order;
}
