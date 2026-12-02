/**
 * Encodes audio to Ogg Opus off the main thread: a recorded part (PCM) or an imported stem file.
 * A worker of its own, so the WebAssembly encoder only loads when someone saves a part or imports
 * WAV stems, not every time stems play.
 */
import { encodeOggOpus, encodeStemFileAsOggOpus } from './opusEncode';
import { blobSource } from './streamDecoder';

export type EncodeRequest =
  | { kind: 'pcm'; pcm: Float32Array; sampleRate: number }
  | { kind: 'file'; file: Blob };

export type EncodeResponse = { ok: true; bytes: Uint8Array } | { ok: false; message: string };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<EncodeRequest>) => void) | null;
  postMessage(message: EncodeResponse, transfer?: Transferable[]): void;
};

scope.onmessage = (event) => {
  const request = event.data;
  const encoded = request.kind === 'pcm'
    ? encodeOggOpus(request.pcm, request.sampleRate)
    : encodeStemFileAsOggOpus(blobSource(request.file));
  encoded.then(
    (bytes) => scope.postMessage({ ok: true, bytes }, [bytes.buffer]),
    (err: unknown) => scope.postMessage({ ok: false, message: err instanceof Error ? err.message : String(err) }),
  );
};
