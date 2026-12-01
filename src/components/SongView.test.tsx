import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SongView from './SongView';
import type { Song } from '../types';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  location: { state: null as { backTo?: string; backLabel?: string; bandId?: string } | null },
  updateBandSong: vi.fn(),
  saveBandSongTranspose: vi.fn(),
  saveMyCapo: vi.fn(),
  bands: [] as unknown[],
  removeSongFromBandLibrary: vi.fn(),
  showConfirmToast: vi.fn(),
  showPromptToast: vi.fn(),
  toast: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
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
    saveBandSongTranspose: mocks.saveBandSongTranspose,
    addSongToBandSongList: vi.fn(),
    removeSongFromBandSongList: vi.fn(),
    addSongToBandSetlist: vi.fn(),
    removeSongFromBandSetlist: vi.fn(),
    removeSongFromBandLibrary: mocks.removeSongFromBandLibrary,
  }),
}));

vi.mock('../lib/songMemberPrefs', () => ({
  loadMyCapo: () => Promise.resolve(0),
  saveMyCapo: mocks.saveMyCapo,
}));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'user-1' },
  }),
}));

vi.mock('../hooks/useSongHandNotes', () => ({
  useSongHandNotes: () => ({
    notes: [],
    visibleNotes: [],
    saveState: 'idle',
    authors: [],
    visibleAuthorIds: [],
    showAll: vi.fn(),
    showMineOnly: vi.fn(),
    toggleVisibleAuthor: vi.fn(),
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

vi.mock('../utils/songMedia', () => ({
  parseSongMedia: () => null,
}));

vi.mock('./ChordDisplay', () => ({
  default: () => <div data-testid="chord-display" />,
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
    mocks.saveBandSongTranspose.mockReset().mockResolvedValue(null);
    mocks.saveMyCapo.mockReset().mockImplementation((_band: string, _song: string, capo: number) => Promise.resolve(capo));
    mocks.stems = [];
  });

  it('moves the key for the band and the capo only for this member', async () => {
    render(<SongView song={{ ...baseSong, preferredTranspose: 1 }} bandId="band-1" />);
    fireEvent.click(screen.getByLabelText('Transpose up for the band'));
    expect(mocks.saveBandSongTranspose).toHaveBeenCalledWith('band-1', 'song-1', 2);

    fireEvent.click(screen.getByLabelText('Increase capo'));
    await waitFor(() => expect(mocks.saveMyCapo).toHaveBeenCalledWith('band-1', 'song-1', 1));
    expect(mocks.updateBandSong).not.toHaveBeenCalled();
  });

  it('lets a viewer set a capo but not the key', () => {
    mocks.bands = [{ id: 'band-1', memberIds: ['user-1'], memberRoles: { 'user-1': 'viewer' } }];
    render(<SongView song={baseSong} bandId="band-1" />);
    expect(screen.getByLabelText('Transpose up for the band')).toBeDisabled();
    expect(screen.getByLabelText('Increase capo')).toBeEnabled();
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

    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete song' }));

    await waitFor(() => {
      expect(mocks.removeSongFromBandLibrary).toHaveBeenCalledWith('band-1', 'song-1');
    });
    expect(mocks.navigate).toHaveBeenCalledWith('/bands/band-1/library', { state });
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
      expect(button.querySelector('.song-tool-dot')).toBeNull();

      fireEvent.click(button);

      expect(screen.getByText(/No stems yet/)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Import stems/ })).toBeTruthy();
    });

    it('marks the Stems tool when stems exist and lists a lane per stem', () => {
      mocks.stems = [stem('s1', 'vocals'), stem('s2', 'drums')];
      render(<SongView song={baseSong} bandId="band-1" />);
      const button = screen.getByRole('button', { name: 'Show stems' });
      expect(button.querySelector('.song-tool-dot')).not.toBeNull();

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
