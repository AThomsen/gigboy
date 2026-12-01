/**
 * Effects for recorded parts, run by the stem mixer on each part before it is mixed (so before
 * the pitch shifter of its bus), in this order: a pop filter, a noise gate, a tone control, an S
 * filter (de-esser), a compressor, a doubler, an echo and a reverb.
 * Each runs per output frame; the parts are mono, the reverb makes them stereo. Everything is
 * plain arithmetic on preallocated state, as it runs on the audio thread. Levels assume the
 * part's normalisation gain has been applied first (around −20 dBFS RMS, peaks under −1 dBFS).
 */

/** What the owner of a part chose; amounts are 0 (off) to 1. */
export interface StemEffectSettings {
  /** Low cut at 100 Hz against plosive thumps ("p", "b") and handling noise. */
  popFilter?: boolean;
  /** Noise gate: how firmly the part is turned down between phrases (the band and room the mic heard). */
  gate?: number;
  /** Tone, −1 (darker) to 1 (brighter); 0 leaves it as recorded. */
  tone?: number;
  /** S filter (de-esser): how strongly sharp "s"/"t" sounds are tamed. */
  deEsser?: number;
  /** How much the part's dynamics are evened out (with automatic make-up gain). */
  compressor?: number;
  /** Doubler: a second, slightly late and detuned voice on each side, so one voice sounds like two. */
  doubler?: number;
  /** Echo on the beat (when the song has a tempo): how loud, and how long it repeats. */
  echo?: number;
  /** How much room the part gets. */
  reverb?: number;
}

const AMOUNTS = ['gate', 'deEsser', 'compressor', 'doubler', 'echo', 'reverb'] as const;

export function hasEffects(settings: StemEffectSettings | null | undefined): boolean {
  return Boolean(settings && (settings.popFilter || (settings.tone ?? 0) !== 0 || AMOUNTS.some((key) => (settings[key] ?? 0) > 0)));
}

/** Clamps settings from the wire to their ranges; unknown keys are dropped. */
export function sanitizeEffects(raw: unknown): StemEffectSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const amount = (v: unknown, min = 0) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(1, Math.max(min, v)) * 100) / 100 : 0);
  const settings: StemEffectSettings = { popFilter: value.popFilter === true, tone: amount(value.tone, -1) };
  for (const key of AMOUNTS) settings[key] = amount(value[key]);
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

/** High shelf (shelf slope 1), RBJ cookbook. */
function highShelf(frequency: number, gainDb: number, rate: number): Biquad {
  const a = Math.pow(10, gainDb / 40);
  const w = (2 * Math.PI * frequency) / rate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / 2 * Math.SQRT2;
  const sq = 2 * Math.sqrt(a) * alpha;
  const a0 = (a + 1) - (a - 1) * cos + sq;
  return {
    b0: (a * ((a + 1) + (a - 1) * cos + sq)) / a0,
    b1: (-2 * a * ((a - 1) + (a + 1) * cos)) / a0,
    b2: (a * ((a + 1) + (a - 1) * cos - sq)) / a0,
    a1: (2 * ((a - 1) - (a + 1) * cos)) / a0,
    a2: ((a + 1) - (a - 1) * cos - sq) / a0,
    z1: 0, z2: 0,
  };
}

/** Peaking EQ, RBJ cookbook. */
function peaking(frequency: number, q: number, gainDb: number, rate: number): Biquad {
  const a = Math.pow(10, gainDb / 40);
  const w = (2 * Math.PI * frequency) / rate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha / a;
  return {
    b0: (1 + alpha * a) / a0, b1: (-2 * cos) / a0, b2: (1 - alpha * a) / a0,
    a1: (-2 * cos) / a0, a2: (1 - alpha / a) / a0,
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
/** A delay line read at a fractional delay (linear interpolation). */
interface DelayLine { buffer: Float32Array; index: number }

function delayWrite(d: DelayLine, x: number): void {
  d.buffer[d.index] = x;
  if (++d.index >= d.buffer.length) d.index = 0;
}

/** The sample written `delay` samples before the last write (1 ≤ delay < length). */
function delayRead(d: DelayLine, delay: number): number {
  const length = d.buffer.length;
  let pos = d.index - 1 - delay;
  while (pos < 0) pos += length;
  const i = Math.floor(pos);
  const t = pos - i;
  const a = d.buffer[i];
  const b = d.buffer[i + 1 >= length ? 0 : i + 1];
  return a + (b - a) * t;
}
interface Allpass { buffer: Float32Array; index: number }

export interface StemEffectState {
  settings: StemEffectSettings;
  pop: Biquad | null;
  // Noise gate: opens above its threshold, holds, then closes down to its floor.
  gateEnv: number;
  gateGain: number;
  gateHold: number;
  gateOpen: number;
  gateClose: number;
  gateFloor: number;
  gateHoldFrames: number;
  gateAttack: number;
  gateRelease: number;
  gateDetect: number;
  // Tone: a high shelf, and (brighter) a cut in the boxy low mids.
  toneShelf: Biquad | null;
  toneMid: Biquad | null;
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
  // Doubler: two modulated short delays, one each side.
  doublerLine: DelayLine | null;
  doublerMix: number;
  doublerDepth: number;
  doublerPhase: number;
  doublerStep: number;
  doublerBaseL: number;
  doublerBaseR: number;
  // Echo: a delay with damped feedback; its time is set in song time and follows the speed.
  echoLine: DelayLine | null;
  echoSongFrames: number;
  echoMix: number;
  echoFeedback: number;
  echoDamp: number;
  echoStore: number;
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

/** Seconds of song time the echo waits: a beat, or half of one in slow songs; without a tempo, a fixed time. */
export function echoSeconds(bpm: number | null | undefined): number {
  if (!bpm || !Number.isFinite(bpm) || bpm <= 0) return 0.375;
  let beat = 60 / bpm;
  while (beat > 0.75) beat /= 2;
  while (beat < 0.2) beat *= 2;
  return beat;
}

/** Slowest playback (percent) the echo's line is long enough for. */
const ECHO_MIN_SPEED = 50;

/**
 * Builds the effect state for a part at the mixer's output rate. `bpm` is the song's tempo (for
 * the echo), when it has one.
 */
export function createEffectState(settings: StemEffectSettings, rate: number, bpm?: number | null): StemEffectState {
  const scale = rate / 44100;
  const deEsser = settings.deEsser ?? 0;
  const compressor = settings.compressor ?? 0;
  const compThresholdDb = curve(compressor, -16, -30, -36);
  const compRatio = curve(compressor, 1.5, 6, 20);
  const comb = (length: number): Comb => ({ buffer: new Float32Array(Math.max(1, Math.round(length * scale))), index: 0, store: 0 });
  const allpass = (length: number): Allpass => ({ buffer: new Float32Array(Math.max(1, Math.round(length * scale))), index: 0 });
  const reverb = settings.reverb ?? 0;
  const gate = settings.gate ?? 0;
  const gateThresholdDb = curve(gate, -62, -48, -38);
  const tone = settings.tone ?? 0;
  const doubler = settings.doubler ?? 0;
  const echo = settings.echo ?? 0;
  const echoFrames = echoSeconds(bpm) * rate;
  return {
    settings,
    pop: settings.popFilter ? highPass(100, rate) : null,
    gateEnv: 0,
    gateGain: 1,
    gateHold: 0,
    gateOpen: dbToGain(gateThresholdDb),
    // A little lower to close than to open, so it doesn't chatter at the edge.
    gateClose: dbToGain(gateThresholdDb - 6),
    gateFloor: dbToGain(curve(gate, -12, -36, -70)),
    gateHoldFrames: Math.round(0.12 * rate),
    gateAttack: coefficient(0.002, rate),
    gateRelease: coefficient(0.15, rate),
    gateDetect: coefficient(0.03, rate),
    toneShelf: tone > 0
      ? highShelf(Math.min(4000, rate * 0.4), curve(tone, 0, 5, 9), rate)
      : tone < 0 ? highShelf(Math.min(3000, rate * 0.4), -curve(-tone, 0, 6, 12), rate) : null,
    toneMid: tone > 0 ? peaking(350, 1, -curve(tone, 0, 3, 6), rate) : null,
    doublerLine: doubler > 0 ? { buffer: new Float32Array(Math.ceil(0.05 * rate)), index: 0 } : null,
    doublerMix: curve(doubler, 0.3, 0.55, 0.8),
    doublerDepth: curve(doubler, 0.001, 0.002, 0.003) * rate,
    doublerPhase: 0,
    doublerStep: (2 * Math.PI * 0.35) / rate,
    doublerBaseL: 0.017 * rate,
    doublerBaseR: 0.026 * rate,
    echoLine: echo > 0 ? { buffer: new Float32Array(Math.ceil((echoFrames * 100) / ECHO_MIN_SPEED) + 2), index: 0 } : null,
    echoSongFrames: echoFrames,
    echoMix: curve(echo, 0.15, 0.32, 0.5),
    echoFeedback: curve(echo, 0.1, 0.3, 0.5),
    echoDamp: 0.35,
    echoStore: 0,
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

/**
 * Output of one frame: written to `out[0]` (left) and `out[1]` (right). `speed` is the playback
 * speed in percent: the echo stays on the beat when the song plays slower or faster.
 */
export function processEffects(state: StemEffectState, input: number, out: Float64Array, speed = 100): void {
  let x = input;
  const s = state.settings;
  if (state.pop) x = biquad(state.pop, x);

  if ((s.gate ?? 0) > 0) {
    const level = Math.abs(x);
    state.gateEnv = level > state.gateEnv ? level : level + (state.gateEnv - level) * state.gateDetect;
    if (state.gateEnv > state.gateOpen) state.gateHold = state.gateHoldFrames;
    else if (state.gateEnv < state.gateClose && state.gateHold > 0) state.gateHold -= 1;
    const target = state.gateHold > 0 ? 1 : state.gateFloor;
    state.gateGain = target + (state.gateGain - target) * (target > state.gateGain ? state.gateAttack : state.gateRelease);
    x *= state.gateGain;
  }

  if (state.toneShelf) x = biquad(state.toneShelf, x);
  if (state.toneMid) x = biquad(state.toneMid, x);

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

  const doubler = state.doublerLine;
  if (doubler) {
    delayWrite(doubler, x);
    state.doublerPhase += state.doublerStep;
    if (state.doublerPhase > 2 * Math.PI) state.doublerPhase -= 2 * Math.PI;
    const sin = Math.sin(state.doublerPhase);
    // The two sides drift in opposite directions: slightly sharp on one, flat on the other.
    left += delayRead(doubler, state.doublerBaseL + sin * state.doublerDepth) * state.doublerMix;
    right += delayRead(doubler, state.doublerBaseR - sin * state.doublerDepth) * state.doublerMix;
  }

  const echo = state.echoLine;
  if (echo) {
    const delay = Math.min(echo.buffer.length - 2, (state.echoSongFrames * 100) / Math.max(ECHO_MIN_SPEED, speed));
    const repeat = delayRead(echo, delay);
    // Each repeat a little darker than the one before, like tape.
    state.echoStore = repeat * (1 - state.echoDamp) + state.echoStore * state.echoDamp;
    delayWrite(echo, x + state.echoStore * state.echoFeedback);
    left += repeat * state.echoMix;
    right += repeat * state.echoMix;
    x += repeat * state.echoMix; // the reverb hears the echo too
  }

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
    left = left * state.dry + wl * state.wet;
    right = right * state.dry + wr * state.wet;
  }
  out[0] = left;
  out[1] = right;
}
