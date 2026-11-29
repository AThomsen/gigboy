import type { DiagramInstrument } from '../components/ChordDiagram';

/**
 * How a song's chords are shown to one member.
 *
 * - A chart with a capo (`song.capo`) is written in the shapes a guitarist plays with the
 *   capo on that fret: "Capo 2" with G C D sounds as A D E.
 * - The band's transpose (`song.preferredTranspose`) moves what the band plays.
 * - Each member plays with their own capo. Unless they pick one, guitar and ukulele players
 *   use the song's capo (so the chart reads as written) and everyone else none (so they see
 *   the chords that sound).
 *
 * So the chords shown are the written ones moved by the band transpose, up by the song's
 * capo (to what sounds) and back down by the member's capo (to their shapes).
 */

/** The capo a member uses when they haven't chosen one for the song. */
export function defaultCapo(songCapo: number | null | undefined, instrument: DiagramInstrument | null): number {
  return instrument === 'guitar' || instrument === 'ukulele' ? songCapo ?? 0 : 0;
}

/** The capo this member plays the song with: their own choice, or the default. */
export function memberCapo(
  songCapo: number | null | undefined,
  chosen: number | null | undefined,
  instrument: DiagramInstrument | null,
): number {
  return typeof chosen === 'number' ? chosen : defaultCapo(songCapo, instrument);
}

/** Semitones to move the written chords by, for a member playing with `capo`. */
export function chartOffset(bandTranspose: number, songCapo: number | null | undefined, capo: number): number {
  return bandTranspose + (songCapo ?? 0) - capo;
}
