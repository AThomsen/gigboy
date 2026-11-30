/**
 * Measures how much later a signal shows up in a recording than it was played: the round trip
 * from the player's output through the speaker or headphones, the air, and the microphone.
 *
 * The microphone picks up some of what is played (a speaker, or headphones leaking), so the
 * recording holds a faint, delayed copy of the output, buried under the musician's own sound.
 * Cross-correlating the recording with the output finds that copy. The cross-spectrum is averaged
 * over many windows and each frequency is weighted by how consistently it matches (Hannan–Thomson,
 * the maximum-likelihood weighting), so the parts that match sample for sample — only the leaked
 * playback — add up to a sharp peak, while the musician's playing, however rhythmically in time
 * with the song, does not. Tested to find leakage ~34 dB under the performance.
 */

export interface DelayEstimate {
  /** Delay of `input` behind `reference`, in seconds. */
  seconds: number;
  /**
   * Peak over the next-highest peak more than 2 ms away. Robust against music, whose periodic
   * structure makes many similar peaks; but echoes after the true peak hold it down.
   */
  confidence: number;
  /**
   * Peak over the RMS of the correlation elsewhere (standard deviations). Clear for test sounds,
   * which have no periodic structure; noise alone stays under ~4.5. Fooled by tonal music.
   */
  prominence: number;
}

/**
 * For takes: the peak must stand out this much over the next-highest one. Without any leaked
 * playback the ratio stays around 1.0–1.2; faint leakage under a loud take gives ~1.8 and up.
 */
export const DELAY_CONFIDENCE_THRESHOLD = 1.6;

/**
 * For Measure's test sounds: the peak must stand this many standard deviations above the rest.
 * Noise alone reaches ~4.1; sweeps heard faintly through noise still give ~15.
 */
export const DELAY_PROMINENCE_THRESHOLD = 8;

/** No real round trip is shorter than this (s); a peak below it is the performance matching itself. */
const MIN_DELAY = 0.002;
/** Correlation runs at ~12 kHz: plenty for sub-millisecond precision, and 4× less work. */
const ANALYSIS_RATE = 12000;
/** Analysis window, in analysis samples (~1.4 s). */
const WINDOW = 16384;
/** Windows used at most (the ones with the most playback in them): ~1.4 minutes of audio. */
const MAX_WINDOWS = 60;

/** In-place iterative radix-2 FFT of a complex signal (length a power of two). */
export function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angle = ((inverse ? 2 : -2) * Math.PI) / size;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/** Averages blocks of `factor` samples (a crude low-pass and decimation in one). */
function decimate(signal: Float32Array, factor: number): Float64Array {
  const out = new Float64Array(Math.floor(signal.length / factor));
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let k = 0; k < factor; k++) sum += signal[i * factor + k];
    out[i] = sum / factor;
  }
  return out;
}

/**
 * Delay of `input` behind `reference` (same rate, same timeline: sample n of each was in the
 * audio graph at the same moment), searched between 0 and `maxSeconds`. Null when there's too
 * little audio to say anything.
 */
/**
 * Hannan–Thomson weighting: the phase of each frequency's averaged cross-spectrum, weighted by
 * γ²/(1 − γ²), where γ² is the coherence (how consistently that frequency matches across windows).
 */
function weightByCoherence(re: Float64Array, im: Float64Array, powR: Float64Array, powI: Float64Array): void {
  for (let f = 0; f < re.length; f++) {
    const cross = Math.hypot(re[f], im[f]) + 1e-20;
    const coherence = Math.min(0.999, (cross * cross) / (powR[f] * powI[f] + 1e-40));
    const w = coherence / (cross * (1 - coherence));
    re[f] *= w;
    im[f] *= w;
  }
}

/**
 * How the frequencies are weighted:
 * - `coherence` (takes): finds faint leaked playback under a loud performance, which a plain
 *   correlation would drown in. Needs many windows to judge coherence.
 * - `phat` (Measure's test sounds): every frequency counts equally (whitening). The sweeps put
 *   most of their energy low, so without it the correlation rings for milliseconds.
 */
export type DelayWeighting = 'coherence' | 'phat';

export function estimateDelay(
  reference: Float32Array,
  input: Float32Array,
  sampleRate: number,
  maxSeconds = 0.8,
  weighting: DelayWeighting = 'coherence',
): DelayEstimate | null {
  const factor = Math.max(1, Math.floor(sampleRate / ANALYSIS_RATE));
  const rate = sampleRate / factor;
  const ref = decimate(reference, factor);
  const inp = decimate(input, factor);
  const maxLag = Math.min(Math.ceil(maxSeconds * rate), WINDOW - 1);
  const length = Math.min(ref.length, inp.length);
  if (length < WINDOW + maxLag) return null;

  // Windows of the reference with the most energy: quiet passages have no playback to find.
  const starts: Array<{ start: number; energy: number }> = [];
  for (let start = 0; start + WINDOW + maxLag <= length; start += WINDOW) {
    let energy = 0;
    for (let i = start; i < start + WINDOW; i++) energy += ref[i] * ref[i];
    starts.push({ start, energy });
  }
  starts.sort((a, b) => b.energy - a.energy);
  const chosen = starts.slice(0, MAX_WINDOWS).filter((w) => w.energy > 0);
  if (chosen.length === 0) return null;

  // Accumulate the cross-spectrum conj(R)·I and both power spectra over the windows. The input
  // window is longer than the reference window by maxLag, so delays up to maxLag fit without
  // wrapping around.
  const size = WINDOW * 2;
  const sumRe = new Float64Array(size);
  const sumIm = new Float64Array(size);
  const powR = new Float64Array(size);
  const powI = new Float64Array(size);
  const rRe = new Float64Array(size);
  const rIm = new Float64Array(size);
  const iRe = new Float64Array(size);
  const iIm = new Float64Array(size);
  for (const { start } of chosen) {
    rRe.fill(0); rIm.fill(0); iRe.fill(0); iIm.fill(0);
    for (let k = 0; k < WINDOW; k++) {
      // Hann window on the reference, so its edges don't correlate as clicks.
      rRe[k] = ref[start + k] * (0.5 - 0.5 * Math.cos((2 * Math.PI * k) / WINDOW));
    }
    for (let k = 0; k < WINDOW + maxLag; k++) iRe[k] = inp[start + k];
    fft(rRe, rIm);
    fft(iRe, iIm);
    for (let f = 0; f < size; f++) {
      sumRe[f] += rRe[f] * iRe[f] + rIm[f] * iIm[f];
      sumIm[f] += rRe[f] * iIm[f] - rIm[f] * iRe[f];
      powR[f] += rRe[f] * rRe[f] + rIm[f] * rIm[f];
      powI[f] += iRe[f] * iRe[f] + iIm[f] * iIm[f];
    }
  }

  if (weighting === 'coherence') weightByCoherence(sumRe, sumIm, powR, powI);
  else {
    for (let f = 0; f < size; f++) {
      const w = 1 / (Math.hypot(sumRe[f], sumIm[f]) + 1e-20);
      sumRe[f] *= w;
      sumIm[f] *= w;
    }
  }
  fft(sumRe, sumIm, true);
  const corr = sumRe; // c[k] = Σ r[n]·i[n + k]

  const minLag = Math.ceil(MIN_DELAY * rate);
  let peak = minLag;
  for (let k = minLag + 1; k <= maxLag; k++) if (corr[k] > corr[peak]) peak = k;
  // Two ways the peak can stand out (see DelayEstimate): over the next-highest peak, and over
  // the correlation's background level.
  const guard = Math.ceil(0.002 * rate);
  let runnerUp = 0;
  let sumSq = 0;
  let count = 0;
  for (let k = minLag; k <= maxLag; k++) {
    if (Math.abs(k - peak) <= guard) continue;
    runnerUp = Math.max(runnerUp, Math.abs(corr[k]));
    sumSq += corr[k] * corr[k];
    count += 1;
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  const confidence = runnerUp > 0 ? corr[peak] / runnerUp : 0;
  const prominence = rms > 0 ? corr[peak] / rms : 0;

  // Parabolic interpolation between the samples around the peak for sub-sample precision.
  let offset = 0;
  if (peak > minLag && peak < maxLag) {
    const a = corr[peak - 1];
    const b = corr[peak];
    const c = corr[peak + 1];
    const denom = a - 2 * b + c;
    if (denom !== 0) offset = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom));
  }
  // Each decimated sample averages `factor` input samples centred half a block late in both
  // signals alike, so the lag needs no correction for that.
  return { seconds: (peak + offset) / rate, confidence, prominence };
}
