// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  assembleTake,
  clampTakeStart,
  alignOnClock,
  estimateLatencySeconds,
  measureRoundTrip,
  normalizationGainDb,
  peakLimitGainDb,
  reportedRoundTrip,
  spliceTake,
  trimTake,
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

describe('trimTake', () => {
  it('keeps only the section, faded at both ends', () => {
    const pcm = new Float32Array(1000).fill(1);
    const trimmed = trimTake(pcm, 100, 300, 700, 10)!;
    expect(trimmed.startSample).toBe(300);
    expect(trimmed.pcm.length).toBe(400);
    expect(trimmed.pcm[0]).toBeLessThan(0.2);
    expect(trimmed.pcm[399]).toBeLessThan(0.2);
    expect(trimmed.pcm[200]).toBe(1);
  });

  it('clips the section to what was recorded, or gives null outside it', () => {
    const pcm = new Float32Array(500).fill(1);
    expect(trimTake(pcm, 1000, 800, 1200, 0)).toMatchObject({ startSample: 1000 });
    expect(trimTake(pcm, 1000, 800, 1200, 0)!.pcm.length).toBe(200);
    expect(trimTake(pcm, 1000, 0, 900, 0)).toBeNull();
  });
});

describe('spliceTake', () => {
  it('grows the part when the section is after it (verse 2 after verse 1)', () => {
    const old = new Float32Array(100).fill(0.5);
    const take = new Float32Array(400).fill(-0.5);
    const { pcm, startSample } = spliceTake({ old, oldStart: 1000, take, takeStart: 1200, from: 1300, to: 1500, fade: 10 });
    expect(startSample).toBe(1000);
    expect(pcm.length).toBe(500);
    expect(pcm[50]).toBe(0.5); // verse 1 untouched
    expect(pcm[200]).toBe(0); // silence between them
    expect(pcm[400]).toBeCloseTo(-0.5, 6); // verse 2
  });

  const fill = (value: number, length: number) => new Float32Array(length).fill(value);

  it('replaces the section, keeps the rest, and crossfades at both edges', () => {
    // Old part: song samples 100–1100 of 1s; new take: 400–800 of 2s, covering 500–700 and some.
    const { pcm, startSample } = spliceTake({ old: fill(1, 1000), oldStart: 100, take: fill(2, 400), takeStart: 400, from: 500, to: 700, fade: 20 });
    expect(startSample).toBe(100);
    expect(pcm).toHaveLength(1000);
    const at = (t: number) => pcm[t - startSample];
    expect(at(480)).toBe(1); // before the fade
    expect(at(600)).toBeCloseTo(2); // inside the section
    expect(at(720)).toBe(1); // after the fade
    // Equal power at the joins: halfway through, both at cos(π/4).
    expect(at(500)).toBeCloseTo((1 + 2) * Math.SQRT1_2, 5);
    expect(at(700)).toBeCloseTo((1 + 2) * Math.SQRT1_2, 5);
  });

  it('grows the part when the section reaches past it, with silence in any gap', () => {
    const { pcm, startSample } = spliceTake({ old: fill(1, 100), oldStart: 1000, take: fill(2, 400), takeStart: 0, from: 100, to: 300, fade: 10 });
    expect(startSample).toBe(100);
    expect(pcm).toHaveLength(1000);
    expect(pcm[100]).toBeCloseTo(2); // song sample 200: the new section
    expect(pcm[500]).toBe(0); // song sample 600: between the section and the old part
    expect(pcm[950]).toBe(1); // the old part
  });

  it('leaves silence where the take has nothing', () => {
    const { pcm } = spliceTake({ old: fill(1, 1000), oldStart: 0, take: fill(2, 100), takeStart: 400, from: 300, to: 700, fade: 10 });
    expect(pcm[350]).toBeCloseTo(0);
    expect(pcm[450]).toBeCloseTo(2);
    expect(pcm[650]).toBeCloseTo(0);
    expect(pcm[800]).toBe(1);
  });
});

describe('peakLimitGainDb', () => {
  it('keeps the loudest peak at the ceiling', () => {
    expect(peakLimitGainDb(new Float32Array([0, 0.5, -0.1]))).toBeCloseTo(-1 + 6.02, 1);
    expect(peakLimitGainDb(new Float32Array(10))).toBe(40);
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
  it('adds base and output latency (consecutive stages), input latency, the shifters and the correction', () => {
    expect(reportedRoundTrip({ baseLatency: 0.01, outputLatency: 0.02, inputLatency: 0.005 })).toBeCloseTo(0.035);
    expect(estimateLatencySeconds({ baseLatency: 0.01, outputLatency: 0.02, shifterLatency: 0.1, calibration: 0.003 })).toBeCloseTo(0.133);
    // iOS before 18.4 reports no outputLatency: only the correction makes up for it.
    expect(estimateLatencySeconds({ baseLatency: 0.005, calibration: 0.04 })).toBeCloseTo(0.045);
    // A negative correction can't take the round trip below zero, but the shifters still count.
    expect(estimateLatencySeconds({ calibration: -1, shifterLatency: 0.1 })).toBeCloseTo(0.1);
  });

  it('lines input and reference up on the audio clock', () => {
    const aligned = alignOnClock(
      [{ position: 0, speed: 100, frame: 1100, frames: Float32Array.of(1, 2, 3) }, { position: 0, speed: 100, frame: 1200, frames: Float32Array.of(9) }],
      [{ frame: 1000, frames: new Float32Array(150).fill(0.5) }, { frame: 1150, frames: new Float32Array(100).fill(0.25) }],
    )!;
    expect(aligned.input.length).toBe(101); // frames 1100–1200
    expect(Array.from(aligned.input.subarray(0, 4))).toEqual([1, 2, 3, 0]);
    expect(aligned.input[100]).toBe(9);
    expect(aligned.reference[0]).toBe(0.5);
    expect(aligned.reference[60]).toBe(0.25);
  });

  it('measures the round trip from playback the microphone picked up', () => {
    const rate = 48000;
    let seed = 1;
    const ref = Float32Array.from({ length: rate * 6 }, () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x80000000 - 1) * 0.3);
    const delay = 2400; // 50 ms
    const mic = new Float32Array(ref.length);
    for (let i = delay; i < ref.length; i++) mic[i] = 0.2 * ref[i - delay];
    const batches = (data: Float32Array) => {
      const out = [];
      for (let f = 0; f < data.length; f += 2048) out.push({ frame: 500 + f, frames: data.slice(f, f + 2048) });
      return out;
    };
    const input = batches(mic).map((b) => ({ ...b, position: 0, speed: 100 }));
    const measured = measureRoundTrip(input, batches(ref), rate)!;
    expect(measured.seconds).toBeCloseTo(0.05, 3);
    expect(measureRoundTrip(input.map((b) => ({ ...b, frames: new Float32Array(b.frames.length) })), batches(ref), rate)).toBeNull();
  });
});
