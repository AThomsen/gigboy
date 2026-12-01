// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createEffectState, hasEffects, processEffects, sanitizeEffects, type StemEffectSettings } from './stemEffects';

const RATE = 48000;

function run(settings: StemEffectSettings, input: Float32Array): { left: Float32Array; right: Float32Array } {
  const state = createEffectState(settings, RATE);
  const out = new Float64Array(2);
  const left = new Float32Array(input.length);
  const right = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    processEffects(state, input[i], out);
    left[i] = out[0];
    right[i] = out[1];
  }
  return { left, right };
}

const sine = (freq: number, amp: number, seconds = 1) =>
  Float32Array.from({ length: RATE * seconds }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / RATE));

/** RMS over the second half (after filters and envelopes have settled). */
function rms(signal: Float32Array): number {
  let sum = 0;
  const from = Math.floor(signal.length / 2);
  for (let i = from; i < signal.length; i++) sum += signal[i] * signal[i];
  return Math.sqrt(sum / (signal.length - from));
}

describe('stem effects', () => {
  it('passes the part through untouched with everything off', () => {
    const input = sine(440, 0.3);
    const { left, right } = run({}, input);
    expect(Array.from(left.subarray(0, 100))).toEqual(Array.from(input.subarray(0, 100)));
    expect(right[1234]).toBe(input[1234]);
  });

  it('pop filter cuts low thumps and keeps the voice', () => {
    expect(rms(run({ popFilter: true }, sine(30, 0.3)).left) / rms(sine(30, 0.3))).toBeLessThan(0.12);
    expect(rms(run({ popFilter: true }, sine(1000, 0.3)).left) / rms(sine(1000, 0.3))).toBeGreaterThan(0.98);
  });

  it('S filter tames loud sibilance more than the voice, and more as the amount grows', () => {
    const ess = sine(7000, 0.2);
    const voice = sine(500, 0.2);
    const essLight = rms(run({ deEsser: 0.3 }, ess).left) / rms(ess);
    const essStrong = rms(run({ deEsser: 1 }, ess).left) / rms(ess);
    expect(essStrong).toBeLessThan(essLight);
    expect(essStrong).toBeLessThan(0.5);
    expect(rms(run({ deEsser: 1 }, voice).left) / rms(voice)).toBeGreaterThan(0.95);
  });

  it('compressor narrows the gap between loud and quiet', () => {
    const loud = rms(run({ compressor: 0.8 }, sine(440, 0.6)).left);
    const quiet = rms(run({ compressor: 0.8 }, sine(440, 0.03)).left);
    const before = 0.6 / 0.03;
    expect(loud / quiet).toBeLessThan(before / 3);
    // Make-up gain: a quiet passage isn't left quieter than it was.
    expect(quiet).toBeGreaterThanOrEqual(rms(sine(440, 0.03)) * 0.99);
  });

  it('compressor makes a normalised part louder, not quieter, without clipping', () => {
    // Around the normalisation target (−20 dBFS RMS), and near the peak ceiling.
    const body = sine(440, 0.14);
    const peak = sine(440, 0.89);
    for (const amount of [0.3, 1]) {
      expect(rms(run({ compressor: amount }, body).left)).toBeGreaterThan(rms(body) * 1.4);
      expect(Math.max(...run({ compressor: amount }, peak).left.map(Math.abs))).toBeLessThan(1);
    }
  });

  it('reverb rings on after the part stops, in stereo', () => {
    const input = new Float32Array(RATE);
    for (let i = 0; i < 2400; i++) input[i] = Math.sin(i * 0.3) * 0.5; // 50 ms burst
    const { left, right } = run({ reverb: 0.8 }, input);
    const tail = (s: Float32Array) => rms(s.subarray(RATE * 0.2, RATE * 0.6));
    expect(tail(left)).toBeGreaterThan(0.001);
    expect(Math.abs(left[RATE * 0.3] - right[RATE * 0.3])).toBeGreaterThan(0); // not identical
    // It dies away instead of building up.
    expect(rms(left.subarray(RATE * 0.9))).toBeLessThan(tail(left));
    expect(Math.max(...left.map(Math.abs))).toBeLessThan(1);
  });

  it('effects grow stronger past 50 %, and the reverb still dies away at 100 %', () => {
    const ess = sine(7000, 0.2);
    expect(rms(run({ deEsser: 1 }, ess).left)).toBeLessThan(rms(run({ deEsser: 0.5 }, ess).left));
    const quiet = sine(440, 0.03);
    expect(rms(run({ compressor: 1 }, quiet).left)).toBeGreaterThan(rms(run({ compressor: 0.5 }, quiet).left));
    const input = new Float32Array(RATE * 2);
    for (let i = 0; i < 2400; i++) input[i] = Math.sin(i * 0.3) * 0.89;
    const half = run({ reverb: 0.5 }, input).left;
    const full = run({ reverb: 1 }, input).left;
    const tail = (s: Float32Array) => rms(s.subarray(RATE * 0.2, RATE * 0.6));
    expect(tail(full)).toBeGreaterThan(tail(half));
    expect(rms(full.subarray(RATE * 1.5))).toBeLessThan(tail(full) / 4);
    expect(Math.max(...full.map(Math.abs))).toBeLessThan(1);
  });

  it('cleans settings from the wire', () => {
    expect(sanitizeEffects({ popFilter: true, deEsser: 2, compressor: -1, reverb: 0.333, extra: 1 })).toEqual({ popFilter: true, deEsser: 1, compressor: 0, reverb: 0.33 });
    expect(sanitizeEffects({ popFilter: false, reverb: 0 })).toBeNull();
    expect(sanitizeEffects('x')).toBeNull();
    expect(hasEffects({ reverb: 0.1 })).toBe(true);
    expect(hasEffects(null)).toBe(false);
  });
});
