// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { DELAY_CONFIDENCE_THRESHOLD, estimateDelay, fft } from './delayEstimate';

/** Deterministic pseudo-random noise in [-1, 1]. */
function noise(length: number, seed: number): Float32Array {
  let s = seed >>> 0;
  return Float32Array.from({ length }, () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x80000000 - 1;
  });
}

/** Something song-like: a few chords' worth of tones plus a drum-ish noise burst on every beat. */
function music(length: number, rate: number, seed: number): Float32Array {
  const n = noise(length, seed);
  const out = new Float32Array(length);
  const beat = Math.round(rate * 0.5);
  for (let i = 0; i < length; i++) {
    const t = i / rate;
    const chord = Math.floor(t / 2) % 3;
    const f = [220, 262, 196][chord];
    const hit = i % beat < rate * 0.05 ? (1 - (i % beat) / (rate * 0.05)) * n[i] : 0;
    out[i] = 0.2 * Math.sin(2 * Math.PI * f * t) + 0.15 * Math.sin(2 * Math.PI * f * 1.5 * t) + 0.5 * hit;
  }
  return out;
}

/** `signal` delayed by `delay` samples, gained and smeared a little (a speaker isn't flat). */
function leak(signal: Float32Array, delay: number, gain: number): Float32Array {
  const out = new Float32Array(signal.length);
  for (let i = delay + 2; i < signal.length; i++) {
    out[i] = gain * (0.6 * signal[i - delay] + 0.3 * signal[i - delay - 1] + 0.1 * signal[i - delay - 2]);
  }
  return out;
}

function add(a: Float32Array, b: Float32Array): Float32Array {
  return a.map((v, i) => v + b[i]);
}

describe('fft', () => {
  it('round-trips and finds a sine in its bin', () => {
    const n = 64;
    const re = Float64Array.from({ length: n }, (_, i) => Math.cos((2 * Math.PI * 5 * i) / n));
    const im = new Float64Array(n);
    const orig = re.slice();
    fft(re, im);
    expect(re[5]).toBeCloseTo(n / 2, 6);
    expect(Math.abs(re[7])).toBeLessThan(1e-9);
    fft(re, im, true);
    re.forEach((v, i) => expect(v).toBeCloseTo(orig[i], 9));
  });
});

describe('estimateDelay', () => {
  const RATE = 48000;
  const LENGTH = RATE * 30;
  const reference = music(LENGTH, RATE, 1);

  it('finds the round trip of playback leaking into the microphone', () => {
    const delay = 4321; // 90.0 ms
    const input = add(leak(reference, delay, 0.3), noise(LENGTH, 7).map((v) => v * 0.01));
    const est = estimateDelay(reference, input, RATE)!;
    expect(est.confidence).toBeGreaterThan(DELAY_CONFIDENCE_THRESHOLD);
    expect(Math.abs(est.seconds - delay / RATE)).toBeLessThan(0.0005);
  });

  // The musician: notes on the song's beats, far louder than any leak, but never sample-identical
  // to the backing (another instrument, another pitch).
  const performance = music(LENGTH, RATE, 99).map((v, i) => v * 1.5 * Math.sin((2 * Math.PI * 330 * i) / RATE + 0.3));

  it('still finds faint leakage under a loud performance played in time with the song', () => {
    const delay = 9000; // 187.5 ms, Bluetooth-like
    const input = add(leak(reference, delay, 0.03), performance); // ~−30 dB under the performance
    const est = estimateDelay(reference, input, RATE)!;
    expect(est.confidence).toBeGreaterThan(DELAY_CONFIDENCE_THRESHOLD);
    expect(Math.abs(est.seconds - delay / RATE)).toBeLessThan(0.001);
  });

  it('is not confident when the microphone heard none of the playback (closed headphones)', () => {
    const est = estimateDelay(reference, add(performance, noise(LENGTH, 3).map((v) => v * 0.05)), RATE)!;
    expect(est.confidence).toBeLessThan(DELAY_CONFIDENCE_THRESHOLD);
  });

  it('works at 44.1 kHz and needs enough audio', () => {
    const ref = music(44100 * 10, 44100, 5);
    const est = estimateDelay(ref, leak(ref, 1500, 0.5), 44100)!;
    expect(Math.abs(est.seconds - 1500 / 44100)).toBeLessThan(0.0005);
    expect(estimateDelay(ref.subarray(0, 1000), ref.subarray(0, 1000), 44100)).toBeNull();
  });
});
