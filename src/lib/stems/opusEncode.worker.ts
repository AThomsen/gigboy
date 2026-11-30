/**
 * Encodes a recorded part to Ogg Opus off the main thread. A worker of its own, so the WebAssembly
 * encoder only loads when someone saves a part, not every time stems play.
 */
import { encodeOggOpus } from './opusEncode';

export interface EncodeRequest {
  pcm: Float32Array;
  sampleRate: number;
}

export type EncodeResponse = { ok: true; bytes: Uint8Array } | { ok: false; message: string };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<EncodeRequest>) => void) | null;
  postMessage(message: EncodeResponse, transfer?: Transferable[]): void;
};

scope.onmessage = (event) => {
  encodeOggOpus(event.data.pcm, event.data.sampleRate).then(
    (bytes) => scope.postMessage({ ok: true, bytes }, [bytes.buffer]),
    (err: unknown) => scope.postMessage({ ok: false, message: err instanceof Error ? err.message : String(err) }),
  );
};
