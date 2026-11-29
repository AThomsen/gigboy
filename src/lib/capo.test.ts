import { describe, expect, it } from 'vitest';
import { chartOffset, defaultCapo, memberCapo } from './capo';

// A song in A, charted for capo 2 as G C D.
const SONG_CAPO = 2;

describe('capo', () => {
  it('defaults guitar and ukulele players to the song capo, everyone else to none', () => {
    expect(defaultCapo(SONG_CAPO, 'guitar')).toBe(2);
    expect(defaultCapo(SONG_CAPO, 'ukulele')).toBe(2);
    expect(defaultCapo(SONG_CAPO, 'piano')).toBe(0);
    expect(defaultCapo(SONG_CAPO, null)).toBe(0);
    expect(defaultCapo(undefined, 'guitar')).toBe(0);
  });

  it("uses the member's own capo over the default, including no capo", () => {
    expect(memberCapo(SONG_CAPO, 4, 'piano')).toBe(4);
    expect(memberCapo(SONG_CAPO, 0, 'guitar')).toBe(0);
    expect(memberCapo(SONG_CAPO, null, 'guitar')).toBe(2);
  });

  it('shows the written shapes to a guitarist on the song capo', () => {
    expect(chartOffset(0, SONG_CAPO, 2)).toBe(0); // G C D
  });

  it('shows the sounding chords without a capo', () => {
    expect(chartOffset(0, SONG_CAPO, 0)).toBe(2); // A D E
  });

  it('adds the band transpose for everyone', () => {
    expect(chartOffset(2, SONG_CAPO, 0)).toBe(4); // pianist: B E F#
    expect(chartOffset(2, SONG_CAPO, 4)).toBe(0); // guitarist on capo 4 keeps G C D
  });
});
