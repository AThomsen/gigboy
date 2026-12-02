import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SongView from './SongView';
import type { Song } from '../types';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  location: { state: null as { backTo?: string; backLabel?: string; bandId?: string } | null },
  updateBandSong: vi.fn(),
  removeSongFromBandLibrary: vi.fn(),
  showConfirmToast: vi.fn(),
  showPromptToast: vi.fn(),
  toast: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  bands: [] as Array<{ id: string; memberRoles?: Record<string, string> }>,
  loadMyCapo: vi.fn(async (): Promise<number | null> => null),
  saveMyCapo: vi.fn(async (_b: string, _s: string, value: number) => value),
  clearMyCapo: vi.fn(async () => {}),
  user: { id: 'user-1' } as { id: string; preferences?: { chordDiagramInstrument?: string; showCapo?: boolean } },
  stems: [] as Array<{ id: string; name: string; downloadUrl: string; durationMs: number; sizeBytes: number; mimeType: string; sortOrder: number; createdAt: string; waveformBars?: number[] }>,
}));

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
    useLocation: () => mocks.location,
  };
});

vi.mock('../context/BandsContext', () => ({
  useBands: () => ({
    bands: mocks.bands,
    bandSongListsByBandId: {},
    bandSetlistsByBandId: {},
    updateBandSong: mocks.updateBandSong,
    addSongToBandSongList: vi.fn(),
    removeSongFromBandSongList: vi.fn(),
    addSongToBandSetlist: vi.fn(),
    removeSongFromBandSetlist: vi.fn(),
    removeSongFromBandLibrary: mocks.removeSongFromBandLibrary,
  }),
}));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({
    user: mocks.user,
  }),
}));

vi.mock('../hooks/useSongHandNotes', () => ({
  useSongHandNotes: () => ({
    notes: [],
    myStrokes: [],
    visibleNotes: [],
    saveMyNotes: vi.fn(),
    clearMyNotes: vi.fn(),
    saveState: 'idle',
    authors: [],
    visibleAuthorIds: [],
    showAll: vi.fn(),
    showMineOnly: vi.fn(),
    toggleVisibleAuthor: vi.fn(),
    undoStroke: vi.fn(),
    redoStroke: vi.fn(),
    canUndo: false,
    canRedo: false,
  }),
}));

vi.mock('../hooks/useSongRecordings', () => ({
  useSongRecordings: () => ({
    recordings: [],
  }),
}));

vi.mock('../hooks/useSongStems', () => ({
  useSongStems: () => ({
    stems: mocks.stems,
    loading: false,
    progress: null,
    error: null,
    importStems: vi.fn(),
    deleteStem: vi.fn(),
    deleteAllStems: vi.fn(),
    saveRecordedStem: vi.fn(),
    updateStem: vi.fn(),
  }),
}));

// jsdom has no Web Audio; the card only needs a player that never finishes loading.
vi.mock('../lib/stemPlayer', async () => {
  const actual = await vi.importActual<typeof import('../lib/stemPlayer')>('../lib/stemPlayer');
  class FakeStemPlayer {
    duration = 0;
    isPlaying = false;
    position = 0;
    load() { return new Promise(() => {}); }
    setMix() {}
    setLoop() {}
    setSpeed() {}
    setTranspose() {}
    setTempo() {}
    setMuteWindow() {}
    setMonitor() {}
    stemSpan() { return null; }
    chunkPeaks() { return Promise.resolve(null); }
    chunkSeconds = 4;
    dispose() {}
  }
  return { ...actual, StemPlayer: FakeStemPlayer };
});

vi.mock('../hooks/useSongAttachments', () => ({
  useSongAttachments: () => ({
    attachments: [],
  }),
}));

vi.mock('../utils/toastDialogs', () => ({
  showConfirmToast: mocks.showConfirmToast,
  showPromptToast: mocks.showPromptToast,
}));

vi.mock('../utils/anchoredToast', () => {
  const toast = Object.assign(mocks.toast, {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  });
  return { default: toast };
});

vi.mock('../lib/songMemberPrefs', () => ({
  loadMyCapo: mocks.loadMyCapo,
  saveMyCapo: mocks.saveMyCapo,
  clearMyCapo: mocks.clearMyCapo,
}));

vi.mock('../utils/songMedia', () => ({
  parseSongMedia: () => null,
}));

vi.mock('./ChordDisplay', () => ({
  default: ({ transpose }: { transpose: number }) => <div data-testid="chord-display" data-transpose={transpose} />,
}));

vi.mock('./ChordDiagram', () => ({
  default: () => null,
}));

vi.mock('./LanguageBadge', () => ({
  default: () => <span>lang</span>,
}));

vi.mock('./VisualMetronome', () => ({
  default: () => <div />,
}));

vi.mock('./VisualTuner', () => ({
  default: () => <div />,
}));

vi.mock('./SongHandNotesOverlay', () => ({
  default: () => <div />,
}));

vi.mock('./SongMediaPlayer', () => ({
  default: () => <div />,
}));

vi.mock('./SongRecorder', () => ({
  default: () => <div />,
}));

const baseSong: Song = {
  id: 'song-1',
  title: 'My Song',
  language: 'en',
  chordpro: '[G]Hello',
};

describe('SongView actions', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    mocks.navigate.mockReset();
    mocks.updateBandSong.mockReset();
    mocks.removeSongFromBandLibrary.mockReset();
    mocks.showConfirmToast.mockReset();
    mocks.showPromptToast.mockReset();
    mocks.toast.mockReset();
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
    mocks.location.state = null;
    mocks.bands = [];
    mocks.stems = [];
  });

  it('passes song page state to edit navigation', () => {
    const state = { backTo: '/bands/band-1/library', backLabel: 'Band library', bandId: 'band-1' };
    mocks.location.state = state;

    render(<SongView song={baseSong} bandId="band-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit My Song' }));

    expect(mocks.navigate).toHaveBeenCalledWith('/songs/song-1/edit', { state });
  });

  it('deletes from band library when viewed in band context', async () => {
    const state = { backTo: '/bands/band-1/library', backLabel: 'Band library', bandId: 'band-1' };
    mocks.location.state = state;
    mocks.showConfirmToast.mockResolvedValue(true);
    mocks.removeSongFromBandLibrary.mockResolvedValue(null);

    render(<SongView song={{ ...baseSong }} bandId="band-1" />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Delete My Song' })[0]);

    await waitFor(() => {
      expect(mocks.removeSongFromBandLibrary).toHaveBeenCalledWith('band-1', 'song-1');
    });
    expect(mocks.navigate).toHaveBeenCalledWith('/bands/band-1/library', { state });
  });

  describe('transpose and capo', () => {
    // How far the chart moves the written chords for this member.
    const chartShift = () => Number(screen.getByTestId('chord-display').getAttribute('data-transpose'));
    const transposeLabel = () => screen.getByTitle(/^Transpose/).textContent;

    beforeEach(() => {
      mocks.loadMyCapo.mockClear();
      mocks.saveMyCapo.mockClear();
      mocks.clearMyCapo.mockClear();
      mocks.user = { id: 'user-1' };
    });

    it("shows the band's transpose as original key → played key", () => {
      render(<SongView song={{ ...baseSong, key: 'G', preferredTranspose: 2 }} bandId="band-1" />);
      expect(transposeLabel()).toBe('G → A');
      expect(chartShift()).toBe(2);
    });

    it('saves the transpose on the song for the whole band', async () => {
      mocks.updateBandSong.mockResolvedValue(null);
      render(<SongView song={{ ...baseSong, key: 'G' }} bandId="band-1" />);
      expect(transposeLabel()).toBe('G');

      fireEvent.click(screen.getByRole('button', { name: 'Transpose up' }));
      fireEvent.click(screen.getByRole('button', { name: 'Transpose up' }));

      expect(transposeLabel()).toBe('G → A');
      await waitFor(
        () => expect(mocks.updateBandSong).toHaveBeenCalledWith('band-1', expect.objectContaining({ preferredTranspose: 2 })),
        { timeout: 2000 },
      );
      expect(mocks.updateBandSong).toHaveBeenCalledTimes(1);
    });

    it('resets to the original key for the whole band', async () => {
      mocks.updateBandSong.mockResolvedValue(null);
      render(<SongView song={{ ...baseSong, key: 'G', preferredTranspose: 2 }} bandId="band-1" />);

      fireEvent.click(screen.getByRole('button', { name: 'G → A, reset to original key' }));

      expect(transposeLabel()).toBe('G');
      await waitFor(
        () => expect(mocks.updateBandSong).toHaveBeenCalledWith('band-1', expect.objectContaining({ preferredTranspose: undefined })),
        { timeout: 2000 },
      );
    });

    it('shows just the key when not transposed, and stops at 11 semitones', () => {
      render(<SongView song={{ ...baseSong, key: 'C', preferredTranspose: 10 }} bandId="band-1" />);
      const up = screen.getByRole('button', { name: 'Transpose up' }) as HTMLButtonElement;
      fireEvent.click(up);
      expect(transposeLabel()).toBe('C → B');
      expect(up.disabled).toBe(true);
      // The key itself is the reset, so there is no separate reset button.
      expect(screen.queryByRole('button', { name: 'Reset to original key' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'C → B, reset to original key' }));
      expect(transposeLabel()).toBe('C');
      expect((screen.getByRole('button', { name: 'C' }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("doesn't save a viewer's transpose", async () => {
      mocks.bands = [{ id: 'band-1', memberRoles: { 'user-1': 'viewer' } }];
      render(<SongView song={{ ...baseSong, key: 'G' }} bandId="band-1" />);

      fireEvent.click(screen.getByRole('button', { name: 'Transpose up' }));

      expect(transposeLabel()).toBe('G → G#');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(mocks.updateBandSong).not.toHaveBeenCalled();
    });

    it("shows a guitarist the chart's shapes on the song's capo", () => {
      render(<SongView song={{ ...baseSong, key: 'A', capo: 2 }} bandId="band-1" />);
      expect(screen.getByText('Capo 2')).toBeTruthy();
      expect(chartShift()).toBe(0);
    });

    it('shows a pianist the sounding chords, without a capo', () => {
      mocks.user = { id: 'user-1', preferences: { chordDiagramInstrument: 'piano' } };
      render(<SongView song={{ ...baseSong, key: 'A', capo: 2 }} bandId="band-1" />);
      expect(screen.getByText('No capo')).toBeTruthy();
      expect(chartShift()).toBe(2);
    });

    it("saves a member's own capo, and clears it when back at the default", async () => {
      render(<SongView song={{ ...baseSong, key: 'A', capo: 2 }} bandId="band-1" />);

      fireEvent.click(screen.getByRole('button', { name: 'Increase capo' }));
      expect(screen.getByText('Capo 3')).toBeTruthy();
      expect(chartShift()).toBe(-1);
      await waitFor(() => expect(mocks.saveMyCapo).toHaveBeenCalledWith('band-1', 'song-1', 3));

      fireEvent.click(screen.getByRole('button', { name: 'Decrease capo' }));
      await waitFor(() => expect(mocks.clearMyCapo).toHaveBeenCalledWith('band-1', 'song-1'));
      expect(mocks.updateBandSong).not.toHaveBeenCalled();
    });

    it('hides the capo when turned off in preferences, ignoring a saved one', async () => {
      mocks.user = { id: 'user-1', preferences: { chordDiagramInstrument: 'piano', showCapo: false } };
      mocks.loadMyCapo.mockResolvedValue(4);
      render(<SongView song={{ ...baseSong, key: 'A', capo: 2 }} bandId="band-1" />);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.queryByRole('button', { name: 'Increase capo' })).toBeNull();
      expect(mocks.loadMyCapo).not.toHaveBeenCalled();
      expect(chartShift()).toBe(2); // the sounding chords, as for any pianist
      mocks.loadMyCapo.mockResolvedValue(null);
    });

    it("uses the member's saved capo", async () => {
      mocks.loadMyCapo.mockResolvedValueOnce(0);
      render(<SongView song={{ ...baseSong, key: 'A', capo: 2 }} bandId="band-1" />);
      await screen.findByText('No capo');
      expect(chartShift()).toBe(2);
    });
  });

  it('renames band song through band updater', async () => {
    mocks.showPromptToast.mockResolvedValue('Renamed Song');
    mocks.updateBandSong.mockResolvedValue(null);

    render(<SongView song={{ ...baseSong }} bandId="band-1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Rename My Song' }));

    await waitFor(() => {
      expect(mocks.updateBandSong).toHaveBeenCalledWith(
        'band-1',
        expect.objectContaining({ id: 'song-1', title: 'Renamed Song' })
      );
    });
  });

  describe('stems', () => {
    const stem = (id: string, name: string) => ({
      id, name, downloadUrl: `/api/x/${id}/download`, durationMs: 1000, sizeBytes: 10, mimeType: 'audio/mpeg', sortOrder: 0, createdAt: '2026-11-23T00:00:00Z', waveformBars: [0.5, 0.2],
    });

    it('shows a Stems tool that opens the stems card with an import button for editors', () => {
      render(<SongView song={baseSong} bandId="band-1" />);
      const button = screen.getByRole('button', { name: 'Show stems' });
      expect(button.className).not.toContain('song-toolbar-tool-btn--has-content');

      fireEvent.click(button);

      expect(screen.getByText(/No stems yet/)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Import stems/ })).toBeTruthy();
    });

    it('marks the Stems tool when stems exist and lists a lane per stem', () => {
      mocks.stems = [stem('s1', 'vocals'), stem('s2', 'drums')];
      render(<SongView song={baseSong} bandId="band-1" />);
      const button = screen.getByRole('button', { name: 'Show stems' });
      expect(button.className).toContain('song-toolbar-tool-btn--has-content');

      fireEvent.click(button);

      expect(screen.getByRole('button', { name: 'Mute Vocals' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Solo Drums' })).toBeTruthy();
      // Volume and remove sit behind the stem's name.
      expect(screen.queryByRole('button', { name: 'Remove Vocals stem' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Vocals settings' }));
      expect(screen.getByRole('button', { name: 'Remove Vocals stem' })).toBeTruthy();
      expect(screen.getByRole('slider', { name: 'Vocals volume' })).toBeTruthy();
      expect(screen.getByRole('button', { name: /Remove all/ })).toBeTruthy();
    });

    it('restores and saves speed, pitch and loop per song on this device', () => {
      mocks.stems = [stem('s1', 'vocals')];
      localStorage.setItem('gigboy-stems-settings-song-1', JSON.stringify({ speed: 80, transpose: -2, loop: { start: 10, end: 20, on: true } }));
      render(<SongView song={baseSong} bandId="band-1" />);
      fireEvent.click(screen.getByRole('button', { name: 'Show stems' }));

      expect(screen.getByRole('button', { name: /Speed 80%/ })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Faster' }));

      expect(JSON.parse(localStorage.getItem('gigboy-stems-settings-song-1') ?? '{}')).toEqual({
        speed: 85, transpose: -2, loop: { start: 10, end: 20, on: true }, lanes: {},
      });

      fireEvent.click(screen.getByRole('button', { name: /Speed 85%, reset/ }));
      fireEvent.click(screen.getByRole('button', { name: /, reset/ }));
      expect(JSON.parse(localStorage.getItem('gigboy-stems-settings-song-1') ?? '{}').loop).toEqual({ start: 10, end: 20, on: true });
      localStorage.removeItem('gigboy-stems-settings-song-1');
    });

    it('restores each track\'s mix, but not for a stem that was uploaded again since', () => {
      const key = 'gigboy-stems-settings-song-1';
      mocks.stems = [stem('s1', 'vocals'), stem('s2', 'drums')];
      localStorage.setItem(key, JSON.stringify({
        lanes: {
          s1: { version: '2026-11-23T00:00:00Z', volume: 0.5, muted: true, solo: false },
          s2: { version: '2026-11-01T00:00:00Z', volume: 1, muted: false, solo: true },
        },
      }));
      render(<SongView song={baseSong} bandId="band-1" />);
      fireEvent.click(screen.getByRole('button', { name: 'Show stems' }));

      expect(screen.getByRole('button', { name: 'Mute Vocals' }).getAttribute('aria-pressed')).toBe('true');
      // A changed volume shows next to the name; the slider is behind it.
      expect(screen.getByRole('button', { name: 'Vocals settings' }).textContent).toContain('50%');
      fireEvent.click(screen.getByRole('button', { name: 'Vocals settings' }));
      expect((screen.getByRole('slider', { name: 'Vocals volume' }) as HTMLInputElement).value).toBe('0.5');
      // The drums stem's createdAt no longer matches, so its saved solo is dropped.
      expect(screen.getByRole('button', { name: 'Solo Drums' }).getAttribute('aria-pressed')).toBe('false');
      expect(JSON.parse(localStorage.getItem(key) ?? '{}').lanes).toEqual({
        s1: { version: '2026-11-23T00:00:00Z', volume: 0.5, muted: true, solo: false },
      });

      fireEvent.click(screen.getByRole('button', { name: 'Mute Vocals' }));
      fireEvent.change(screen.getByRole('slider', { name: 'Vocals volume' }), { target: { value: '1' } });
      expect(localStorage.getItem(key)).toBeNull();
    });

    it('lets viewers play but not import or remove stems', () => {
      mocks.bands = [{ id: 'band-1', memberRoles: { 'user-1': 'viewer' } }];
      mocks.stems = [stem('s1', 'vocals')];
      render(<SongView song={baseSong} bandId="band-1" />);

      fireEvent.click(screen.getByRole('button', { name: 'Show stems' }));

      expect(screen.getByRole('button', { name: 'Play stems' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Mute Vocals' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Import stems/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
      // …but they can record their own part.
      expect(screen.getByRole('button', { name: /Record part/ })).toBeTruthy();
    });

    it('shows recorded parts by name and recorder, with edit controls only for their owner', () => {
      mocks.bands = [{ id: 'band-1', memberRoles: { 'user-1': 'viewer' } }];
      const part = (id: string, owner: string, extra: Record<string, unknown> = {}) => ({
        ...stem(id, `rec-${id}`), kind: 'recording', mimeType: 'audio/ogg', startMs: 30000,
        uploader: { id: owner, displayName: owner === 'user-1' ? 'Me' : 'Anna' }, ...extra,
      });
      mocks.stems = [
        stem('s1', 'vocals'),
        part('p1', 'user-1', { label: 'Harmony', visibility: 'private' }),
        part('p2', 'user-2', { effects: { deEsser: 0.4, reverb: 0.3 } }),
      ];
      render(<SongView song={baseSong} bandId="band-1" />);
      fireEvent.click(screen.getByRole('button', { name: 'Show stems' }));

      expect(screen.getByRole('button', { name: 'Mute Harmony' })).toBeTruthy();
      expect(screen.getByLabelText('Only you hear this part')).toBeTruthy();
      expect(screen.getByRole('button', { name: "Mute Anna's part" })).toBeTruthy();
      // Someone else's part: volume only, no editing.
      fireEvent.click(screen.getByRole('button', { name: "Anna's part settings" }));
      expect(screen.getByRole('slider', { name: "Anna's part volume" })).toBeTruthy();
      expect(screen.queryByRole('textbox', { name: 'Part name' })).toBeNull();
      expect(screen.getByText(/Effects: S filter, reverb/)).toBeTruthy();
      expect(screen.queryByRole('slider', { name: 'Reverb' })).toBeNull();
      // Your own part: name, sharing and sync too.
      fireEvent.click(screen.getByRole('button', { name: 'Harmony settings' }));
      expect(screen.getByRole('textbox', { name: 'Part name' })).toBeTruthy();
      expect(screen.getByRole('radio', { name: /Only me/ }).getAttribute('aria-checked')).toBe('true');
      // …and the effects, which the whole band hears.
      expect(screen.getByRole('button', { name: 'Pop filter' }).getAttribute('aria-pressed')).toBe('false');
      expect((screen.getByRole('slider', { name: 'Compressor' }) as HTMLInputElement).value).toBe('0');
      expect(screen.getByRole('slider', { name: 'S filter' })).toBeTruthy();
      expect(screen.getByRole('slider', { name: 'Move the part earlier or later' })).toBeTruthy();
    });
  });
});
