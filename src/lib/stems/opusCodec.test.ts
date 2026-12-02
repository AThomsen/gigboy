// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { opusPacketSamples, readOggOpus, writeOggOpus } from './oggOpus';
import { encodeOggOpus, encodeStemFileAsOggOpus } from './opusEncode';
import { resampledLength, resampleRange } from './resample';
import { openStreamDecoder, ResampledDecoder, type ByteSource } from './streamDecoder';

function source(bytes: Uint8Array): ByteSource {
  return { size: bytes.length, read: async (start, end) => bytes.slice(start, end) };
}

function sine(length: number, rate: number, freq: number, amp = 0.5): Float32Array {
  return Float32Array.from({ length }, (_, n) => amp * Math.sin((2 * Math.PI * freq * n) / rate));
}

function maxError(a: Float32Array, b: Float32Array, from = 0, to = Math.min(a.length, b.length)): number {
  let max = 0;
  for (let i = from; i < to; i++) max = Math.max(max, Math.abs(a[i] - b[i]));
  return max;
}

/** Lag (in samples, within ±maxLag) at which `b` best matches `a`. */
function bestLag(a: Float32Array, b: Float32Array, maxLag: number, from: number, to: number): number {
  let best = 0;
  let bestScore = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let score = 0;
    for (let i = from; i < to; i++) score += a[i] * (b[i + lag] ?? 0);
    if (score > bestScore) {
      bestScore = score;
      best = lag;
    }
  }
  return best;
}

describe('resampleRange', () => {
  it('converts a sine between 44.1 and 48 kHz accurately', () => {
    const src = sine(44100, 44100, 1000);
    const out = resampleRange(src, 0, 0, resampledLength(src.length, 44100, 48000), 44100, 48000);
    expect(out.length).toBe(48000);
    expect(maxError(out, sine(48000, 48000, 1000), 100, 47900)).toBeLessThan(2e-3);
  });

  it('gives the same samples whether a range is resampled whole or in pieces', () => {
    const src = sine(48000, 48000, 3000, 0.8);
    const whole = resampleRange(src, 0, 0, 44100, 48000, 44100);
    const a = resampleRange(src, 0, 0, 20000, 48000, 44100);
    const b = resampleRange(src.subarray(20000), 20000, 20000, 24100, 48000, 44100);
    expect(maxError(whole.subarray(0, 20000), a)).toBe(0);
    expect(maxError(whole.subarray(20000), b, 0, 24100 - 100)).toBeLessThan(1e-6);
  });
});

describe('Ogg Opus container', () => {
  // CELT fullband 20 ms, one frame per packet (TOC config 31, code 0).
  const packet = (size: number, fill: number) => Uint8Array.from({ length: size }, (_, i) => (i === 0 ? 0xf8 : fill));

  it('reads TOC durations', () => {
    expect(opusPacketSamples(Uint8Array.of(0xf8))).toBe(960);
    expect(opusPacketSamples(Uint8Array.of(0xf9))).toBe(1920); // two frames
    expect(opusPacketSamples(Uint8Array.of(0x03, 0x03))).toBe(480 * 3); // SILK 10 ms ×3 (code 3)
  });

  it('round-trips packets across pages, with large packets and an end-trimmed granule', () => {
    const packets = Array.from({ length: 130 }, (_, i) => packet(i % 7 === 0 ? 600 : i === 5 ? 255 : 40 + i, i));
    const bytes = writeOggOpus(packets, { channels: 1, preSkip: 312, inputSampleRate: 44100 }, { totalSamples: 124000, samplesPerPacket: 960 });
    const file = readOggOpus(bytes);
    expect(file.head).toEqual({ channels: 1, preSkip: 312, inputSampleRate: 44100 });
    expect(file.packets.length).toBe(130);
    file.packets.forEach((p, i) => expect(Array.from(p)).toEqual(Array.from(packets[i])));
    expect(file.packetStarts[10]).toBe(9600);
    expect(file.totalSamples).toBe(124000);
  });

  it('rejects files that are not Ogg Opus', () => {
    expect(() => readOggOpus(new TextEncoder().encode('RIFF....WAVEfmt '))).toThrow();
  });
});

describe('recorded part encode → decode', () => {
  const RATE = 44100;
  // 3 s: a 440 Hz tone with a click at 1.5 s, to pin down alignment.
  const input = sine(3 * RATE, RATE, 440, 0.4);
  for (let i = 0; i < 8; i++) input[66150 + i] += 0.5;

  it('plays back at the stems’ rate, the same length and sample-aligned', async () => {
    const bytes = await encodeOggOpus(input, RATE);
    expect(bytes.length).toBeLessThan(3 * 13000); // ~96 kb/s
    const opus = await openStreamDecoder(source(bytes));
    expect(opus.info).toMatchObject({ format: 'opus', sampleRate: 48000, channels: 1 });
    const decoder = new ResampledDecoder(opus, RATE);
    expect(Math.abs(decoder.info.totalSamples - input.length)).toBeLessThanOrEqual(1);

    const [out] = await decoder.decodeRange(0, input.length);
    expect(bestLag(input, out, 40, 60000, 72000)).toBe(0);
    // Lossy, but close: compare away from the very start.
    let err = 0;
    let energy = 0;
    for (let i = 4410; i < input.length - 4410; i++) {
      err += (input[i] - out[i]) ** 2;
      energy += input[i] ** 2;
    }
    expect(10 * Math.log10(energy / err)).toBeGreaterThan(20); // SNR in dB
    decoder.free();
  });

  it('decodes in chunks and after a seek the same as in one go', async () => {
    const bytes = await encodeOggOpus(input, RATE);
    const whole = new ResampledDecoder(await openStreamDecoder(source(bytes)), RATE);
    const [all] = await whole.decodeRange(0, input.length);

    const chunked = new ResampledDecoder(await openStreamDecoder(source(bytes)), RATE);
    const parts: Float32Array[] = [];
    for (let from = 0; from < input.length; from += 30000) parts.push((await chunked.decodeRange(from, 30000))[0]);
    const joined = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) {
      joined.set(p, o);
      o += p.length;
    }
    expect(maxError(all, joined)).toBeLessThan(1e-5);

    const seeker = new ResampledDecoder(await openStreamDecoder(source(bytes)), RATE);
    const [mid] = await seeker.decodeRange(90000, 20000);
    expect(maxError(all.subarray(90000, 110000), mid)).toBeLessThan(1e-3); // pre-roll converges
    [whole, chunked, seeker].forEach((d) => d.free());
  });
});

/** A 16-bit PCM WAV file of the given channels. */
function wavFile(channels: Float32Array[], rate: number): Uint8Array {
  const frames = channels[0].length;
  const dataSize = frames * channels.length * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const v = new DataView(bytes.buffer);
  const ascii = (at: number, text: string) => [...text].forEach((ch, i) => (bytes[at + i] = ch.charCodeAt(0)));
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels.length, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * channels.length * 2, true);
  v.setUint16(32, channels.length * 2, true);
  v.setUint16(34, 16, true);
  ascii(36, 'data');
  v.setUint32(40, dataSize, true);
  for (let n = 0; n < frames; n++) {
    channels.forEach((c, ch) => v.setInt16(44 + (n * channels.length + ch) * 2, Math.round(Math.max(-1, Math.min(1, c[n])) * 32767), true));
  }
  return bytes;
}

function snrDb(input: Float32Array, out: Float32Array, from: number, to: number): number {
  let err = 0;
  let energy = 0;
  for (let i = from; i < to; i++) {
    err += (input[i] - out[i]) ** 2;
    energy += input[i] ** 2;
  }
  return 10 * Math.log10(energy / err);
}

describe('imported WAV stem → Opus', () => {
  const RATE = 44100;
  // 12 s, so the encoder reads several 5 s blocks. Different tones and clicks per channel.
  const left = sine(12 * RATE, RATE, 440, 0.4);
  const right = sine(12 * RATE, RATE, 660, 0.3);
  for (let i = 0; i < 8; i++) {
    left[66150 + i] += 0.5;
    right[300000 + i] += 0.5; // after the first block boundary (5 s)
  }

  it('encodes stereo at ~160 kb/s, keeps the length and stays sample-aligned per channel', async () => {
    const wav = wavFile([left, right], RATE);
    const bytes = await encodeStemFileAsOggOpus(source(wav));
    expect(bytes.length).toBeLessThan(12 * 22000); // ~160 kb/s, a tenth of the WAV
    expect(bytes.length).toBeLessThan(wav.length / 7);

    const opus = await openStreamDecoder(source(bytes));
    expect(opus.info).toMatchObject({ format: 'opus', sampleRate: 48000, channels: 2 });
    const decoder = new ResampledDecoder(opus, RATE);
    expect(Math.abs(decoder.info.totalSamples - left.length)).toBeLessThanOrEqual(1);

    const [outL, outR] = await decoder.decodeRange(0, left.length);
    expect(bestLag(left, outL, 40, 60000, 72000)).toBe(0);
    expect(bestLag(right, outR, 40, 294000, 306000)).toBe(0);
    expect(snrDb(left, outL, 4410, left.length - 4410)).toBeGreaterThan(20);
    expect(snrDb(right, outR, 4410, right.length - 4410)).toBeGreaterThan(20);
    decoder.free();
  });

  it('encodes a mono WAV as mono', async () => {
    const bytes = await encodeStemFileAsOggOpus(source(wavFile([left.subarray(0, 2 * RATE)], RATE)));
    const opus = await openStreamDecoder(source(bytes));
    expect(opus.info).toMatchObject({ channels: 1, sampleRate: 48000 });
    opus.free();
  });
});
