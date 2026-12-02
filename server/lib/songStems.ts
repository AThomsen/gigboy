import multer from 'multer';
import type { songStems } from '../db/schema.js';
import { removeNullish } from './serialize.js';

/** Per-stem upload cap. A 5-minute stereo WAV is ~50MB; compressed stems are far smaller. */
export const STEM_MAX_SIZE_BYTES = 50 * 1024 * 1024;

/**
 * Formats the stem player decodes (src/lib/stems/streamDecoder.ts): MP3, WAV and Ogg Opus. The
 * app encodes imported WAVs to Opus before uploading; WAV stays accepted from older clients.
 */
export const STEM_ACCEPTED_MIME_TYPES = [
  'audio/mpeg',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/vnd.wave',
  'audio/ogg',
  'audio/opus',
];

/** Recorded parts are Ogg Opus, encoded in the browser (src/lib/stems/opusEncode.ts). */
export const RECORDED_STEM_MIME_TYPES = ['audio/ogg', 'audio/opus'];

/** Upload names are reserved from this prefix; the server names recorded parts `rec-<id>`. */
export const RECORDED_STEM_PREFIX = 'rec-';

export const STEM_LABEL_MAX_LENGTH = 80;
/** Bounds for the manual sync nudge of a recorded part. */
export const STEM_NUDGE_MAX_MS = 1000;

/** Stem keys are short slugs (`vocals`, `lead_vocals`, `click`) — they appear in URLs. */
export const STEM_NAME_RE = /^[a-z0-9_-]{1,40}$/;

/** Upper bound on stored waveform bars per stem; the client sends ~200. */
export const STEM_MAX_WAVEFORM_BARS = 1000;

type SongStemRow = typeof songStems.$inferSelect;

export const stemUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: STEM_MAX_SIZE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (!STEM_ACCEPTED_MIME_TYPES.includes(file.mimetype) && !RECORDED_STEM_MIME_TYPES.includes(file.mimetype)) {
      cb(new Error('INVALID_FILE_TYPE'));
      return;
    }
    cb(null, true);
  },
});

/** Parses the `waveformBars` multipart field (a JSON array) into bars clamped to 0..1, or null. */
export function parseWaveformBars(raw: unknown): number[] | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const bars = parsed
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
      .slice(0, STEM_MAX_WAVEFORM_BARS)
      .map((v) => Math.min(1, Math.max(0, v)));
    return bars.length ? bars : null;
  } catch {
    return null;
  }
}

/** Maps a DB row to the wire shape `SongStem` (src/lib/songStems.ts) expects. */
/** Current name/avatar of a stem's uploader (looked up, not stored on the stem). */
export interface StemUploader {
  displayName: string;
  avatar: string | null;
}

export function songStemToApi(row: SongStemRow, urlBase: string, uploader?: StemUploader) {
  return removeNullish({
    id: row.id,
    name: row.name,
    // Downloads are cached as immutable; replacing a stem keeps its id, so the URL carries a version.
    downloadUrl: `${urlBase}/${row.id}/download?v=${row.createdAt.getTime()}`,
    durationMs: row.durationMs,
    sizeBytes: row.sizeBytes,
    mimeType: row.mimeType,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
    waveformBars: Array.isArray(row.waveformBars) && row.waveformBars.length ? row.waveformBars : undefined,
    kind: row.kind,
    visibility: row.visibility,
    label: row.label,
    startMs: row.startMs,
    nudgeMs: row.nudgeMs,
    recordTranspose: row.recordTranspose,
    recordSpeed: row.recordSpeed,
    gainDb: row.gainDb,
    effects: row.effects ?? undefined,
    uploader: row.uploaderUserId
      ? removeNullish({ id: row.uploaderUserId, displayName: uploader?.displayName, avatar: uploader?.avatar })
      : undefined,
  });
}

/** Clamps a recorded part's effects to their ranges; all off (or invalid) becomes null. */
const STEM_EFFECT_AMOUNTS = ['gate', 'deEsser', 'compressor', 'doubler', 'echo', 'reverb'] as const;

/** A recorded part's effects (see src/lib/stems/stemEffects.ts): amounts 0–1, tone −1–1. */
export type StemEffects = { popFilter?: boolean; tone?: number } & Partial<Record<(typeof STEM_EFFECT_AMOUNTS)[number], number>>;

export function parseStemEffects(raw: unknown): StemEffects | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const amount = (v: unknown, min = 0) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(1, Math.max(min, v)) * 100) / 100 : 0);
  const effects: StemEffects = { popFilter: value.popFilter === true, tone: amount(value.tone, -1) };
  for (const key of STEM_EFFECT_AMOUNTS) effects[key] = amount(value[key]);
  return effects.popFilter || effects.tone !== 0 || STEM_EFFECT_AMOUNTS.some((key) => (effects[key] ?? 0) > 0) ? effects : null;
}

/** Trims a free-text label; empty becomes null. */
export function parseStemLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const label = raw.trim().slice(0, STEM_LABEL_MAX_LENGTH);
  return label || null;
}

export function parseStemVisibility(raw: unknown): 'band' | 'private' | null {
  return raw === 'band' || raw === 'private' ? raw : null;
}

/** A finite number clamped to [min, max], or `fallback` when missing/invalid. */
export function parseClampedNumber(raw: unknown, min: number, max: number, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
