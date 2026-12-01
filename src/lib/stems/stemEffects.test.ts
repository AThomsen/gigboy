// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createEffectState, echoSeconds, hasEffects, processEffects, sanitizeEffects, type StemEffectSettings } from './stemEffects';

const RATE = 48000;

function run(settings: StemEffectSettings, input: Float32Array, bpm?: number, speed = 100): { left: Float32Array; right: Float32Array } {
  const state = createEffectState(settings, RATE, bpm);
  const out = new Float64Array(2);
  const left = new Float32Array(input.length);
  const right = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    processEffects(state, input[i], out, speed);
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

  it('noise gate turns down what is under its threshold and leaves the part alone', () => {
    const bleed = sine(300, 0.003); // −50 dBFS: the band, heard through the mic
    const voice = sine(300, 0.15);
    expect(rms(run({ gate: 0.5 }, bleed).left)).toBeLessThan(rms(bleed) * 0.05);
    expect(rms(run({ gate: 0.5 }, voice).left)).toBeGreaterThan(rms(voice) * 0.99);
    // Stronger closes further.
    expect(rms(run({ gate: 1 }, bleed).left)).toBeLessThan(rms(run({ gate: 0.2 }, bleed).left));
  });

  it('noise gate holds open through short gaps instead of chopping', () => {
    const input = new Float32Array(RATE);
    for (let i = 0; i < RATE; i++) input[i] = (i % 24000 < 19200 ? 0.15 : 0.001) * Math.sin(i * 0.05); // 50 ms gaps
    const out = run({ gate: 0.5 }, input).left;
    // 10–30 ms into a gap, still open.
    const window = (signal: Float32Array) => Math.sqrt(signal.subarray(19680, 20640).reduce((sum, v) => sum + v * v, 0) / 960);
    expect(window(out) / window(input)).toBeGreaterThan(0.9);
  });

  it('tone brightens or darkens the top, and leaves the middle', () => {
    const top = sine(9000, 0.1);
    const middle = sine(1000, 0.1);
    expect(rms(run({ tone: 0.5 }, top).left)).toBeGreaterThan(rms(top) * 1.5);
    expect(rms(run({ tone: -0.5 }, top).left)).toBeLessThan(rms(top) * 0.6);
    expect(rms(run({ tone: -1 }, top).left)).toBeLessThan(rms(run({ tone: -0.5 }, top).left));
    expect(rms(run({ tone: 0.5 }, middle).left) / rms(middle)).toBeGreaterThan(0.85);
    expect(rms(run({ tone: 0.5 }, middle).left) / rms(middle)).toBeLessThan(1.25);
  });

  it('doubler widens the part: the two sides differ', () => {
    const input = sine(220, 0.2);
    const { left, right } = run({ doubler: 0.5 }, input);
    let diff = 0;
    for (let i = RATE / 2; i < RATE; i++) diff += Math.abs(left[i] - right[i]);
    expect(diff / (RATE / 2)).toBeGreaterThan(0.02);
    expect(Math.max(...left.map(Math.abs))).toBeLessThan(1);
  });

  it('echo repeats a click on the beat, and the beat follows the speed', () => {
    const click = new Float32Array(RATE * 2);
    click[0] = 0.5;
    const peakAfter = (out: Float32Array) => {
      let at = 100;
      for (let i = 100; i < out.length; i++) if (Math.abs(out[i]) > Math.abs(out[at])) at = i;
      return at;
    };
    expect(echoSeconds(120)).toBe(0.5);
    expect(echoSeconds(60)).toBe(0.5); // a beat over 0.75 s is halved
    expect(echoSeconds(undefined)).toBe(0.375);
    expect(peakAfter(run({ echo: 0.5 }, click, 120).left)).toBeCloseTo(RATE * 0.5, -1);
    expect(peakAfter(run({ echo: 0.5 }, click, 120, 50).left)).toBeCloseTo(RATE * 1, -1); // half speed: twice as late
    // Repeats fade out.
    const out = run({ echo: 1 }, click, 120).left;
    const peak = (from: number) => Math.max(...out.subarray(from - 50, from + 50).map(Math.abs));
    expect(peak(RATE)).toBeGreaterThan(0);
    expect(peak(RATE)).toBeLessThan(peak(RATE / 2));
  });

  it('cleans settings from the wire', () => {
    expect(sanitizeEffects({ popFilter: true, deEsser: 2, compressor: -1, reverb: 0.333, extra: 1 }))
      .toEqual({ popFilter: true, tone: 0, gate: 0, deEsser: 1, compressor: 0, doubler: 0, echo: 0, reverb: 0.33 });
    expect(sanitizeEffects({ tone: -3 })?.tone).toBe(-1);
    expect(sanitizeEffects({ tone: 0.5 })?.tone).toBe(0.5);
    expect(hasEffects({ tone: -0.2 })).toBe(true);
    expect(hasEffects({ echo: 0.2 })).toBe(true);
    expect(sanitizeEffects({ popFilter: false, reverb: 0 })).toBeNull();
    expect(sanitizeEffects('x')).toBeNull();
    expect(hasEffects({ reverb: 0.1 })).toBe(true);
    expect(hasEffects(null)).toBe(false);
  });
});
