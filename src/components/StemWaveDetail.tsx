import { useMemo } from 'react';
import { PEAKS_PER_SECOND } from '../lib/stemPlayer';
import type { DetailChunk } from '../hooks/useWaveDetail';

/**
 * One chunk of waveform detail, placed on the song timeline. Recorded parts (`linear`) are drawn
 * like their bars; mastered stems on a dB scale, which shows a loud mix's shape better.
 */
export function DetailWave({ chunk, duration, linear }: { chunk: DetailChunk; duration: number; linear: boolean }) {
  const { peaks } = chunk;
  const d = useMemo(() => {
    let path = '';
    for (let i = 0; i < peaks.length; i++) {
      const p = peaks[i];
      const v = linear ? p : p > 0 ? (20 * Math.log10(p) + 48) / 48 : 0;
      const h = Math.max(0.02, Math.min(1, v)) * 48;
      path += `M${i} ${(50 - h).toFixed(1)}h1v${(h * 2).toFixed(1)}h-1z`;
    }
    return path;
  }, [peaks, linear]);
  if (duration <= 0) return null;
  const seconds = peaks.length / PEAKS_PER_SECOND;
  return (
    <svg
      className="stems-waveform-svg stems-waveform-detail"
      viewBox={`0 0 ${Math.max(1, peaks.length)} 100`}
      preserveAspectRatio="none"
      aria-hidden="true"
      style={{ left: `${(chunk.start / duration) * 100}%`, width: `${(seconds / duration) * 100}%` }}
    >
      <path d={d} />
    </svg>
  );
}
