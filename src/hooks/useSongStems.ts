import { useCallback, useEffect, useState } from 'react';
import {
  deleteAllSongStems,
  deleteSongStem,
  loadSongStems,
  updateRecordedStem,
  uploadRecordedStem,
  replaceRecordedStemAudio,
  uploadSongStem,
  type RecordedAudioMeta,
  type RecordedStemMeta,
  type RecordedStemPatch,
  type SongStem,
} from '../lib/songStems';
import { collectStems, stemLengthsDiffer, type ImportedStem } from '../lib/stemImport';
import { pickSampleRate } from '../lib/stemPlayer';
import { pruneCachedStems } from '../lib/stems/stemCache';
import { encodeStemFileInWorker } from '../lib/stems/opusEncodeClient';
import { StemDecoderClient } from '../lib/stems/stemDecoderProtocol';
import type { StreamInfo } from '../lib/stems/streamDecoder';

/** Bars stored per stem — enough for a full-width card on a tablet. */
export const STEM_WAVEFORM_BARS = 200;

export interface StemImportProgress {
  phase: 'reading' | 'preparing' | 'encoding' | 'uploading';
  done: number;
  total: number;
}

export interface StemImportResult {
  imported: number;
  /** File names that couldn't be decoded or uploaded. */
  failed: string[];
  cancelled?: boolean;
}

interface Params {
  bandId: string;
  /** Empty disables loading (e.g. signed out). */
  songId: string;
}

interface PreparedStem {
  stem: ImportedStem;
  format: StreamInfo['format'];
  sampleRate: number;
  durationMs: number;
  waveformBars: number[];
}

/**
 * Decodes one stem with the player's own decoder (streamed, so even a long WAV never sits in
 * memory as PCM) for its sample rate, length and waveform. A stem that prepares will play.
 */
async function prepareStem(client: StemDecoderClient, stem: ImportedStem): Promise<PreparedStem> {
  const { info, peaks } = await client.analyze(await stem.getFile(), STEM_WAVEFORM_BARS);
  return {
    stem,
    format: info.format,
    sampleRate: info.sampleRate,
    durationMs: Math.round((info.totalSamples / info.sampleRate) * 1000),
    // Not normalised per file, so a quiet stem looks quiet next to the loud ones.
    waveformBars: peaks.map((v) => Math.round(v * 1000) / 1000),
  };
}

/**
 * The file to upload for a prepared stem. A WAV is encoded to Ogg Opus (160 kb/s stereo, which is
 * transparent, at about a tenth of the size); MP3 and Opus files are uploaded as they are.
 */
async function fileToUpload(item: PreparedStem): Promise<File> {
  const file = await item.stem.getFile();
  if (item.format !== 'wav') return file;
  const bytes = await encodeStemFileInWorker(file, item.stem.fileName);
  const name = `${item.stem.fileName.replace(/\.[^.]*$/, '')}.opus`;
  return new File([bytes as BlobPart], name, { type: 'audio/ogg' });
}

function stemsPath(bandId: string, songId: string): string {
  return `/api/bands/${bandId}/songs/${songId}/stems`;
}

export function useSongStems({ bandId, songId }: Params) {
  const [stems, setStems] = useState<SongStem[]>([]);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<StemImportProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!songId || !bandId) {
      setStems([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    loadSongStems(bandId, songId)
      .then((list) => { if (!cancelled) setStems(list); })
      .catch((err) => console.error('Failed to load stems', err))
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [bandId, songId]);

  // Forget cached files of stems that were replaced or removed (here or on another device).
  useEffect(() => {
    if (!songId || !bandId || loading) return;
    void pruneCachedStems(stemsPath(bandId, songId), stems.map((s) => s.downloadUrl));
  }, [bandId, songId, stems, loading]);

  /**
   * Imports a stem ZIP or audio files: decodes each stem (one at a time) for its length and
   * waveform, asks `confirmLengthMismatch` when the lengths don't line up, then encodes WAVs to
   * Opus and uploads one stem per request. Stems with the same name are replaced; others are kept.
   */
  const importStems = useCallback(
    async (files: File[], confirmLengthMismatch: (spreadSeconds: number) => Promise<boolean>): Promise<StemImportResult> => {
      setError(null);
      const failed: string[] = [];
      try {
        setProgress({ phase: 'reading', done: 0, total: files.length });
        const collected = await collectStems(files);
        if (collected.length === 0) {
          setError('No audio files found. Pick a stem ZIP or MP3, WAV or Opus files.');
          return { imported: 0, failed };
        }

        let prepared: PreparedStem[] = [];
        const client = new StemDecoderClient();
        try {
          for (const [index, stem] of collected.entries()) {
            setProgress({ phase: 'preparing', done: index, total: collected.length });
            try {
              prepared.push(await prepareStem(client, stem));
            } catch (err) {
              console.error(`Failed to decode stem ${stem.fileName}`, err);
              failed.push(stem.fileName);
            }
          }
        } finally {
          client.dispose();
        }

        // Stems only stay sample-locked at one shared sample rate. Opus stems (and WAVs, which are
        // stored as Opus) are resampled to it when they play, so only MP3s have to agree.
        const fixedRate = prepared.filter((p) => p.format === 'mp3');
        const rate = pickSampleRate(fixedRate.map((p) => p.sampleRate));
        const offRate = fixedRate.filter((p) => p.sampleRate !== rate);
        if (offRate.length > 0) {
          failed.push(...offRate.map((p) => p.stem.fileName));
          setError(`Skipped ${offRate.map((p) => p.stem.fileName).join(', ')}: not at ${rate} Hz like the other stems.`);
          prepared = prepared.filter((p) => !offRate.includes(p));
        }

        const durations = prepared.map((p) => p.durationMs);
        if (stemLengthsDiffer(durations)) {
          const spread = (Math.max(...durations) - Math.min(...durations)) / 1000;
          if (!(await confirmLengthMismatch(spread))) return { imported: 0, failed, cancelled: true };
        }

        let imported = 0;
        for (const [index, item] of prepared.entries()) {
          try {
            setProgress({ phase: item.format === 'wav' ? 'encoding' : 'uploading', done: index, total: prepared.length });
            const file = await fileToUpload(item);
            setProgress({ phase: 'uploading', done: index, total: prepared.length });
            const saved = await uploadSongStem(bandId, songId, item.stem.name, file, {
              durationMs: item.durationMs,
              waveformBars: item.waveformBars,
              sortOrder: item.stem.sortOrder,
            });
            imported += 1;
            setStems((prev) =>
              [...prev.filter((s) => s.name !== saved.name), saved]
                .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
            );
          } catch (err) {
            console.error(`Failed to encode or upload stem ${item.stem.fileName}`, err);
            failed.push(item.stem.fileName);
            const message = err instanceof Error ? err.message : 'Upload failed';
            setError(message);
            // Quota exhausted: the remaining stems would fail the same way.
            if (/quota/i.test(message)) {
              failed.push(...prepared.slice(index + 1).map((p) => p.stem.fileName));
              break;
            }
          }
        }
        return { imported, failed };
      } catch (err) {
        console.error('Stem import failed', err);
        setError(err instanceof Error ? err.message : 'Import failed');
        return { imported: 0, failed };
      } finally {
        setProgress(null);
      }
    },
    [bandId, songId],
  );

  const deleteStem = useCallback(
    async (stem: SongStem) => {
      try {
        await deleteSongStem(bandId, songId, stem);
        setStems((prev) => prev.filter((s) => s.id !== stem.id));
      } catch (err) {
        console.error('Failed to delete stem', err);
        setError(err instanceof Error ? err.message : 'Failed to delete stem');
      }
    },
    [bandId, songId],
  );

  const deleteAllStems = useCallback(async () => {
    try {
      await deleteAllSongStems(bandId, songId);
      setStems([]);
    } catch (err) {
      console.error('Failed to delete stems', err);
      setError(err instanceof Error ? err.message : 'Failed to delete stems');
    }
  }, [bandId, songId]);

  /** Saves a recorded part; throws so the recorder can keep the take on failure. */
  const saveRecordedStem = useCallback(
    async (blob: Blob, meta: RecordedStemMeta): Promise<SongStem> => {
      setError(null);
      const saved = await uploadRecordedStem(bandId, songId, blob, meta);
      setStems((prev) => [...prev, saved]);
      return saved;
    },
    [bandId, songId],
  );

  /** Replaces a recorded part's audio; throws so the recorder can keep the take on failure. */
  const replaceStemAudio = useCallback(
    async (stem: SongStem, blob: Blob, meta: RecordedAudioMeta): Promise<SongStem> => {
      setError(null);
      const saved = await replaceRecordedStemAudio(bandId, songId, stem, blob, meta);
      setStems((prev) => prev.map((s) => (s.id === stem.id ? saved : s)));
      return saved;
    },
    [bandId, songId],
  );

  /** Owner-only metadata change; the audio URL (and so the cached file) stays the same. */
  const updateStem = useCallback(
    async (stem: SongStem, patch: RecordedStemPatch) => {
      // `effects: null` (all off) is how the server says "none"; locally that's no effects.
      const { effects, ...rest } = patch;
      const local: Partial<SongStem> = 'effects' in patch ? { ...rest, effects: effects ?? undefined } : rest;
      setStems((prev) => prev.map((s) => (s.id === stem.id ? { ...s, ...local } : s)));
      try {
        const saved = await updateRecordedStem(bandId, songId, stem, patch);
        setStems((prev) => prev.map((s) => (s.id === stem.id ? saved : s)));
      } catch (err) {
        console.error('Failed to update stem', err);
        setStems((prev) => prev.map((s) => (s.id === stem.id ? stem : s)));
        setError(err instanceof Error ? err.message : 'Failed to update stem');
      }
    },
    [bandId, songId],
  );

  return { stems, loading, progress, error, importStems, deleteStem, deleteAllStems, saveRecordedStem, replaceStemAudio, updateStem };
}

export type SongStemsState = ReturnType<typeof useSongStems>;
