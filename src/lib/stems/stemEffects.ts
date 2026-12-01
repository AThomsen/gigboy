/**
 * Effects for recorded parts, run by the stem mixer on each part before it is mixed (so before
 * the pitch shifter of its bus): a pop filter, an S filter (de-esser), a compressor and a reverb.
 * Each runs per output frame; the parts are mono, the reverb makes them stereo. Everything is
 * plain arithmetic on preallocated state, as it runs on the audio thread. Levels assume the
 * part's normalisation gain has been applied first (around −20 dBFS RMS, peaks under −1 dBFS).
 */

/** What the owner of a part chose; amounts are 0 (off) to 1. */
export interface StemEffectSettings {
  /** Low cut at 100 Hz against plosive thumps ("p", "b") and handling noise. */
  popFilter?: boolean;
  /** S filter (de-esser): how strongly sharp "s"/"t" sounds are tamed. */
  deEsser?: number;
  /** How much the part's dynamics are evened out (with automatic make-up gain). */
  compressor?: number;
  /** How much room the part gets. */
  reverb?: number;
}

export function hasEffects(settings: StemEffectSettings | null | undefined): boolean {
  return Boolean(settings && (settings.popFilter || (settings.deEsser ?? 0) > 0 || (settings.compressor ?? 0) > 0 || (settings.reverb ?? 0) > 0));
}

/** Clamps settings from the wire to their ranges; unknown keys are dropped. */
export function sanitizeEffects(raw: unknown): StemEffectSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const amount = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(1, Math.max(0, v)) * 100) / 100 : 0);
  const settings: StemEffectSettings = {
    popFilter: value.popFilter === true,
    deEsser: amount(value.deEsser),
    compressor: amount(value.compressor),
    reverb: amount(value.reverb),
  };
  return hasEffects(settings) ? settings : null;
}

/** Biquad (transposed direct form II) with its coefficients. */
interface Biquad {
  b0: number; b1: number; b2: number; a1: number; a2: number;
  z1: number; z2: number;
}

/** Butterworth high-pass (Q = 1/√2), RBJ cookbook. */
function highPass(frequency: number, rate: number): Biquad {
  const w = (2 * Math.PI * frequency) / rate;
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cos) / 2 / a0, b1: -(1 + cos) / a0, b2: (1 + cos) / 2 / a0,
    a1: (-2 * cos) / a0, a2: (1 - alpha) / a0,
    z1: 0, z2: 0,
  };
}

function biquad(f: Biquad, x: number): number {
  const y = f.b0 * x + f.z1;
  f.z1 = f.b1 * x - f.a1 * y + f.z2;
  f.z2 = f.b2 * x - f.a2 * y;
  return y;
}

/** Envelope smoothing coefficient for a time constant in seconds. */
const coefficient = (seconds: number, rate: number) => Math.exp(-1 / (seconds * rate));

const dbToGain = (db: number) => Math.pow(10, db / 20);

/** Freeverb's tunings (in samples at 44.1 kHz), scaled to the output rate. */
const COMBS = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASSES = [556, 441, 341, 225];
const STEREO_SPREAD = 23;

interface Comb { buffer: Float32Array; index: number; store: number }
interface Allpass { buffer: Float32Array; index: number }

export interface StemEffectState {
  settings: StemEffectSettings;
  pop: Biquad | null;
  // S filter: the part dips while the band above ~5.5 kHz (sibilance) is too loud.
  esBand: Biquad;
  esEnv: number;
  esThreshold: number;
  esSlope: number;
  // Compressor (peak, feed-forward).
  compEnv: number;
  compThresholdDb: number;
  compSlope: number;
  compMakeup: number;
  /** Limiter after the compressor: catches the onsets its attack is too slow for. */
  limitEnv: number;
  // Reverb (Freeverb, mono in, stereo out).
  wet: number;
  dry: number;
  reverbFeedback: number;
  combsL: Comb[];
  combsR: Comb[];
  allpassL: Allpass[];
  allpassR: Allpass[];
  attack: number;
  release: number;
  esRelease: number;
}

/** Level (dBFS, peak envelope) the compressor's make-up gain restores in full. */
const COMP_MAKEUP_REFERENCE_DB = -6;
/** Peak ceiling (linear, about −1 dBFS) of the limiter after the compressor. */
const LIMIT_CEILING = 0.89;

/**
 * An amount's setting along a curve through three points: just on, 50 % (a sensible strength)
 * and 100 % (as strong as it goes).
 */
function curve(amount: number, on: number, half: number, full: number): number {
  return amount <= 0.5 ? on + (half - on) * amount * 2 : half + (full - half) * (amount - 0.5) * 2;
}
const REVERB_DAMP = 0.3;

/** Builds the effect state for a part at the mixer's output rate. */
export function createEffectState(settings: StemEffectSettings, rate: number): StemEffectState {
  const scale = rate / 44100;
  const deEsser = settings.deEsser ?? 0;
  const compressor = settings.compressor ?? 0;
  const compThresholdDb = curve(compressor, -16, -30, -36);
  const compRatio = curve(compressor, 1.5, 6, 20);
  const comb = (length: number): Comb => ({ buffer: new Float32Array(Math.max(1, Math.round(length * scale))), index: 0, store: 0 });
  const allpass = (length: number): Allpass => ({ buffer: new Float32Array(Math.max(1, Math.round(length * scale))), index: 0 });
  const reverb = settings.reverb ?? 0;
  return {
    settings,
    pop: settings.popFilter ? highPass(100, rate) : null,
    esBand: highPass(Math.min(5500, rate * 0.4), rate),
    esEnv: 0,
    esThreshold: dbToGain(curve(deEsser, -30, -42, -50)),
    esSlope: 1 - 1 / curve(deEsser, 2, 10, 30),
    compEnv: 0,
    limitEnv: 0,
    compThresholdDb,
    compSlope: 1 - 1 / compRatio,
    // Make-up gain: a part peaking at COMP_MAKEUP_REFERENCE_DB comes out as loud as it went in, so
    // its louder peaks come down a little and everything below them comes up (the part sounds
    // louder and denser, the way a compressed vocal should).
    compMakeup: dbToGain((COMP_MAKEUP_REFERENCE_DB - compThresholdDb) * (1 - 1 / compRatio)),
    wet: curve(reverb, 0, 0.6, 1),
    // Past 50 % the dry part steps back a little, so dry and wet together stay under full scale.
    dry: curve(reverb, 1, 1, 0.8),
    // Room size: the room grows only past 50 %.
    reverbFeedback: curve(reverb, 0.84, 0.84, 0.92),
    combsL: reverb > 0 ? COMBS.map(comb) : [],
    combsR: reverb > 0 ? COMBS.map((l) => comb(l + STEREO_SPREAD)) : [],
    allpassL: reverb > 0 ? ALLPASSES.map(allpass) : [],
    allpassR: reverb > 0 ? ALLPASSES.map((l) => allpass(l + STEREO_SPREAD)) : [],
    attack: coefficient(0.003, rate),
    release: coefficient(0.12, rate),
    esRelease: coefficient(0.04, rate),
  };
}

function runComb(c: Comb, x: number, feedback: number): number {
  const out = c.buffer[c.index];
  c.store = out * (1 - REVERB_DAMP) + c.store * REVERB_DAMP;
  c.buffer[c.index] = x + c.store * feedback;
  if (++c.index >= c.buffer.length) c.index = 0;
  return out;
}

function runAllpass(a: Allpass, x: number): number {
  const buffered = a.buffer[a.index];
  a.buffer[a.index] = x + buffered * 0.5;
  if (++a.index >= a.buffer.length) a.index = 0;
  return buffered - x;
}

/** Output of one frame: written to `out[0]` (left) and `out[1]` (right). */
export function processEffects(state: StemEffectState, input: number, out: Float64Array): void {
  let x = input;
  const s = state.settings;
  if (state.pop) x = biquad(state.pop, x);

  if ((s.deEsser ?? 0) > 0) {
    const high = biquad(state.esBand, x);
    const level = Math.abs(high);
    state.esEnv = level > state.esEnv ? level + (state.esEnv - level) * state.attack : level + (state.esEnv - level) * state.esRelease;
    const over = state.esEnv / state.esThreshold;
    // Wideband de-essing: the band only listens for sibilance, and the whole part dips briefly
    // while it's too sharp. (Turning down just the band adds it back out of phase near the
    // split, which can make an "s" louder rather than softer.)
    x *= over > 1 ? Math.pow(over, -state.esSlope) : 1;
  }

  if ((s.compressor ?? 0) > 0) {
    const level = Math.abs(x);
    state.compEnv = level > state.compEnv ? level + (state.compEnv - level) * state.attack : level + (state.compEnv - level) * state.release;
    const levelDb = 20 * Math.log10(state.compEnv + 1e-9);
    const overDb = levelDb - state.compThresholdDb;
    const reductionDb = overDb > 0 ? overDb * state.compSlope : 0;
    x = x * dbToGain(-reductionDb) * state.compMakeup;
    // Instant attack, so nothing gets past it; releases like the compressor.
    const peak = Math.abs(x);
    state.limitEnv = peak > state.limitEnv ? peak : peak + (state.limitEnv - peak) * state.release;
    if (state.limitEnv > LIMIT_CEILING) x *= LIMIT_CEILING / state.limitEnv;
  }

  let left = x;
  let right = x;
  if (state.wet > 0) {
    const feed = x * 0.03; // Freeverb's fixed input gain, keeps the combs from overflowing
    let wl = 0;
    let wr = 0;
    for (let i = 0; i < state.combsL.length; i++) {
      wl += runComb(state.combsL[i], feed, state.reverbFeedback);
      wr += runComb(state.combsR[i], feed, state.reverbFeedback);
    }
    for (let i = 0; i < state.allpassL.length; i++) {
      wl = runAllpass(state.allpassL[i], wl);
      wr = runAllpass(state.allpassR[i], wr);
    }
    left = x * state.dry + wl * state.wet;
    right = x * state.dry + wr * state.wet;
  }
  out[0] = left;
  out[1] = right;
}
