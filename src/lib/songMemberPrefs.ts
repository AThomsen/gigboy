import { isDemoMode } from './demo/demoMode';
import * as demoStore from './demo/demoStore';

/**
 * Per-member song prefs, talking to `/api/bands/:bandId/songs/:songId/capo` and the batch
 * `/api/bands/:bandId/song-prefs` (see server/routes/songMemberPrefs.ts).
 *
 * Transpose is the band's (the song's `preferredTranspose`); the server still keeps members'
 * old personal transposes, but the app no longer reads them. A member's own capo is
 * personal: see src/lib/capo.ts for how it shapes the chords they see.
 */
const API_BASE = '/api';

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!response.ok) {
    let message = `Request failed with status ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // not JSON
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

/** This member's capo for the song, or null when they haven't chosen one. */
export async function loadMyCapo(bandId: string, songId: string): Promise<number | null> {
  if (isDemoMode) return demoStore.getSongCapo(bandId, songId);
  const data = await apiFetch<{ capo: number | null }>(`/bands/${bandId}/songs/${songId}/capo`);
  return data.capo;
}

export async function saveMyCapo(bandId: string, songId: string, capo: number): Promise<number> {
  if (isDemoMode) return demoStore.setSongCapo(bandId, songId, capo);
  const data = await apiFetch<{ capo: number }>(
    `/bands/${bandId}/songs/${songId}/capo`,
    { method: 'PUT', body: JSON.stringify({ capo }) },
  );
  return data.capo;
}

export async function clearMyCapo(bandId: string, songId: string): Promise<void> {
  if (isDemoMode) {
    demoStore.clearSongCapo(bandId, songId);
    return;
  }
  await apiFetch<{ capo: null }>(`/bands/${bandId}/songs/${songId}/capo`, { method: 'DELETE' });
}

/** The songs in a band where the current user chose their own capo, keyed by song id. */
export async function loadBandCapoPrefs(bandId: string): Promise<Record<string, number>> {
  if (isDemoMode) return demoStore.listBandCapoPrefs(bandId);
  const data = await apiFetch<{ capo?: Record<string, number> }>(`/bands/${bandId}/song-prefs`);
  return data.capo ?? {};
}
