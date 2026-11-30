/**
 * Minimal Ogg Opus container (RFC 7845) for recorded parts: a writer for the packets our encoder
 * makes (opusEncode.ts) and a reader that turns a file back into packets with their sample
 * positions, so the stream decoder can seek to any sample. Only what a single logical stream needs.
 */

const OPUS_RATE = 48000;

/** Ogg's CRC-32 (polynomial 0x04c11db7, no reflection, init 0). */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  return crc;
}

export interface OpusHead {
  channels: number;
  /** Samples (at 48 kHz) to drop from the start of the decoded stream: the encoder's lookahead. */
  preSkip: number;
  /** Rate of the audio before encoding, informational only. */
  inputSampleRate: number;
}

function opusHeadPacket(head: OpusHead): Uint8Array {
  const bytes = new Uint8Array(19);
  bytes.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]); // "OpusHead"
  const view = new DataView(bytes.buffer);
  bytes[8] = 1; // version
  bytes[9] = head.channels;
  view.setUint16(10, head.preSkip, true);
  view.setUint32(12, head.inputSampleRate, true);
  view.setInt16(16, 0, true); // output gain
  bytes[18] = 0; // channel mapping family 0: mono or stereo
  return bytes;
}

function opusTagsPacket(vendor: string): Uint8Array {
  const vendorBytes = new TextEncoder().encode(vendor);
  const bytes = new Uint8Array(8 + 4 + vendorBytes.length + 4);
  bytes.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73]); // "OpusTags"
  const view = new DataView(bytes.buffer);
  view.setUint32(8, vendorBytes.length, true);
  bytes.set(vendorBytes, 12);
  view.setUint32(12 + vendorBytes.length, 0, true); // no user comments
  return bytes;
}

function oggPage(packets: Uint8Array[], options: { granule: number; serial: number; sequence: number; flags: number }): Uint8Array {
  const lacing: number[] = [];
  for (const packet of packets) {
    let size = packet.length;
    while (size >= 255) {
      lacing.push(255);
      size -= 255;
    }
    lacing.push(size); // a packet of exactly n·255 bytes ends with a 0
  }
  const bodySize = packets.reduce((sum, p) => sum + p.length, 0);
  const page = new Uint8Array(27 + lacing.length + bodySize);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53]); // "OggS"
  page[4] = 0; // version
  page[5] = options.flags;
  // Granule positions stay far below 2^53 (that's ~5900 years at 48 kHz).
  view.setUint32(6, options.granule % 0x100000000, true);
  view.setUint32(10, Math.floor(options.granule / 0x100000000), true);
  view.setUint32(14, options.serial, true);
  view.setUint32(18, options.sequence, true);
  page[26] = lacing.length;
  page.set(lacing, 27);
  let offset = 27 + lacing.length;
  for (const packet of packets) {
    page.set(packet, offset);
    offset += packet.length;
  }
  view.setUint32(22, crc32(page), true);
  return page;
}

/** Segments a page may hold (the lacing count is one byte). */
const MAX_SEGMENTS = 255;

/**
 * Writes Opus packets into an Ogg Opus file. `totalSamples` is the real length of the audio at
 * 48 kHz (without pre-skip), so the last page's granule trims the padding of the final frame.
 */
export function writeOggOpus(
  packets: Uint8Array[],
  head: OpusHead,
  options: { totalSamples: number; samplesPerPacket: number; packetsPerPage?: number; vendor?: string; serial?: number },
): Uint8Array {
  const serial = options.serial ?? 0x6769_6762; // "gigb"
  const perPage = options.packetsPerPage ?? 50; // ~1 s of 20 ms packets: cheap seeking, small overhead
  const pages: Uint8Array[] = [];
  let sequence = 0;
  pages.push(oggPage([opusHeadPacket(head)], { granule: 0, serial, sequence: sequence++, flags: 0x02 }));
  pages.push(oggPage([opusTagsPacket(options.vendor ?? 'gigboy')], { granule: 0, serial, sequence: sequence++, flags: 0 }));

  const finalGranule = head.preSkip + options.totalSamples;
  let granule = 0;
  let i = 0;
  while (i < packets.length || pages.length === 2) {
    const batch: Uint8Array[] = [];
    let segments = 0;
    while (i < packets.length && batch.length < perPage) {
      const needed = Math.floor(packets[i].length / 255) + 1;
      if (segments + needed > MAX_SEGMENTS) break;
      segments += needed;
      batch.push(packets[i]);
      i += 1;
    }
    granule += batch.length * options.samplesPerPacket;
    const last = i >= packets.length;
    pages.push(
      oggPage(batch, {
        granule: last ? Math.min(granule, finalGranule) : granule,
        serial,
        sequence: sequence++,
        flags: last ? 0x04 : 0,
      }),
    );
    if (last) break;
  }

  const out = new Uint8Array(pages.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const page of pages) {
    out.set(page, offset);
    offset += page.length;
  }
  return out;
}

/** Samples (at 48 kHz) one Opus packet decodes to, from its TOC byte (RFC 6716 §3.1). */
export function opusPacketSamples(packet: Uint8Array): number {
  if (packet.length === 0) return 0;
  const toc = packet[0];
  const config = toc >> 3;
  let frameSize: number; // in 48 kHz samples
  if (config < 12) frameSize = [480, 960, 1920, 2880][config & 3]; // SILK: 10/20/40/60 ms
  else if (config < 16) frameSize = [480, 960][config & 1]; // Hybrid: 10/20 ms
  else frameSize = [120, 240, 480, 960][config & 3]; // CELT: 2.5/5/10/20 ms
  const code = toc & 3;
  const frames = code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 0x3f : 2;
  return frameSize * frames;
}

export interface OggOpusFile {
  head: OpusHead;
  packets: Uint8Array[];
  /** First raw sample (48 kHz, before pre-skip) of each packet. */
  packetStarts: number[];
  /** Playable samples at 48 kHz: pre-skip and end padding removed. */
  totalSamples: number;
}

/** Reads an Ogg Opus file into packets with their sample positions. */
export function readOggOpus(bytes: Uint8Array): OggOpusFile {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packets: Uint8Array[] = [];
  let partial: Uint8Array[] = [];
  let lastGranule = -1;
  let offset = 0;
  let serial: number | null = null;
  while (offset + 27 <= bytes.length) {
    if (bytes[offset] !== 0x4f || bytes[offset + 1] !== 0x67 || bytes[offset + 2] !== 0x67 || bytes[offset + 3] !== 0x53) {
      throw new Error('Not an Ogg file (or a damaged one).');
    }
    const pageSerial = view.getUint32(offset + 14, true);
    serial ??= pageSerial;
    const granuleLow = view.getUint32(offset + 6, true);
    const granuleHigh = view.getInt32(offset + 10, true);
    const segments = bytes[offset + 26];
    const lacing = bytes.subarray(offset + 27, offset + 27 + segments);
    let body = offset + 27 + segments;
    const pageEnd = body + lacing.reduce((sum, v) => sum + v, 0);
    if (pageEnd > bytes.length) break; // truncated last page: keep what's complete
    if (pageSerial === serial) {
      let start = body;
      for (let s = 0; s < segments; s++) {
        body += lacing[s];
        if (lacing[s] < 255) {
          partial.push(bytes.subarray(start, body));
          const packet = partial.length === 1 ? partial[0] : concat(partial);
          packets.push(packet);
          partial = [];
          start = body;
        } else if (s === segments - 1) {
          partial.push(bytes.subarray(start, body)); // continues on the next page
        }
      }
      if (!(granuleLow === 0xffffffff && granuleHigh === -1)) lastGranule = granuleHigh * 0x100000000 + granuleLow;
    }
    offset = pageEnd;
  }

  const headPacket = packets.shift();
  if (!headPacket || String.fromCharCode(...headPacket.subarray(0, 8)) !== 'OpusHead') throw new Error('Not an Ogg Opus file.');
  const headView = new DataView(headPacket.buffer, headPacket.byteOffset, headPacket.byteLength);
  const head: OpusHead = {
    channels: headPacket[9],
    preSkip: headView.getUint16(10, true),
    inputSampleRate: headView.getUint32(12, true),
  };
  if (headPacket[18] !== 0) throw new Error('Only mono and stereo Opus files are supported.');
  const tags = packets.shift();
  if (!tags || String.fromCharCode(...tags.subarray(0, 8)) !== 'OpusTags') throw new Error('Opus file has no tags header.');

  const packetStarts: number[] = [];
  let raw = 0;
  for (const packet of packets) {
    packetStarts.push(raw);
    raw += opusPacketSamples(packet);
  }
  const end = lastGranule >= 0 ? Math.min(lastGranule, raw) : raw;
  return { head, packets, packetStarts, totalSamples: Math.max(0, end - head.preSkip) };
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export { OPUS_RATE };
