// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { calibrationSignal } from './calibrationSignal';
import { DELAY_PROMINENCE_THRESHOLD, estimateDelay } from './delayEstimate';

let seed = 3;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x80000000 - 1);

/** The sweeps as a microphone hears them: delayed, thinned by a small speaker, a room echo, hum and noise. */
function heard(signal: Float32Array, rate: number, delay: number, gain: number, noise: number): Float32Array {
  const out = new Float32Array(signal.length);
  for (let i = 0; i < signal.length; i++) {
    const at = (j: number) => signal[i - delay - j] ?? 0;
    out[i] = gain * (at(0) - 0.6 * at(1)) + 0.3 * gain * at(400) + noise * rnd() + 3 * noise * Math.sin((2 * Math.PI * 50 * i) / rate);
  }
  return out;
}

describe('calibrationSignal', () => {
  for (const rate of [44100, 48000]) {
    for (const [gain, noise] of [[0.3, 0.001], [0.03, 0.01], [0.005, 0.01], [0.01, 0.05]]) {
      it(`gives one clear delay at ${rate} Hz (pickup ${gain}, noise ${noise})`, () => {
        const signal = calibrationSignal(rate);
        const delay = Math.round(rate * 0.035);
        const estimate = estimateDelay(signal, heard(signal, rate, delay, gain, noise), rate, 0.8, 'phat')!;
        expect(estimate.prominence).toBeGreaterThan(DELAY_PROMINENCE_THRESHOLD);
        expect(Math.abs(estimate.seconds - delay / rate)).toBeLessThan(0.0005);
      });
    }
  }

  it('finds a Bluetooth-sized delay too', () => {
    const rate = 48000;
    const signal = calibrationSignal(rate);
    const delay = Math.round(rate * 0.23);
    const estimate = estimateDelay(signal, heard(signal, rate, delay, 0.05, 0.01), rate, 0.8, 'phat')!;
    expect(estimate.prominence).toBeGreaterThan(DELAY_PROMINENCE_THRESHOLD);
    expect(Math.abs(estimate.seconds - 0.23)).toBeLessThan(0.0005);
  });

  it('is not fooled when nothing came through', () => {
    const rate = 48000;
    const signal = calibrationSignal(rate);
    expect(estimateDelay(signal, heard(signal, rate, 0, 0, 0.02), rate, 0.8, 'phat')!.prominence).toBeLessThan(DELAY_PROMINENCE_THRESHOLD);
  });
});
