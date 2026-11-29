import { useCallback, useEffect, useRef, useState } from 'react';
import { clearMyCapo, loadMyCapo, saveMyCapo } from '../lib/songMemberPrefs';

/**
 * The capo this member chose for a song (null = none chosen, use the default for their
 * instrument; see src/lib/capo.ts). `choose` updates it at once and saves it in the
 * background; choosing the default clears the choice so the default keeps applying.
 */
export function useSongCapo(bandId: string, songId: string, enabled: boolean) {
  const [chosen, setChosen] = useState<number | null>(null);
  // Set once the member taps the capo, so a load still in flight can't undo their tap.
  const touchedRef = useRef(false);

  useEffect(() => {
    setChosen(null);
    touchedRef.current = false;
    if (!enabled) return;
    let cancelled = false;
    loadMyCapo(bandId, songId)
      .then((value) => { if (!cancelled && !touchedRef.current) setChosen(value); })
      .catch(() => { /* keep the default */ });
    return () => { cancelled = true; };
  }, [bandId, songId, enabled]);

  const choose = useCallback(
    async (capo: number, defaultCapo: number) => {
      const next = capo === defaultCapo ? null : capo;
      touchedRef.current = true;
      setChosen(next);
      if (!enabled) return;
      if (next === null) await clearMyCapo(bandId, songId);
      else await saveMyCapo(bandId, songId, next);
    },
    [bandId, songId, enabled],
  );

  return { chosen, choose };
}
