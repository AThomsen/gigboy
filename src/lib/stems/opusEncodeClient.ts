import type { EncodeRequest, EncodeResponse } from './opusEncode.worker';

/** Encodes mono PCM as Ogg Opus in a one-off worker. The PCM buffer is transferred. */
export function encodeOpusInWorker(pcm: Float32Array, sampleRate: number): Promise<Uint8Array> {
  const worker = new Worker(new URL('./opusEncode.worker.ts', import.meta.url), { type: 'module' });
  return new Promise<Uint8Array>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<EncodeResponse>) => {
      if (event.data.ok) resolve(event.data.bytes);
      else reject(new Error(`Couldn't encode the part: ${event.data.message}`));
    };
    worker.onerror = (event) => reject(new Error(event.message || 'The Opus encoder failed to start.'));
    worker.postMessage({ pcm, sampleRate } satisfies EncodeRequest, [pcm.buffer]);
  }).finally(() => worker.terminate());
}
