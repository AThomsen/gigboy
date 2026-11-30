import { Application, createEncoder, Signal } from 'libopus-wasm';
import { OPUS_RATE, writeOggOpus } from './oggOpus';
import { resampledLength, resampleRange } from './resample';

/** 20 ms at 48 kHz. */
const FRAME_SIZE = 960;
/** Mono music at 96 kb/s: transparent for a vocal or instrument part, ~0.7 MB a minute. */
const BITRATE = 96000;

/**
 * Encodes a recorded part (mono PCM at `sampleRate`) as an Ogg Opus file. Runs in the decoder
 * worker (WebAssembly libopus, so it works on iOS 17, which has no WebCodecs audio).
 */
export async function encodeOggOpus(pcm: Float32Array, sampleRate: number): Promise<Uint8Array> {
  const audio = sampleRate === OPUS_RATE ? pcm : resampleRange(pcm, 0, 0, resampledLength(pcm.length, sampleRate, OPUS_RATE), sampleRate, OPUS_RATE);
  const encoder = await createEncoder({
    sampleRate: OPUS_RATE,
    channels: 1,
    application: Application.Audio,
    signal: Signal.Music,
    bitrate: BITRATE,
    complexity: 10,
    vbr: true,
  });
  try {
    const preSkip = encoder.getLookahead();
    // The encoder's lookahead delays its output; feed enough trailing silence to flush the end.
    const frames = Math.ceil((audio.length + preSkip) / FRAME_SIZE);
    const packets: Uint8Array[] = [];
    const frame = new Float32Array(FRAME_SIZE);
    for (let f = 0; f < frames; f++) {
      frame.fill(0);
      const from = f * FRAME_SIZE;
      if (from < audio.length) frame.set(audio.subarray(from, Math.min(from + FRAME_SIZE, audio.length)));
      packets.push(encoder.encodeFloat(frame).slice());
    }
    return writeOggOpus(packets, { channels: 1, preSkip, inputSampleRate: sampleRate }, {
      totalSamples: audio.length,
      samplesPerPacket: FRAME_SIZE,
      vendor: 'gigboy libopus',
    });
  } finally {
    encoder.free();
  }
}
