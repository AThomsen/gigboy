/**
 * Band-limited resampling (windowed sinc) for recorded parts: Opus always decodes at 48 kHz, while
 * the stems — and so the mixer — usually run at 44.1 kHz. Output sample n sits at source position
 * n · (sourceRate / targetRate). The function is stateless: any output range is computed from the
 * source samples around it, so ranges resampled separately join up exactly with no seam.
 */

/** Source taps on each side of the output position. */
export const RESAMPLE_HALF_WIDTH = 16;
/** Sub-sample phases in the kernel table; the kernel is interpolated between them. */
const PHASES = 512;

interface Kernel {
  /** (PHASES + 1) rows of 2·HALF_WIDTH taps, row k for fractional offset k / PHASES. */
  table: Float32Array;
}

const kernels = new Map<string, Kernel>();

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 30; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
  }
  return sum;
}

function kernelFor(sourceRate: number, targetRate: number): Kernel {
  const key = `${sourceRate}:${targetRate}`;
  const cached = kernels.get(key);
  if (cached) return cached;
  // Low-pass just under the lower Nyquist frequency of the two rates.
  const cutoff = Math.min(1, targetRate / sourceRate) * 0.95;
  const width = 2 * RESAMPLE_HALF_WIDTH;
  const beta = 8.6; // Kaiser window: ~-90 dB side lobes
  const i0Beta = besselI0(beta);
  const table = new Float32Array((PHASES + 1) * width);
  for (let k = 0; k <= PHASES; k++) {
    const frac = k / PHASES;
    let sum = 0;
    for (let t = 0; t < width; t++) {
      // Tap t is at source offset (t - HALF_WIDTH + 1) from floor(x); distance from x:
      const d = t - RESAMPLE_HALF_WIDTH + 1 - frac;
      const ratio = d / RESAMPLE_HALF_WIDTH;
      const window = Math.abs(ratio) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - ratio * ratio)) / i0Beta;
      const x = Math.PI * cutoff * d;
      const sinc = d === 0 ? 1 : Math.sin(x) / x;
      const v = cutoff * sinc * window;
      table[k * width + t] = v;
      sum += v;
    }
    // Normalise so DC passes at exactly unity gain for every phase.
    for (let t = 0; t < width; t++) table[k * width + t] /= sum;
  }
  const kernel = { table };
  kernels.set(key, kernel);
  return kernel;
}

/** Source samples [first, end) needed to resample output samples [from, from + count). */
export function sourceSpan(from: number, count: number, sourceRate: number, targetRate: number): { first: number; end: number } {
  const ratio = sourceRate / targetRate;
  const first = Math.floor(from * ratio) - RESAMPLE_HALF_WIDTH + 1;
  const end = Math.floor((from + Math.max(0, count) - 1) * ratio) + RESAMPLE_HALF_WIDTH + 1;
  return { first, end };
}

/**
 * Resamples output samples [from, from + count) from `source`, whose first element is source
 * sample `sourceFirst`. Source samples outside `source` count as silence.
 */
export function resampleRange(
  source: Float32Array,
  sourceFirst: number,
  from: number,
  count: number,
  sourceRate: number,
  targetRate: number,
): Float32Array {
  const out = new Float32Array(Math.max(0, count));
  if (sourceRate === targetRate) {
    for (let i = 0; i < out.length; i++) out[i] = source[from + i - sourceFirst] ?? 0;
    return out;
  }
  const { table } = kernelFor(sourceRate, targetRate);
  const width = 2 * RESAMPLE_HALF_WIDTH;
  // Exact rational position: n · sourceRate / targetRate, split into integer and fraction.
  for (let i = 0; i < out.length; i++) {
    const num = (from + i) * sourceRate;
    const base = Math.floor(num / targetRate);
    const frac = (num - base * targetRate) / targetRate;
    const phase = frac * PHASES;
    const k = Math.floor(phase);
    const mix = phase - k;
    const row0 = k * width;
    const row1 = row0 + width;
    const firstTap = base - RESAMPLE_HALF_WIDTH + 1 - sourceFirst;
    let acc = 0;
    for (let t = 0; t < width; t++) {
      const idx = firstTap + t;
      if (idx < 0 || idx >= source.length) continue;
      const w = table[row0 + t] + (table[row1 + t] - table[row0 + t]) * mix;
      acc += source[idx] * w;
    }
    out[i] = acc;
  }
  return out;
}

/** Output length for `sourceSamples` samples at `sourceRate`. */
export function resampledLength(sourceSamples: number, sourceRate: number, targetRate: number): number {
  return Math.floor((sourceSamples * targetRate) / sourceRate);
}
