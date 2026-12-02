import { Application, createEncoder, Signal, type ChannelCount } from 'libopus-wasm';
import { OPUS_RATE, writeOggOpus } from './oggOpus';
import { resampledLength, resampleRange } from './resample';
import { openStreamDecoder, ResampledDecoder, type ByteSource } from './streamDecoder';

/** 20 ms at 48 kHz. */
const FRAME_SIZE = 960;
/** Mono music at 96 kb/s: transparent for a vocal or instrument part, ~0.7 MB a minute. */
const MONO_BITRATE = 96000;
/** Stereo music at 160 kb/s: transparent for a full stem, ~1.2 MB a minute (a WAV is ~10 MB). */
const STEREO_BITRATE = 160000;
/** Samples decoded per step when encoding a file: 5 s, a whole number of frames. */
const FILE_BLOCK = FRAME_SIZE * 250;

/** Reads `count` samples per channel from `from` (fewer, or none, past the end). */
type ReadBlock = (from: number, count: number) => Promise<Float32Array[]>;

/**
 * Encodes `totalSamples` samples of 48 kHz audio, read block by block, as an Ogg Opus file.
 * Only one block of PCM exists at a time; the output packets are all that accumulates.
 */
async function encodeBlocks(
  read: ReadBlock,
  totalSamples: number,
  options: { channels: ChannelCount; bitrate: number; blockSize: number; inputSampleRate: number },
): Promise<Uint8Array> {
  const { channels, blockSize } = options;
  const encoder = await createEncoder({
    sampleRate: OPUS_RATE,
    channels,
    application: Application.Audio,
    signal: Signal.Music,
    bitrate: options.bitrate,
    complexity: 10,
    vbr: true,
  });
  try {
    const preSkip = encoder.getLookahead();
    // The encoder's lookahead delays its output; feed enough trailing silence to flush the end.
    const frames = Math.ceil((totalSamples + preSkip) / FRAME_SIZE);
    const packets: Uint8Array[] = [];
    const frame = new Float32Array(FRAME_SIZE * channels); // interleaved
    let block: Float32Array[] = [];
    let blockStart = 0;
    for (let f = 0; f < frames; f++) {
      const from = f * FRAME_SIZE;
      if (from < totalSamples && from >= blockStart + (block[0]?.length ?? 0)) {
        blockStart = from - (from % blockSize);
        block = await read(blockStart, Math.min(blockSize, totalSamples - blockStart));
      }
      frame.fill(0);
      const offset = from - blockStart;
      const available = Math.max(0, Math.min(FRAME_SIZE, (block[0]?.length ?? 0) - offset));
      for (let c = 0; c < channels; c++) {
        const data = block[c] ?? block[0];
        for (let i = 0; i < available; i++) frame[i * channels + c] = data[offset + i];
      }
      packets.push(encoder.encodeFloat(frame).slice());
    }
    return writeOggOpus(packets, { channels, preSkip, inputSampleRate: options.inputSampleRate }, {
      totalSamples,
      samplesPerPacket: FRAME_SIZE,
      vendor: 'gigboy libopus',
    });
  } finally {
    encoder.free();
  }
}

/**
 * Encodes a recorded part (mono PCM at `sampleRate`) as an Ogg Opus file. Runs in a worker
 * (WebAssembly libopus, so it works on iOS 17, which has no WebCodecs audio).
 */
export async function encodeOggOpus(pcm: Float32Array, sampleRate: number): Promise<Uint8Array> {
  const audio = sampleRate === OPUS_RATE ? pcm : resampleRange(pcm, 0, 0, resampledLength(pcm.length, sampleRate, OPUS_RATE), sampleRate, OPUS_RATE);
  return encodeBlocks(async (from, count) => [audio.subarray(from, from + count)], audio.length, {
    channels: 1,
    bitrate: MONO_BITRATE,
    blockSize: Math.max(FRAME_SIZE, audio.length),
    inputSampleRate: sampleRate,
  });
}

/**
 * Encodes an imported stem file (in practice a WAV) as Ogg Opus: 160 kb/s stereo or 96 kb/s
 * mono, at 48 kHz like every Opus file. Streams the decode and resample, so a long WAV never sits
 * in memory as PCM. The result has the same length in seconds, to within one sample.
 */
export async function encodeStemFileAsOggOpus(source: ByteSource): Promise<Uint8Array> {
  const decoder = await openStreamDecoder(source);
  const { channels, sampleRate } = decoder.info;
  // Freeing the resampler frees the decoder inside it.
  const input = sampleRate === OPUS_RATE ? decoder : new ResampledDecoder(decoder, OPUS_RATE);
  try {
    if (channels > 2) throw new Error(`It has ${channels} channels; only mono and stereo stems are supported.`);
    const stereo = channels === 2;
    return await encodeBlocks((from, count) => input.decodeRange(from, count), input.info.totalSamples, {
      channels: stereo ? 2 : 1,
      bitrate: stereo ? STEREO_BITRATE : MONO_BITRATE,
      blockSize: FILE_BLOCK,
      inputSampleRate: sampleRate,
    });
  } finally {
    input.free();
  }
}
