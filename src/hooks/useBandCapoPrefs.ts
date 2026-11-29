import { useEffect, useState } from 'react';
import { loadBandCapoPrefs } from '../lib/songMemberPrefs';

/**
 * The capo the current user chose for each song in a band, keyed by song id (songs without
 * a choice are left out). Loaded once per band; empty object until it resolves (and on failure).
 */
export function useBandCapoPrefs(bandId: string | null | undefined): Record<string, number> {
  const [prefs, setPrefs] = useState<Record<string, number>>({});

  useEffect(() => {
    if (!bandId) {
      setPrefs({});
      return;
    }
    let cancelled = false;
    loadBandCapoPrefs(bandId)
      .then((value) => {
        if (!cancelled) setPrefs(value);
      })
      .catch(() => {
        if (!cancelled) setPrefs({});
      });
    return () => {
      cancelled = true;
    };
  }, [bandId]);

  return prefs;
}
