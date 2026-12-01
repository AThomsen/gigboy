import { useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { StemPlayer } from '../lib/stemPlayer';

/** Zoomed in this far (seconds in view) or more, lanes show waveform detail decoded from the audio. */
export const DETAIL_MAX_VIEW_SECONDS = 30;

export interface DetailLane {
  /** Player stem id. */
  id: string;
  /** Changes when the lane's audio does (a new file, a new take), so stale detail isn't shown. */
  version: string;
}

export interface DetailChunk {
  /** Song seconds where the chunk starts. */
  start: number;
  peaks: Float32Array;
}

/**
 * Waveform detail for the lanes in view: decoded chunk by chunk (one at a time, behind playback)
 * when the view is zoomed in to DETAIL_MAX_VIEW_SECONDS or less, and kept while the player lives.
 */
export function useWaveDetail(
  playerRef: MutableRefObject<StemPlayer | null>,
  lanes: DetailLane[],
  view: { start: number; end: number },
  enabled: boolean,
): (id: string) => DetailChunk[] {
  const [, setRevision] = useState(0);
  const cache = useRef<{ player: StemPlayer | null; byLane: Map<string, Map<number, Float32Array | null>> }>({ player: null, byLane: new Map() });
  const laneKey = lanes.map((l) => `${l.id}@${l.version}`).join('|');

  useEffect(() => {
    const player = playerRef.current;
    if (!enabled || !player) return;
    if (cache.current.player !== player) cache.current = { player, byLane: new Map() };
    // Wait for the view to settle (a zoom or pan in steps) before decoding anything.
    const timer = setTimeout(() => {
      for (const lane of lanes) {
        const span = player.stemSpan(lane.id);
        if (!span) continue;
        const key = `${lane.id}@${lane.version}`;
        let chunks = cache.current.byLane.get(key);
        if (!chunks) cache.current.byLane.set(key, (chunks = new Map()));
        const size = player.chunkSeconds;
        const last = Math.ceil(span.seconds / size) - 1;
        const from = Math.max(0, Math.floor((view.start - span.startSeconds) / size));
        const to = Math.min(last, Math.floor((view.end - span.startSeconds) / size));
        for (let k = from; k <= to; k++) {
          if (chunks.has(k)) continue;
          chunks.set(k, null);
          const lanesChunks = chunks;
          void player.chunkPeaks(lane.id, k).then((peaks) => {
            if (cache.current.player !== player) return;
            if (peaks) lanesChunks.set(k, peaks);
            else lanesChunks.delete(k);
            // Even after the view moved on: the chunk is cached and may still be in view.
            setRevision((r) => r + 1);
          });
        }
      }
    }, 150);
    return () => clearTimeout(timer);
    // lanes is captured through laneKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, view.start, view.end, laneKey, playerRef]);

  return (id: string) => {
    const player = playerRef.current;
    if (!enabled || !player || cache.current.player !== player) return [];
    const lane = lanes.find((l) => l.id === id);
    const chunks = lane && cache.current.byLane.get(`${lane.id}@${lane.version}`);
    const span = player.stemSpan(id);
    if (!chunks || !span) return [];
    const result: DetailChunk[] = [];
    for (const [k, peaks] of chunks) {
      if (!peaks) continue;
      const start = span.startSeconds + k * player.chunkSeconds;
      if (start > view.end || start + player.chunkSeconds < view.start) continue;
      result.push({ start, peaks });
    }
    return result;
  };
}
