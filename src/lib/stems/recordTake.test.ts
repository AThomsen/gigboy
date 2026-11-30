// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  assembleTake,
  clampTakeStart,
  estimateLatencySeconds,
  measureLatencyFromClicks,
  normalizationGainDb,
  type InputBatch,
} from './recordTake';

const ramp = (from: number, length: number) => Float32Array.from({ length }, (_, i) => from + i);

describe('assembleTake', () => {
  it('places batches by song position and subtracts the latency', () => {
    const batches: InputBatch[] = [
      { position: 1000, speed: 100, frames: ramp(0, 100) },
      { position: 1100, speed: 100, frames: ramp(100, 100) },
    ];
    const take = assembleTake(batches, { inputRate: 44100, stemRate: 44100, latencySeconds: 0.01 })!;
    expect(take.pcm.length).toBe(200);
    expect(take.pcm[150]).toBe(150);
    expect(take.startPosition).toBeCloseTo(1000 - 441);
  });

  it('leaves silence for a dropout instead of shifting what follows', () => {
    const batches: InputBatch[] = [
      { position: 0, speed: 100, frames: ramp(1, 100) },
      { position: 300, speed: 100, frames: ramp(1, 100) },
    ];
    const take = assembleTake(batches, { inputRate: 44100, stemRate: 44100, latencySeconds: 0 })!;
    expect(take.pcm.length).toBe(400);
    expect(take.pcm[150]).toBe(0);
    expect(take.pcm[300]).toBe(1);
  });

  it('maps real-time frames to song positions at another rate and speed', () => {
    // Output at 48 kHz, stems at 44.1 kHz, playing at 50 %: one song sample per 48000·2/44100 frames.
    const fps = (48000 * 2) / 44100;
    const batches: InputBatch[] = [
      { position: 500, speed: 50, frames: ramp(0, 2048) },
      { position: 500 + 2048 / fps, speed: 50, frames: ramp(0, 2048) },
    ];
    const take = assembleTake(batches, { inputRate: 48000, stemRate: 44100, latencySeconds: 0.1 })!;
    expect(take.pcm.length).toBe(4096);
    expect(take.speed).toBe(50);
    // 0.1 s of real time at half speed is 0.05 s of song.
    expect(take.startPosition).toBeCloseTo(500 - 0.05 * 44100);
  });

  it('drops batches from after a backwards seek', () => {
    const batches: InputBatch[] = [
      { position: 5000, speed: 100, frames: ramp(0, 100) },
      { position: 100, speed: 100, frames: ramp(0, 100) },
    ];
    expect(assembleTake(batches, { inputRate: 44100, stemRate: 44100, latencySeconds: 0 })!.pcm.length).toBe(100);
  });

  it('is null without input', () => {
    expect(assembleTake([], { inputRate: 44100, stemRate: 44100, latencySeconds: 0 })).toBeNull();
  });
});

describe('clampTakeStart', () => {
  it('cuts what lands before the song start', () => {
    const { pcm, startSample } = clampTakeStart(ramp(0, 100), -30.4);
    expect(startSample).toBe(0);
    expect(pcm[0]).toBe(30);
    expect(clampTakeStart(ramp(0, 10), 12.6).startSample).toBe(13);
  });
});

describe('normalizationGainDb', () => {
  it('lifts a quiet take to the target level, ignoring pauses', () => {
    const pcm = new Float32Array(44100 * 2);
    // 1 s of a −40 dBFS-RMS sine, then 1 s of silence.
    const amp = 0.01 * Math.SQRT2;
    for (let i = 0; i < 44100; i++) pcm[i] = amp * Math.sin((2 * Math.PI * 220 * i) / 44100);
    expect(normalizationGainDb(pcm)).toBeCloseTo(20, 0);
  });

  it('caps the gain so peaks stay under −1 dBFS', () => {
    const pcm = new Float32Array(44100).fill(0.001);
    pcm[1000] = 0.5; // a single loud peak
    expect(normalizationGainDb(pcm)).toBeCloseTo(-1 - 20 * Math.log10(0.5), 1);
  });

  it('leaves silence alone', () => {
    expect(normalizationGainDb(new Float32Array(1000))).toBe(0);
  });
});

describe('latency', () => {
  it('adds up what the browser reports and the calibration', () => {
    expect(estimateLatencySeconds({ outputLatency: 0.02, baseLatency: 0.01, inputLatency: 0.005, shifterLatency: 0.1, calibration: 0.003 })).toBeCloseTo(0.128);
    expect(estimateLatencySeconds({ outputLatency: 0, baseLatency: 0.01 })).toBeCloseTo(0.01);
    expect(estimateLatencySeconds({ calibration: -1 })).toBe(0);
  });

  it('measures the delay of recorded clicks', () => {
    const pcm = new Float32Array(44100 * 2);
    const clicks = [10000, 30000, 50000, 70000];
    const delay = 1234; // samples
    for (const c of clicks) for (let i = 0; i < 20; i++) pcm[c + delay + i - 1000] = 0.8;
    const take = { pcm, inputRate: 44100, startPosition: 1000, speed: 100 };
    expect(measureLatencyFromClicks(take, clicks, 44100)).toBeCloseTo(delay / 44100, 4);
    expect(measureLatencyFromClicks({ ...take, pcm: new Float32Array(1000) }, clicks, 44100)).toBeNull();
  });
});
