import { isDemoMode } from './demo/demoMode';
import * as demoStore from './demo/demoStore';
import type { StemEffectSettings } from './stems/stemEffects';

/** One stem of a song: a time-aligned audio file played in the multitrack player. */
export interface SongStem {
  id: string;
  /** Stem key, e.g. `vocals`, `drums`, `click`. */
  name: string;
  downloadUrl: string;
  durationMs: number;
  sizeBytes: number;
  mimeType: string;
  sortOrder: number;
  createdAt: string;
  waveformBars?: number[];
  /** `upload` (imported from a separator) or `recording` (a member's own part). Missing = upload. */
  kind?: StemKind;
  /** `private` parts are only listed for their owner. Missing = band. */
  visibility?: StemVisibility;
  /** Free-text title of a recorded part. */
  label?: string;
  /** Song position (ms) where the audio starts. */
  startMs?: number;
  /** Owner's sync correction (ms) on top of `startMs`. */
  nudgeMs?: number;
  /** Stem transpose (semitones) the part was recorded at. */
  recordTranspose?: number;
  /** Player speed (%) while recording; the stored audio is already at 100 %. */
  recordSpeed?: number;
  /** Playback gain (dB) that normalizes the part. */
  gainDb?: number;
  /** Effects the owner set on a recorded part; everyone hears them. */
  effects?: StemEffectSettings;
  uploader?: { id: string; displayName?: string; avatar?: string };
}

export type StemKind = 'upload' | 'recording';
export type StemVisibility = 'band' | 'private';

export interface RecordedStemMeta {
  label: string;
  visibility: StemVisibility;
  startMs: number;
  nudgeMs: number;
  durationMs: number;
  recordTranspose: number;
  recordSpeed: number;
  gainDb: number;
  waveformBars: number[];
}

/** New audio for a recorded part, where it now starts, and its level and waveform. */
export type RecordedAudioMeta = Pick<RecordedStemMeta, 'startMs' | 'nudgeMs' | 'durationMs' | 'gainDb' | 'waveformBars'>;

export type RecordedStemPatch = Partial<Pick<SongStem, 'label' | 'visibility' | 'nudgeMs' | 'gainDb'>> & { effects?: StemEffectSettings | null };

export function isRecordedStem(stem: SongStem): boolean {
  return stem.kind === 'recording';
}

/** Where a stem's audio starts in the song, in seconds (recorded parts rarely start at 0). */
export function stemStartSeconds(stem: SongStem): number {
  return Math.max(0, ((stem.startMs ?? 0) + (stem.nudgeMs ?? 0)) / 1000);
}

/** Whether recording song seconds [from, to) into a part re-records some of it, or only adds to it. */
export function sectionOverlapsPart(stem: SongStem, from: number, to: number): boolean {
  const start = stemStartSeconds(stem);
  return from < start + stem.durationMs / 1000 && to > start;
}

export interface StemUploadMeta {
  durationMs: number;
  waveformBars?: number[];
  sortOrder: number;
}

/**
 * Song stems, talking to `/api/bands/:bandId/songs/:songId/stems`
 * (see server/routes/songStems.ts).
 */
function stemsUrl(bandId: string, songId: string): string {
  return `/api/bands/${bandId}/songs/${songId}/stems`;
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, credentials: 'include' });
  if (!response.ok) {
    let message = `Request failed with status ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // Response wasn't JSON (e.g. a proxy's 413 page); fall back to the generic message.
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export async function loadSongStems(bandId: string, songId: string): Promise<SongStem[]> {
  if (isDemoMode) return demoStore.delay(demoStore.listStems(bandId, songId));
  const data = await apiFetch<{ stems: SongStem[] }>(stemsUrl(bandId, songId));
  return data.stems ?? [];
}

/** Uploads (or replaces) one stem by name. */
export async function uploadSongStem(
  bandId: string,
  songId: string,
  name: string,
  file: File,
  meta: StemUploadMeta,
): Promise<SongStem> {
  if (isDemoMode) return demoStore.delay(demoStore.putStem(bandId, songId, name, file, meta));
  const formData = new FormData();
  formData.append('durationMs', String(Math.round(meta.durationMs)));
  formData.append('sortOrder', String(meta.sortOrder));
  if (meta.waveformBars?.length) formData.append('waveformBars', JSON.stringify(meta.waveformBars));
  formData.append('file', file, file.name);
  const data = await apiFetch<{ stem: SongStem }>(`${stemsUrl(bandId, songId)}/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: formData,
  });
  return data.stem;
}

export async function deleteSongStem(bandId: string, songId: string, stem: SongStem): Promise<void> {
  if (isDemoMode) {
    await demoStore.delay(demoStore.removeStem(bandId, songId, stem.id));
    return;
  }
  await apiFetch(`${stemsUrl(bandId, songId)}/${stem.id}`, { method: 'DELETE' });
}

export async function deleteAllSongStems(bandId: string, songId: string): Promise<void> {
  if (isDemoMode) {
    await demoStore.delay(demoStore.removeAllStems(bandId, songId));
    return;
  }
  await apiFetch(stemsUrl(bandId, songId), { method: 'DELETE' });
}

/** Saves a member's recorded part (an Ogg Opus blob). The server names it. */
export async function uploadRecordedStem(
  bandId: string,
  songId: string,
  blob: Blob,
  meta: RecordedStemMeta,
): Promise<SongStem> {
  if (isDemoMode) return demoStore.delay(demoStore.addRecordedStem(bandId, songId, blob, meta));
  const formData = new FormData();
  formData.append('label', meta.label);
  formData.append('visibility', meta.visibility);
  formData.append('startMs', String(meta.startMs));
  formData.append('nudgeMs', String(meta.nudgeMs));
  formData.append('durationMs', String(Math.round(meta.durationMs)));
  formData.append('recordTranspose', String(meta.recordTranspose));
  formData.append('recordSpeed', String(meta.recordSpeed));
  formData.append('gainDb', String(meta.gainDb));
  if (meta.waveformBars.length) formData.append('waveformBars', JSON.stringify(meta.waveformBars));
  formData.append('file', new File([blob], 'part.opus', { type: 'audio/ogg' }));
  const data = await apiFetch<{ stem: SongStem }>(`${stemsUrl(bandId, songId)}/recordings`, {
    method: 'POST',
    body: formData,
  });
  return data.stem;
}

/** Owner-only: replaces a recorded part's audio (a section recorded again). */
export async function replaceRecordedStemAudio(
  bandId: string,
  songId: string,
  stem: SongStem,
  blob: Blob,
  meta: RecordedAudioMeta,
): Promise<SongStem> {
  if (isDemoMode) return demoStore.delay(demoStore.replaceRecordedStemAudio(bandId, songId, stem.id, blob, meta));
  const formData = new FormData();
  formData.append('startMs', String(meta.startMs));
  formData.append('nudgeMs', String(meta.nudgeMs));
  formData.append('durationMs', String(Math.round(meta.durationMs)));
  formData.append('gainDb', String(meta.gainDb));
  if (meta.waveformBars.length) formData.append('waveformBars', JSON.stringify(meta.waveformBars));
  formData.append('file', new File([blob], 'part.opus', { type: 'audio/ogg' }));
  const data = await apiFetch<{ stem: SongStem }>(`${stemsUrl(bandId, songId)}/${stem.id}/audio`, {
    method: 'PUT',
    body: formData,
  });
  return data.stem;
}

/** Owner-only: rename, re-nudge or share/unshare a recorded part. */
export async function updateRecordedStem(
  bandId: string,
  songId: string,
  stem: SongStem,
  patch: RecordedStemPatch,
): Promise<SongStem> {
  if (isDemoMode) return demoStore.delay(demoStore.updateStem(bandId, songId, stem.id, patch));
  const data = await apiFetch<{ stem: SongStem }>(`${stemsUrl(bandId, songId)}/${stem.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return data.stem;
}
