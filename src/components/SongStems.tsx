import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Lock, Mic, Minus, Pause, Play, Plus, Repeat, Trash2, Upload, Users, X, ZoomIn, ZoomOut } from 'lucide-react';
import { isRecordedStem, sectionOverlapsPart, stemStartSeconds, type RecordedStemPatch, type SongStem } from '../lib/songStems';
import type { SongStemsState, StemImportProgress } from '../hooks/useSongStems';
import { NUDGE_RANGE_MS, TAKE_STEM_ID, useStemRecording } from '../hooks/useStemRecording';
import { useAuth } from '../context/AuthContext';
import StemRecordPanel from './StemRecordPanel';
import { DetailWave } from './StemWaveDetail';
import { DETAIL_MAX_VIEW_SECONDS, useWaveDetail } from '../hooks/useWaveDetail';
import HoldPicker from './HoldPicker';
import { hasEffects, sanitizeEffects, type StemEffectSettings } from '../lib/stems/stemEffects';
import { useScreenWakeLock } from '../hooks/useScreenWakeLock';
import { FULL_MIX_STEMS, STEM_IMPORT_ACCEPT, stemColor } from '../lib/stemImport';
import { MAX_SPEED_PERCENT, MAX_TRANSPOSE, MIN_SPEED_PERCENT, normalizeLoop, StemPlayer, type LaneMix } from '../lib/stemPlayer';
import { transposeChord } from '../utils/chordParser';
import { showConfirmToast } from '../utils/toastDialogs';
import toast from '../utils/anchoredToast';
import { readStoredString, removeStoredString, writeStoredString } from '../lib/safeStorage';

interface Props {
  /** Practice settings (loop, speed, pitch) are remembered per song on this device. */
  songId: string;
  stemsState: SongStemsState;
  canEdit: boolean;
  /** The song's key, to name the key the stems are transposed to. */
  songKey?: string;
  /** The song's tempo (BPM), which the echo effect on recorded parts follows. */
  songTempo?: number;
  /** The chord chart's current transpose, offered as a one-tap pitch for the stems. */
  chartTranspose?: number;
}

const SPEED_STEP = 5;

const SPEED_OPTIONS = Array.from(
  { length: (MAX_SPEED_PERCENT - MIN_SPEED_PERCENT) / SPEED_STEP + 1 },
  (_, i) => MIN_SPEED_PERCENT + i * SPEED_STEP,
).map((value) => ({ value, label: `${value}%` }));

/** Touch screens get hold-and-drag pickers instead of −/+ buttons. */
const COARSE_POINTER = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;
/** Pointer travel (px) that turns a tap (seek) into a drag (loop selection). */
const DRAG_THRESHOLD_PX = 6;
/** How close (px) to a loop edge a drag must start to move that edge instead of drawing a new loop. */
const EDGE_GRAB_PX = 12;
/** Shortest stretch of the song the lanes zoom in to (seconds). */
const MIN_VIEW_SECONDS = 2;
/** Each zoom step halves (or doubles) the seconds in view. */
const ZOOM_STEP = 2;

/** A track's mix as saved, tied to the upload it was set for. */
interface SavedLane {
  /** The stem's createdAt: re-uploading a stem changes it, which discards the saved mix. */
  version: string;
  volume: number;
  muted: boolean;
  solo: boolean;
}

interface PracticeSettings {
  speed: number;
  transpose: number;
  loop: { start: number; end: number; on: boolean } | null;
  /** Only tracks that differ from their default mix, keyed by stem id. */
  lanes: Record<string, SavedLane>;
}

const DEFAULT_SETTINGS: PracticeSettings = { speed: 100, transpose: 0, loop: null, lanes: {} };

function settingsKey(songId: string): string {
  return `gigboy-stems-settings-${songId}`;
}

function readSettings(songId: string): PracticeSettings {
  const raw = readStoredString(settingsKey(songId));
  if (!raw) return DEFAULT_SETTINGS;
  try {
    const parsed = JSON.parse(raw) as Partial<PracticeSettings>;
    const num = (v: unknown, fallback: number, min: number, max: number) =>
      typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
    const loop = parsed.loop;
    const lanes: Record<string, SavedLane> = {};
    if (parsed.lanes && typeof parsed.lanes === 'object') {
      for (const [id, lane] of Object.entries(parsed.lanes as Record<string, Partial<SavedLane>>)) {
        if (!lane || typeof lane.version !== 'string') continue;
        lanes[id] = { version: lane.version, volume: num(lane.volume, 1, 0, 1.5), muted: lane.muted === true, solo: lane.solo === true };
      }
    }
    return {
      lanes,
      speed: num(parsed.speed, 100, MIN_SPEED_PERCENT, MAX_SPEED_PERCENT),
      transpose: Math.round(num(parsed.transpose, 0, -MAX_TRANSPOSE, MAX_TRANSPOSE)),
      loop:
        loop && typeof loop.start === 'number' && typeof loop.end === 'number' && loop.end > loop.start && loop.start >= 0
          ? { start: loop.start, end: loop.end, on: loop.on !== false }
          : null,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function writeSettings(songId: string, settings: PracticeSettings): void {
  if (settings.speed === 100 && settings.transpose === 0 && !settings.loop && Object.keys(settings.lanes).length === 0) removeStoredString(settingsKey(songId));
  else writeStoredString(settingsKey(songId), JSON.stringify(settings));
}

interface LoopDrag {
  pointerId: number;
  startX: number;
  rect: DOMRect;
  /** The fixed end of the selection, in seconds. */
  anchor: number;
  /** True once the pointer has moved far enough to count as a drag. */
  dragging: boolean;
  /** Grabbing an existing edge starts as a drag right away. */
  edge: boolean;
  /** In a zoomed lane: the visible part of the lane, which pans when the drag runs off it. */
  view: DOMRect | null;
  /** Where the pointer is now (the view can pan under a pointer that doesn't move). */
  clientX: number;
}

/** Dragging this close to a zoomed lane's edge (or past it) pans the view. */
const AUTO_PAN_EDGE_PX = 24;

const PROGRESS_VERBS: Record<Exclude<StemImportProgress['phase'], 'reading'>, string> = {
  preparing: 'Preparing',
  encoding: 'Compressing',
  uploading: 'Uploading',
};

function pitchLabel(transpose: number, songKey: string | undefined): string {
  if (songKey) return `Key of ${transpose === 0 ? songKey : transposeChord(songKey.replace(/^H/i, 'B'), transpose)}`;
  return transpose === 0 ? 'Original key' : `${transpose > 0 ? '+' : ''}${transpose} st`;
}

/** Short pitch name for the touch picker: the key it plays in and the shift, e.g. "Bb (+2)". */
function pitchShortLabel(transpose: number, songKey: string | undefined): string {
  const shift = `${transpose > 0 ? '+' : ''}${transpose}`;
  if (!songKey) return transpose === 0 ? 'Original key' : `${shift} st`;
  const key = transpose === 0 ? songKey : transposeChord(songKey.replace(/^H/i, 'B'), transpose);
  return transpose === 0 ? key : `${key} (${shift})`;
}

function formatTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, '0')}`;
}

/** Tick spacings for the seek bar's time scale, in seconds. */
const TICK_STEPS = [5, 10, 15, 30, 60, 120, 300];

/** Times along the seek bar, in its empty space under the track: one about every 56 px, never resized. */
function SeekTicks({ duration }: { duration: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const ticks = useMemo(() => {
    if (duration <= 0 || width <= 0) return [];
    const step = TICK_STEPS.find((s) => (s / duration) * width >= 56) ?? TICK_STEPS[TICK_STEPS.length - 1];
    const out: number[] = [];
    // Leave room at the end for the last label (it's centred on its time).
    for (let t = step; t < duration - (16 / width) * duration; t += step) out.push(t);
    return out;
  }, [duration, width]);
  return (
    <div className="stems-seek-ticks" ref={ref} aria-hidden="true">
      {ticks.map((t) => (
        <span key={t} className="stems-seek-tick" style={{ left: `${(t / duration) * 100}%` }}>{formatTime(t)}</span>
      ))}
    </div>
  );
}

function stemLabel(name: string): string {
  const label = name.replace(/[_-]+/g, ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** What a lane is called: a recorded part by its label (or its recorder), an upload by its name. */
function stemTitle(stem: SongStem): string {
  if (!isRecordedStem(stem)) return stemLabel(stem.name);
  return stem.label || `${stem.uploader?.displayName || 'A member'}'s part`;
}

/** Recorded parts take their recorder's colour, so one member's parts look alike. */
function laneColor(stem: SongStem): string {
  return stemColor(isRecordedStem(stem) ? `member-${stem.uploader?.id ?? stem.name}` : stem.name);
}

/** Where a lane's waveform sits on the song's timeline, as CSS percentages. */
function partStyle(startSeconds: number, lengthSeconds: number, duration: number): CSSProperties | undefined {
  if (duration <= 0 || (startSeconds <= 0 && lengthSeconds >= duration)) return undefined;
  return {
    left: `${Math.min(100, (startSeconds / duration) * 100)}%`,
    width: `${Math.min(100, (lengthSeconds / duration) * 100)}%`,
  };
}

/** Which effects a part has, for everyone else: "S filter, reverb". */
function effectsSummary(effects: StemEffectSettings | undefined): string {
  if (!effects || !hasEffects(effects)) return '';
  return [
    effects.popFilter && 'pop filter',
    (effects.gate ?? 0) > 0 && 'noise gate',
    (effects.tone ?? 0) > 0 && 'brighter',
    (effects.tone ?? 0) < 0 && 'darker',
    (effects.deEsser ?? 0) > 0 && 'S filter',
    (effects.compressor ?? 0) > 0 && 'compressor',
    (effects.doubler ?? 0) > 0 && 'doubler',
    (effects.echo ?? 0) > 0 && 'echo',
    (effects.reverb ?? 0) > 0 && 'reverb',
  ].filter(Boolean).join(', ');
}

/**
 * A recorded part's effects. Changes are heard right away; they're saved when a slider is let
 * go (or the pop filter is toggled), so dragging doesn't send a request per step.
 */
function EffectsEditor({
  effects,
  onPreview,
  onCommit,
}: {
  effects: StemEffectSettings | undefined;
  onPreview: (effects: StemEffectSettings) => void;
  onCommit: (effects: StemEffectSettings) => void;
}) {
  const [draft, setDraft] = useState<StemEffectSettings>(effects ?? {});
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const change = (patch: StemEffectSettings, commit = false) => {
    const next = { ...draftRef.current, ...patch };
    setDraft(next);
    onPreview(next);
    if (commit) onCommit(next);
  };
  const commit = () => onCommit(draftRef.current);
  const slider = (key: 'gate' | 'tone' | 'deEsser' | 'compressor' | 'doubler' | 'echo' | 'reverb', label: string, title: string) => {
    const value = Math.round((draft[key] ?? 0) * 100);
    const bipolar = key === 'tone';
    const shown = value === 0
      ? (bipolar ? 'as recorded' : 'off')
      : bipolar ? `${value > 0 ? 'brighter' : 'darker'} ${Math.abs(value)}%` : `${value}%`;
    return (
      <label className="stems-rec-nudge" title={title}>
        <span className="stems-hint">{label} {shown}</span>
        <input
          type="range"
          min={bipolar ? -100 : 0}
          max={100}
          step={1}
          value={value}
          onChange={(e) => change({ [key]: Number(e.target.value) / 100 })}
          onDoubleClick={() => change({ [key]: bipolar ? 0 : 0.5 }, true)}
          onPointerUp={commit}
          onKeyUp={commit}
          onBlur={commit}
          aria-label={label}
        />
      </label>
    );
  };
  return (
    <div className="stems-effects" role="group" aria-label="Effects">
      <div className="stems-rec-row">
        <span className="stems-hint">Effects</span>
        <button
          type="button"
          className={`stems-chip${draft.popFilter ? ' stems-chip--on' : ''}`}
          aria-pressed={Boolean(draft.popFilter)}
          onClick={() => change({ popFilter: !draft.popFilter }, true)}
          title="Cuts low thumps from p, b and handling noise"
        >
          Pop filter
        </button>
      </div>
      {slider('gate', 'Noise gate', 'Turns the part down between phrases, where the mic only hears the band and the room')}
      {slider('tone', 'Tone', 'Darker or brighter; brighter also takes out some boxiness')}
      {slider('deEsser', 'S filter', 'Tames sharp s and t sounds')}
      {slider('compressor', 'Compressor', 'Evens out loud and quiet, and makes the part louder')}
      {slider('doubler', 'Doubler', 'A second voice on each side, so one voice sounds like two (good for backing vocals)')}
      {slider('echo', 'Echo', 'Repeats the part on the beat, when the song has a tempo; slows and speeds up with the song')}
      {slider('reverb', 'Reverb', 'Puts the part in a room')}
    </div>
  );
}

/** Owner controls of a saved recorded part: name, who hears it, sync nudge, effects. */
function RecordedStemEditor({
  stem,
  onUpdate,
  onNudgePreview,
  onEffectsPreview,
}: {
  stem: SongStem;
  onUpdate: (patch: RecordedStemPatch) => void;
  onNudgePreview: (nudgeMs: number) => void;
  onEffectsPreview: (effects: StemEffectSettings) => void;
}) {
  const [label, setLabel] = useState(stem.label ?? '');
  const [nudge, setNudge] = useState(stem.nudgeMs ?? 0);
  const commitLabel = () => {
    if (label.trim() !== (stem.label ?? '')) onUpdate({ label: label.trim() });
  };
  const commitNudge = () => {
    if (nudge !== (stem.nudgeMs ?? 0)) onUpdate({ nudgeMs: nudge });
  };
  return (
    <div className="stems-rec-edit">
      <input
        type="text"
        className="stems-rec-input"
        value={label}
        maxLength={80}
        placeholder="Name"
        aria-label="Part name"
        onChange={(e) => setLabel(e.target.value)}
        onBlur={commitLabel}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      />
      <div className="stems-rec-row" role="radiogroup" aria-label="Who hears this part">
        <button
          type="button"
          role="radio"
          aria-checked={stem.visibility !== 'private'}
          className={`stems-btn${stem.visibility !== 'private' ? ' stems-btn--active' : ''}`}
          onClick={() => onUpdate({ visibility: 'band' })}
        >
          <Users size={14} /> Band
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={stem.visibility === 'private'}
          className={`stems-btn${stem.visibility === 'private' ? ' stems-btn--active' : ''}`}
          onClick={() => onUpdate({ visibility: 'private' })}
        >
          <Lock size={14} /> Only me
        </button>
      </div>
      <NudgeSlider
        value={nudge}
        onChange={(v) => { setNudge(v); onNudgePreview(v); }}
        onCommit={commitNudge}
      />
      <EffectsEditor
        effects={stem.effects}
        onPreview={onEffectsPreview}
        onCommit={(effects) => {
          const next = sanitizeEffects(effects);
          if (JSON.stringify(next) !== JSON.stringify(sanitizeEffects(stem.effects))) onUpdate({ effects: next });
        }}
      />
    </div>
  );
}

function LaneToggles({ title, lane, onChange }: { title: string; lane: LaneMix; onChange: (patch: Partial<LaneMix>) => void }) {
  return (
    <>
      <button
        type="button"
        className={`stems-toggle${lane.muted ? ' stems-toggle--mute' : ''}`}
        onClick={() => onChange({ muted: !lane.muted })}
        aria-pressed={lane.muted}
        aria-label={`Mute ${title}`}
      >
        M
      </button>
      <button
        type="button"
        className={`stems-toggle${lane.solo ? ' stems-toggle--solo' : ''}`}
        onClick={() => onChange({ solo: !lane.solo })}
        aria-pressed={lane.solo}
        aria-label={`Solo ${title}`}
      >
        S
      </button>
    </>
  );
}

function VolumeSlider({ title, volume, onChange }: { title: string; volume: number; onChange: (volume: number) => void }) {
  return (
    <label className="stems-rec-nudge">
      <span className="stems-hint">Volume {Math.round(volume * 100)}%</span>
      <input
        type="range"
        className="stems-volume"
        min={0}
        max={1.5}
        step={0.01}
        value={volume}
        onChange={(e) => onChange(Number(e.target.value))}
        onDoubleClick={() => onChange(1)}
        aria-label={`${title} volume`}
      />
    </label>
  );
}

function NudgeSlider({ value, onChange, onCommit }: { value: number; onChange: (ms: number) => void; onCommit?: () => void }) {
  return (
    <label className="stems-rec-nudge">
      <span className="stems-hint">Sync {value > 0 ? '+' : ''}{value} ms</span>
      <input
        type="range"
        min={-NUDGE_RANGE_MS}
        max={NUDGE_RANGE_MS}
        step={1}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={onCommit}
        onKeyUp={onCommit}
        onBlur={onCommit}
        aria-label="Move the part earlier or later"
      />
    </label>
  );
}

type Lane = LaneMix & { version: string };

function defaultMix(stem: SongStem): Lane {
  return { id: stem.id, version: stem.createdAt, volume: 1, muted: FULL_MIX_STEMS.has(stem.name), solo: false };
}

function isDefaultMix(lane: Lane, stem: SongStem): boolean {
  const d = defaultMix(stem);
  return lane.volume === d.volume && lane.muted === d.muted && lane.solo === d.solo;
}

/** One SVG path of mirrored bars — a single element per lane keeps rerenders cheap. */
function WaveformPath({ bars }: { bars: number[] }) {
  const d = useMemo(
    () =>
      bars
        .map((v, i) => {
          const h = Math.max(0.02, Math.min(1, v)) * 48;
          return `M${i + 0.15} ${50 - h}h0.7v${h * 2}h-0.7z`;
        })
        .join(''),
    [bars],
  );
  return (
    <svg className="stems-waveform-svg" viewBox={`0 0 ${Math.max(1, bars.length)} 100`} preserveAspectRatio="none" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export default function SongStems({ songId, stemsState, canEdit, songKey, songTempo, chartTranspose = 0 }: Props) {
  const { stems, loading, progress, error, importStems, deleteStem, deleteAllStems, saveRecordedStem, replaceStemAudio, updateStem } = stemsState;
  const { user } = useAuth();
  const rootRef = useRef<HTMLDivElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const playerRef = useRef<StemPlayer | null>(null);

  const [playing, setPlaying] = useState(false);
  // A locked screen can stop the audio on iOS; keep it on while the stems play.
  useScreenWakeLock(playing);
  const [buffering, setBuffering] = useState(false);
  const [duration, setDuration] = useState(0);
  const [loadProgress, setLoadProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [failedIds, setFailedIds] = useState<string[]>([]);
  const [mix, setMix] = useState<Record<string, Lane>>({});
  // Restored once per mount; SongView keys this component by song, so a new song remounts it.
  const [initialSettings] = useState(() => readSettings(songId));
  const [markerA, setMarkerA] = useState<number | null>(initialSettings.loop?.start ?? null);
  const [markerB, setMarkerB] = useState<number | null>(initialSettings.loop?.end ?? null);
  /** The loop being drawn, shown live but only handed to the player on release. */
  const [draftLoop, setDraftLoop] = useState<{ a: number; b: number } | null>(null);
  const dragRef = useRef<LoopDrag | null>(null);
  const [loopOn, setLoopOn] = useState(initialSettings.loop?.on ?? false);
  const [speed, setSpeed] = useState(initialSettings.speed);
  const [transpose, setTranspose] = useState(initialSettings.transpose);
  const durationRef = useRef(0);
  /** The lanes' view of the song: `zoom` times the whole song's width, from `viewStart` seconds. */
  const [zoom, setZoom] = useState(1);
  const [viewStart, setViewStart] = useState(0);
  const viewRef = useRef({ zoom: 1, viewStart: 0 });
  viewRef.current = { zoom, viewStart };  const closeRecordingRef = useRef<() => void>(() => {});
  const pitchOptions = useMemo(
    () => Array.from({ length: MAX_TRANSPOSE * 2 + 1 }, (_, i) => i - MAX_TRANSPOSE).map((value) => ({ value, label: pitchShortLabel(value, songKey) })),
    [songKey],
  );
  const recording = useStemRecording({
    playerRef,
    transpose,
    speed,
    defaultLabel: `${user?.fullName || user?.username || 'My'}'s part`,
    saveRecordedStem,
    replaceStemAudio,
  });
  closeRecordingRef.current = recording.close;
  const [takeLane, setTakeLane] = useState<LaneMix>({ id: TAKE_STEM_ID, volume: 1, muted: false, solo: false });
  /** The lane whose volume and other settings are open (one at a time). */
  const [expandedId, setExpandedId] = useState<string | null>(null);
  /** Recording (or turning it into a take): transport, speed, pitch and loop stay put. */
  const recLocked = recording.phase === 'recording' || recording.phase === 'processing';
  // Read when the stems finish loading, to start a restored loop from its top.
  const loopStateRef = useRef({ markerA, markerB, loopOn });
  loopStateRef.current = { markerA, markerB, loopOn };

  // The playhead moves every frame; write it straight to the DOM instead of re-rendering.
  const showPosition = useCallback((seconds: number) => {
    const total = durationRef.current;
    rootRef.current?.style.setProperty('--stems-progress', String(total > 0 ? Math.min(1, seconds / total) : 0));
    if (timeRef.current) timeRef.current.textContent = formatTime(seconds);
    // Zoomed in, the view turns the page when the playhead runs off it (or a seek lands outside).
    const { zoom: z, viewStart: start } = viewRef.current;
    // Not while a selection is being dragged: the drag may be panning the view itself.
    if (z > 1 && total > 0 && !dragRef.current?.dragging) {
      const length = total / z;
      if (seconds < start || seconds > start + length) {
        const next = Math.min(Math.max(0, seconds - length * 0.1), total - length);
        viewRef.current = { zoom: z, viewStart: next };
        setViewStart(next);
      }
    }
  }, []);

  // Reload the player whenever the set of stems (or a replaced stem's file) changes.
  const loadKey = stems.map((s) => s.downloadUrl).join('|');
  useEffect(() => {
    if (stems.length === 0) return;
    const player = new StemPlayer({
      onPosition: showPosition,
      onPlayingChange: setPlaying,
      onBuffering: setBuffering,
      onStemFailed: (id) => setFailedIds((prev) => (prev.includes(id) ? prev : [...prev, id])),
      onPitchShiftFailed: () => toast.error("Couldn't load the pitch shifter: speed changes will change the pitch too."),
    });
    playerRef.current = player;
    setPlaying(false);
    setBuffering(false);
    setFailedIds([]);
    setDuration(0);
    durationRef.current = 0;
    showPosition(0);
    let cancelled = false;
    void player
      .load(stems.map((s) => ({
        id: s.id,
        url: s.downloadUrl,
        startSeconds: stemStartSeconds(s),
        recordTranspose: s.recordTranspose ?? 0,
        gainDb: s.gainDb ?? 0,
        effects: s.effects ?? null,
      })), (loaded, total) => {
        if (!cancelled) setLoadProgress({ loaded, total });
      })
      .then(({ failed }) => {
        if (cancelled) return;
        setLoadProgress(null);
        setFailedIds(failed);
        durationRef.current = player.duration;
        setDuration(player.duration);
        showPosition(0);
        const { markerA: a, markerB: b, loopOn: on } = loopStateRef.current;
        const restored = on && a !== null && b !== null ? normalizeLoop(a, b, player.duration) : null;
        if (restored) player.seek(restored.start);
      })
      .catch((err: unknown) => {
        // e.g. no AudioWorklet support, or the decoder worker failed to start.
        console.error('[SongStems] Failed to load the stem player:', err);
        if (cancelled) return;
        setLoadProgress(null);
        setFailedIds(stems.map((s) => s.id));
      });
    return () => {
      cancelled = true;
      // The recorder was armed on this player; a new player starts without it.
      closeRecordingRef.current();
      player.dispose();
      if (playerRef.current === player) playerRef.current = null;
    };
    // stems is captured through loadKey; reloading on every array identity change would refetch needlessly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadKey, showPosition]);

  // Keep mixer state for stems that are still there, then a mix saved on this device; a new or
  // re-uploaded stem (new createdAt) starts from the defaults.
  const savedLanesRef = useRef(initialSettings.lanes);
  const hadStemsRef = useRef(false);
  useEffect(() => {
    const savedLanes = savedLanesRef.current;
    setMix((prev) => {
      const next: Record<string, Lane> = {};
      for (const stem of stems) {
        const kept = prev[stem.id];
        const saved = savedLanes[stem.id];
        next[stem.id] =
          kept?.version === stem.createdAt ? kept
          // A recorded part with a section replaced is the same part: keep its volume and mute.
          : kept && isRecordedStem(stem) ? { ...kept, version: stem.createdAt }
          : saved?.version === stem.createdAt ? { id: stem.id, ...saved }
          : defaultMix(stem);
      }
      return next;
    });
  }, [stems]);

  useEffect(() => {
    playerRef.current?.setMix([...Object.values(mix), ...(recording.take ? [takeLane] : [])]);
  }, [mix, duration, recording.take, takeLane]);

  // A recorded part's nudge and effects can change without a reload: pass them on. Effects are
  // only re-sent when they changed, as that restarts the part's reverb.
  const sentEffectsRef = useRef(new Map<string, string>());
  useEffect(() => {
    const player = playerRef.current;
    if (!player || duration <= 0) return;
    for (const stem of stems) {
      if (!isRecordedStem(stem)) continue;
      player.setStemStart(stem.id, stemStartSeconds(stem));
      const effects = sanitizeEffects(stem.effects);
      const key = JSON.stringify(effects);
      if (sentEffectsRef.current.get(stem.id) !== key) {
        sentEffectsRef.current.set(stem.id, key);
        player.setStemEffects(stem.id, effects);
      }
    }
  }, [stems, duration]);

  useEffect(() => {
    playerRef.current?.setSpeed(speed / 100);
    playerRef.current?.setTranspose(transpose);
  }, [speed, transpose, duration]);

  useEffect(() => {
    playerRef.current?.setTempo(songTempo);
  }, [songTempo, duration]);

  const loop = markerA !== null && markerB !== null ? normalizeLoop(markerA, markerB, duration) : null;
  // A loop is only kept once both ends are set; a lone keyboard marker isn't worth remembering.
  const loopToSave = markerA !== null && markerB !== null && markerA !== markerB
    ? { start: Math.min(markerA, markerB), end: Math.max(markerA, markerB), on: loopOn }
    : null;
  useEffect(() => {
    // Until the stems have loaded, keep what was saved; once they have, the live mix is the truth
    // (so removing every stem drops the saved mix too).
    if (stems.length > 0) hadStemsRef.current = true;
    // The mix is rebuilt a render after the stems change; wait for it to catch up.
    const mixInSync = Object.keys(mix).length === stems.length && stems.every((stem) => mix[stem.id]?.version === stem.createdAt);
    if (hadStemsRef.current && mixInSync) {
      const lanes: Record<string, SavedLane> = {};
      for (const stem of stems) {
        const lane = mix[stem.id];
        if (!isDefaultMix(lane, stem)) {
          lanes[stem.id] = { version: lane.version, volume: lane.volume, muted: lane.muted, solo: lane.solo };
        }
      }
      savedLanesRef.current = lanes;
    }
    writeSettings(songId, { speed, transpose, loop: loopToSave, lanes: savedLanesRef.current });
  }, [songId, speed, transpose, loopToSave?.start, loopToSave?.end, loopToSave?.on, mix, stems]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Recording runs straight through: a take is one pass, not a loop.
    playerRef.current?.setLoop(loopOn && loop && !recLocked ? loop : null);
  }, [loopOn, loop?.start, loop?.end, duration, recLocked]); // eslint-disable-line react-hooks/exhaustive-deps

  const ready = stems.length > 0 && loadProgress === null && duration > 0;
  const anySolo = Object.values(mix).some((lane) => lane.solo);

  const togglePlay = () => {
    const player = playerRef.current;
    if (!player || !ready) return;
    if (recording.phase === 'recording') {
      void recording.stop();
      return;
    }
    if (player.isPlaying) player.pause();
    else player.play();
  };

  const seekTo = (seconds: number) => playerRef.current?.seek(seconds);

  const timeAt = (clientX: number, rect: DOMRect) =>
    rect.width > 0 ? Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * duration : 0;

  // Zoom: the lanes show duration / zoom seconds from viewStart; the seek bar always the whole song.
  const maxZoom = Math.max(1, duration / MIN_VIEW_SECONDS);
  const viewLength = duration > 0 ? duration / zoom : 0;
  const setView = (nextZoom: number, center: number) => {
    const z = Math.min(maxZoom, Math.max(1, nextZoom));
    const length = duration / z;
    const start = z <= 1 ? 0 : Math.min(Math.max(0, center - length / 2), duration - length);
    viewRef.current = { zoom: z, viewStart: start };
    setZoom(z);
    setViewStart(start);
  };
  /** Zooms around the playhead when it's in view, else around the middle of the view. */
  const zoomBy = (factor: number) => {
    const position = playerRef.current?.position ?? 0;
    const inView = position >= viewStart && position <= viewStart + viewLength;
    setView(zoom * factor, inView ? position : viewStart + viewLength / 2);
  };
  const panBy = (seconds: number) => {
    const { zoom: z, viewStart: from } = viewRef.current;
    if (z <= 1) return;
    const start = Math.min(Math.max(0, from + seconds), duration - duration / z);
    viewRef.current = { zoom: z, viewStart: start };
    setViewStart(start);
  };
  // Trackpads and Shift+wheel pan a zoomed view; Ctrl+wheel (and pinch on a trackpad) zooms.
  const handleLanesWheel = (event: WheelEvent, lanesEl: HTMLElement) => {
    if (!ready) return;
    if (event.ctrlKey) {
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.25 : 0.8);
      return;
    }
    if (zoom <= 1) return;
    const dx = event.shiftKey ? event.deltaY : event.deltaX;
    if (Math.abs(dx) < 1 || (!event.shiftKey && Math.abs(event.deltaX) < Math.abs(event.deltaY))) return;
    event.preventDefault();
    const width = lanesEl.getBoundingClientRect().width || 1;
    panBy((dx / width) * viewLength);
  };

  // Tap a waveform to seek; drag across it to select a loop (or drag a loop edge to adjust it).
  const handleWavePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!ready || recLocked || event.button !== 0) return;
    // In a zoomed lane the timeline is the wider element inside it.
    const timeline = event.currentTarget.querySelector<HTMLElement>(':scope > .stems-zoom') ?? event.currentTarget;
    const rect = timeline.getBoundingClientRect();
    if (rect.width <= 0) return;
    const x = event.clientX - rect.left;
    const edgeX = (t: number) => (t / duration) * rect.width;
    let anchor = timeAt(event.clientX, rect);
    let edge = false;
    if (loop) {
      if (Math.abs(x - edgeX(loop.start)) <= EDGE_GRAB_PX) { anchor = loop.end; edge = true; }
      else if (Math.abs(x - edgeX(loop.end)) <= EDGE_GRAB_PX) { anchor = loop.start; edge = true; }
    }
    const view = timeline !== event.currentTarget && zoom > 1 ? event.currentTarget.getBoundingClientRect() : null;
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, rect, anchor, dragging: edge, edge, view, clientX: event.clientX };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  /** Song time under the pointer: in a zoomed lane, from the view as it is now (it may have panned). */
  const dragTime = (drag: LoopDrag, clientX: number) => {
    if (!drag.view || drag.view.width <= 0) return timeAt(clientX, drag.rect);
    const { zoom: z, viewStart: start } = viewRef.current;
    const t = start + ((clientX - drag.view.left) / drag.view.width) * (duration / z);
    return Math.min(duration, Math.max(0, t));
  };

  // Pans a zoomed lane while a selection is dragged against or past its edge, faster further out.
  const autoPanRef = useRef(0);
  const stopAutoPan = () => {
    cancelAnimationFrame(autoPanRef.current);
    autoPanRef.current = 0;
  };
  const autoPanStepRef = useRef<(last: number) => void>(() => {});
  autoPanStepRef.current = (last: number) => {
    const drag = dragRef.current;
    const view = drag?.view;
    if (!drag || !drag.dragging || !view) {
      autoPanRef.current = 0;
      return;
    }
    const over = drag.clientX < view.left + AUTO_PAN_EDGE_PX
      ? drag.clientX - (view.left + AUTO_PAN_EDGE_PX)
      : drag.clientX > view.right - AUTO_PAN_EDGE_PX ? drag.clientX - (view.right - AUTO_PAN_EDGE_PX) : 0;
    if (over === 0) {
      autoPanRef.current = 0;
      return;
    }
    const now = performance.now();
    const dt = Math.min(0.05, (now - last) / 1000);
    // Up to about two views a second.
    const viewsPerSecond = Math.min(2, 0.4 + Math.abs(over) / 40);
    panBy(Math.sign(over) * viewsPerSecond * dt * (duration / viewRef.current.zoom));
    setDraftLoop({ a: drag.anchor, b: dragTime(drag, drag.clientX) });
    autoPanRef.current = requestAnimationFrame(() => autoPanStepRef.current(now));
  };

  const handleWavePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.clientX = event.clientX;
    if (!drag.dragging && Math.abs(event.clientX - drag.startX) < DRAG_THRESHOLD_PX) return;
    drag.dragging = true;
    setDraftLoop({ a: drag.anchor, b: dragTime(drag, event.clientX) });
    if (drag.view && !autoPanRef.current) {
      const start = performance.now();
      autoPanRef.current = requestAnimationFrame(() => autoPanStepRef.current(start));
    }
  };

  const handleWavePointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    stopAutoPan();
    setDraftLoop(null);
    const time = dragTime(drag, event.clientX);
    if (!drag.dragging) {
      seekTo(time);
      return;
    }
    const region = normalizeLoop(drag.anchor, time, duration);
    if (!region) return;
    setMarkerA(region.start);
    setMarkerB(region.end);
    setLoopOn(true);
    // A freshly drawn loop starts from its top; nudging an edge keeps playing where it is.
    const position = playerRef.current?.position ?? 0;
    if (!drag.edge || position < region.start || position > region.end) seekTo(region.start);
  };

  const handleWavePointerCancel = () => {
    dragRef.current = null;
    stopAutoPan();
    setDraftLoop(null);
  };

  const waveHandlers = {
    onPointerDown: handleWavePointerDown,
    onPointerMove: handleWavePointerMove,
    onPointerUp: handleWavePointerUp,
    onPointerCancel: handleWavePointerCancel,
  };

  // A native listener: React's wheel handlers are passive and can't keep the page from scrolling.
  const wheelRef = useRef(handleLanesWheel);
  wheelRef.current = handleLanesWheel;
  const lanesRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => wheelRef.current(event, el);
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [ready]);

  const handleSeekKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (recLocked) return;
    const position = playerRef.current?.position ?? 0;
    if (event.key === 'ArrowRight') seekTo(position + 5);
    else if (event.key === 'ArrowLeft') seekTo(position - 5);
    else if (event.key === 'Home') seekTo(loopOn && loop ? loop.start : 0);
    else if (event.key === '[' || event.key === ']') setMarker(event.key === '[' ? 'a' : 'b');
    else return;
    event.preventDefault();
  };

  // Mute, solo and volume go to the mixer from the tap itself: the effect that also sends them runs
  // only after the card has re-rendered and painted, which takes a moment on a busy phone.
  const mixRef = useRef(mix);
  mixRef.current = mix;
  const takeLaneRef = useRef(takeLane);
  takeLaneRef.current = takeLane;
  const sendMixNow = (lanes: Record<string, Lane>, take: LaneMix) =>
    playerRef.current?.setMix([...Object.values(lanes), ...(recording.take ? [take] : [])]);
  const updateLane = (id: string, patch: Partial<LaneMix>) => {
    const prev = mixRef.current;
    if (!prev[id]) return;
    const next = { ...prev, [id]: { ...prev[id], ...patch } };
    mixRef.current = next;
    sendMixNow(next, takeLaneRef.current);
    setMix(next);
  };
  const updateTakeLane = (patch: Partial<LaneMix>) => {
    const next = { ...takeLaneRef.current, ...patch };
    takeLaneRef.current = next;
    sendMixNow(mixRef.current, next);
    setTakeLane(next);
  };

  // Keyboard fallback for drawing a loop: [ and ] set its start and end at the playhead.
  const setMarker = (which: 'a' | 'b') => {
    const position = playerRef.current?.position ?? 0;
    const other = which === 'a' ? markerB : markerA;
    if (which === 'a') setMarkerA(position);
    else setMarkerB(position);
    if (other !== null && normalizeLoop(other, position, duration)) setLoopOn(true);
  };

  const clearLoop = () => {
    setMarkerA(null);
    setMarkerB(null);
    setLoopOn(false);
  };

  const handleFiles = async (fileList: FileList | null) => {
    const files = Array.from(fileList ?? []);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (files.length === 0) return;
    const result = await importStems(files, (spread) =>
      showConfirmToast(
        `These stems differ in length by ${spread < 1 ? `${Math.round(spread * 1000)} ms` : `${spread.toFixed(1)} s`}, so they may not have been exported together and won't line up. Import anyway?`,
        { confirmLabel: 'Import' },
      ),
    );
    if (result.cancelled) return;
    if (result.imported > 0) toast.success(`Imported ${result.imported} stem${result.imported === 1 ? '' : 's'}`);
    if (result.failed.length > 0) toast.error(`Couldn't import: ${result.failed.join(', ')}`);
  };

  const handleDeleteStem = async (stem: SongStem) => {
    const what = isRecordedStem(stem) ? `“${stemTitle(stem)}”` : `the ${stemLabel(stem.name).toLowerCase()} stem`;
    const confirmed = await showConfirmToast(`Remove ${what}?`, { confirmLabel: 'Remove' });
    if (confirmed) await deleteStem(stem);
  };

  const handleDeleteAll = async () => {
    const confirmed = await showConfirmToast('Remove all stems from this song?', { confirmLabel: 'Remove all' });
    if (confirmed) await deleteAllStems();
  };

  const busy = progress !== null;
  const progressLabel = progress
    ? progress.phase === 'reading'
      ? 'Reading files…'
      : `${PROGRESS_VERBS[progress.phase]} ${Math.min(progress.done + 1, progress.total)} / ${progress.total}`
    : null;

  const recordButton = recording.phase === 'off' && stems.length > 0 && (
    <button
      type="button"
      className="stems-btn"
      onClick={() => void recording.open()}
      disabled={!ready || busy || Boolean(recording.unavailable)}
      title={recording.unavailable ?? 'Record your own part along with the stems'}
    >
      <Mic size={14} /> Record part
    </button>
  );

  const importControls = (canEdit || recordButton) && (
    <div className="stems-import">
      {recordButton}
      {canEdit && (
        <>
          <input
            ref={fileInputRef}
            type="file"
            accept={STEM_IMPORT_ACCEPT}
            multiple
            className="stems-file-input"
            onChange={(e) => void handleFiles(e.target.files)}
            aria-label="Stem files"
          />
          <button type="button" className="stems-btn" onClick={() => fileInputRef.current?.click()} disabled={busy}>
            <Upload size={14} /> {busy ? progressLabel : 'Import stems…'}
          </button>
        </>
      )}
      {canEdit && stems.length > 0 && !busy && (
        <button type="button" className="stems-btn stems-btn--quiet" onClick={() => void handleDeleteAll()} aria-label="Remove all stems" title="Remove all stems">
          <Trash2 size={14} />
        </button>
      )}
    </div>
  );

  // Clamped here too: a reload can change the length under a zoomed view.
  const shownViewStart = zoom > 1 ? Math.min(Math.max(0, viewStart), Math.max(0, duration - viewLength)) : 0;
  const detailOn = ready && zoom > 1 && viewLength <= DETAIL_MAX_VIEW_SECONDS;
  const take = recording.take;
  const detailLanes = useMemo(
    () => [
      ...stems.map((stem) => ({ id: stem.id, version: stem.downloadUrl })),
      ...(take ? [{ id: TAKE_STEM_ID, version: `${take.startSample}:${take.pcm.length}:${take.nudgeMs}` }] : []),
    ],
    [stems, take],
  );
  const detailFor = useWaveDetail(playerRef, detailLanes, { start: shownViewStart, end: shownViewStart + viewLength }, detailOn);
  const zoomStyle = { '--stems-zoom': zoom, '--stems-offset': duration > 0 ? shownViewStart / duration : 0 } as CSSProperties;
  const detail = (id: string, linear: boolean) =>
    detailFor(id).map((chunk) => <DetailWave key={chunk.start} chunk={chunk} duration={duration} linear={linear} />);

  // Your recorded parts, whose sections you can record again.
  const ownParts = stems
    .filter((stem) => isRecordedStem(stem) && Boolean(user) && stem.uploader?.id === user?.id && !failedIds.includes(stem.id))
    .map((stem) => ({ stem, title: stemTitle(stem) }));
  // A section chosen for recording follows the selection (and the part's latest settings).
  const { punch, setPunch, setSection } = recording;
  const punchIdle = recording.phase === 'off' || recording.phase === 'armed';
  useEffect(() => {
    if (!punch || !punchIdle) return;
    const stem = stems.find((s) => s.id === punch.stem.id);
    if (!loop || !stem) {
      setPunch(null);
      return;
    }
    if (loop.start !== punch.from || loop.end !== punch.to || stem !== punch.stem) setPunch({ stem, from: loop.start, to: loop.end });
  }, [punch, punchIdle, loop?.start, loop?.end, stems, setPunch]); // eslint-disable-line react-hooks/exhaustive-deps
  // A new part is recorded in the selection, when there is one.
  useEffect(() => {
    if (punchIdle) setSection(loop ? { from: loop.start, to: loop.end } : null);
  }, [punchIdle, loop?.start, loop?.end, setSection]); // eslint-disable-line react-hooks/exhaustive-deps

  /** What "Record" in a part's settings records into it: the selection, else the whole part again. */
  const againRange = (stem: SongStem) => {
    const start = stemStartSeconds(stem);
    const end = start + stem.durationMs / 1000;
    // The selection may be outside the part (verse 2 after verse 1): the part then grows.
    return loop ? { from: loop.start, to: loop.end, whole: false } : { from: start, to: end, whole: true };
  };
  // Opens the recorder on a section of one of your saved parts, at the pitch it was recorded at.
  const recordAgain = (stem: SongStem) => {
    const { from, to } = againRange(stem);
    if (!loop || loop.start !== from || loop.end !== to) {
      setMarkerA(from);
      setMarkerB(to);
      setLoopOn(false);
    }
    setTranspose(stem.recordTranspose ?? 0);
    setPunch({ stem, from, to });
    setExpandedId(null);
    if (recording.phase === 'off') void recording.open();
  };

  if (loading && stems.length === 0) {
    return <div className="song-stems"><p className="stems-hint">Loading stems…</p></div>;
  }

  if (stems.length === 0) {
    return (
      <div className="song-stems">
        <p className="stems-hint">
          No stems yet.{canEdit ? ' Import a stem ZIP (e.g. exported from StemDeck) or several audio files that line up.' : ''}
        </p>
        {error && <p className="stems-error" role="alert">{error}</p>}
        {importControls}
      </div>
    );
  }

  const shownLoop = draftLoop ? normalizeLoop(draftLoop.a, draftLoop.b, duration) : loop;
  const loopStyle = shownLoop && duration > 0
    ? { left: `${(shownLoop.start / duration) * 100}%`, width: `${((shownLoop.end - shownLoop.start) / duration) * 100}%` }
    : undefined;
  const loopActive = draftLoop !== null || loopOn;
  const loopRegion = loopStyle && (
    <div className={`stems-loop-region${loopActive ? ' stems-loop-region--on' : ''}`} style={loopStyle} />
  );
  // A lone [ / ] marker from the keyboard, waiting for its partner.
  const pendingMarker = loop ? null : markerA ?? markerB;


  return (
    <div className={`song-stems${zoom > 1 ? ' song-stems--zoomed' : ''}${detailOn ? ' song-stems--detail' : ''}`} ref={rootRef} style={zoomStyle}>
      <div className="stems-transport">
        <div className="stems-play-group">
          <button
            type="button"
            className={`stems-play${buffering ? ' stems-play--buffering' : ''}`}
            onClick={togglePlay}
            disabled={!ready || recording.phase === 'processing' || recording.phase === 'saving'}
            aria-label={recording.phase === 'recording' ? 'Stop recording' : playing ? 'Pause stems' : 'Play stems'}
          >
            {playing ? <Pause size={20} /> : <Play size={20} />}
          </button>
          {/* Loading shows in place of the time, buffering as a ring on the play button: nothing moves. */}
          <span className="stems-time">
            {loadProgress ? `Loading ${loadProgress.loaded}/${loadProgress.total}` : <span ref={timeRef}>0:00</span>}
          </span>
          <span className="stems-sr-only" role="status">
            {loadProgress ? `Loading stems ${loadProgress.loaded} of ${loadProgress.total}` : buffering ? 'Buffering' : ''}
          </span>
        </div>
      <fieldset className="stems-tempo-controls" disabled={recLocked}>
        {COARSE_POINTER ? (
          <>
            <HoldPicker label="Speed" options={SPEED_OPTIONS} value={speed} neutral={100} onChange={setSpeed} disabled={recLocked} />
            <HoldPicker label="Pitch" options={pitchOptions} value={transpose} neutral={0} onChange={setTranspose} disabled={recLocked} />
          </>
        ) : (
          <>
        <div className="stems-stepper" role="group" aria-label="Speed">
          <button
            type="button"
            className="stems-btn"
            onClick={() => setSpeed((s) => Math.max(MIN_SPEED_PERCENT, s - SPEED_STEP))}
            disabled={speed <= MIN_SPEED_PERCENT}
            aria-label="Slower"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className={`stems-btn stems-stepper-value${speed !== 100 ? ' stems-btn--active' : ''}`}
            onClick={() => setSpeed(100)}
            title="Reset speed"
            aria-label={`Speed ${speed}%${speed !== 100 ? ', reset' : ''}`}
          >
            {speed}%
          </button>
          <button
            type="button"
            className="stems-btn"
            onClick={() => setSpeed((s) => Math.min(MAX_SPEED_PERCENT, s + SPEED_STEP))}
            disabled={speed >= MAX_SPEED_PERCENT}
            aria-label="Faster"
          >
            <Plus size={14} />
          </button>
        </div>
        <div className="stems-stepper" role="group" aria-label="Pitch">
          <button
            type="button"
            className="stems-btn"
            onClick={() => setTranspose((t) => Math.max(-MAX_TRANSPOSE, t - 1))}
            disabled={transpose <= -MAX_TRANSPOSE}
            aria-label="Pitch down a semitone"
          >
            <Minus size={14} />
          </button>
          <button
            type="button"
            className={`stems-btn stems-stepper-value${transpose !== 0 ? ' stems-btn--active' : ''}`}
            onClick={() => setTranspose(0)}
            title="Reset pitch"
            aria-label={`${pitchLabel(transpose, songKey)}${transpose !== 0 ? ', reset' : ''}`}
          >
            {pitchShortLabel(transpose, songKey)}
          </button>
          <button
            type="button"
            className="stems-btn"
            onClick={() => setTranspose((t) => Math.min(MAX_TRANSPOSE, t + 1))}
            disabled={transpose >= MAX_TRANSPOSE}
            aria-label="Pitch up a semitone"
          >
            <Plus size={14} />
          </button>
        </div>
          </>
        )}
      </fieldset>
      </div>
      {/* Loop and match-chords: a small row of their own, only when there's something to show. */}
      {(ready || loop) && (
        <div className="stems-extras">
          {chartTranspose !== 0 && chartTranspose !== transpose && Math.abs(chartTranspose) <= MAX_TRANSPOSE && (
            <button type="button" className="stems-chip" onClick={() => setTranspose(chartTranspose)} disabled={recLocked}>
              Match chords ({pitchShortLabel(chartTranspose, songKey)})
            </button>
          )}
          {loop ? (
            <div className="stems-loop-chip" role="group" aria-label="Loop">
              <button
                type="button"
                className={`stems-chip${loopOn ? ' stems-chip--on' : ''}`}
                onClick={() => setLoopOn((on) => !on)}
                disabled={recLocked}
                aria-pressed={loopOn}
                aria-label={`Loop ${formatTime(loop.start)} to ${formatTime(loop.end)}`}
              >
                <Repeat size={12} /> {formatTime(loop.start)}–{formatTime(loop.end)}
              </button>
              <button type="button" className="stems-chip stems-chip--quiet" onClick={clearLoop} aria-label="Clear loop" disabled={recLocked}>
                <X size={12} />
              </button>
            </div>
          ) : null}
          {ready && (
            <div className="stems-zoom-controls" role="group" aria-label="Zoom">
              <button type="button" className="stems-chip stems-chip--quiet" onClick={() => zoomBy(1 / ZOOM_STEP)} disabled={zoom <= 1} aria-label="Zoom out">
                <ZoomOut size={14} />
              </button>
              {zoom > 1 && (
                <button type="button" className="stems-chip stems-chip--quiet" onClick={() => setView(1, 0)} title="Show the whole song">
                  {Math.round(viewLength)} s
                </button>
              )}
              <button type="button" className="stems-chip stems-chip--quiet" onClick={() => zoomBy(ZOOM_STEP)} disabled={zoom >= maxZoom} aria-label="Zoom in">
                <ZoomIn size={14} />
              </button>
              {loop && (
                <button
                  type="button"
                  className="stems-chip stems-chip--quiet"
                  onClick={() => {
                    const pad = (loop.end - loop.start) * 0.15 + 0.5;
                    setView(duration / (loop.end - loop.start + 2 * pad), (loop.start + loop.end) / 2);
                  }}
                  title="Zoom to the selection"
                >
                  Fit selection
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div
        className="stems-seek"
        role="slider"
        tabIndex={0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuetext="Playback position"
        aria-keyshortcuts="[ ]"
        title="Tap to seek, drag to loop"
        onKeyDown={handleSeekKey}
        {...waveHandlers}
      >
        <div className="stems-seek-track" />
        <SeekTicks duration={duration} />
        {loopRegion}
        {pendingMarker !== null && duration > 0 && (
          <div className="stems-seek-marker" style={{ left: `${(pendingMarker / duration) * 100}%` }} />
        )}
        <div className="stems-seek-fill" />
        {zoom > 1 && duration > 0 && (
          <div className="stems-seek-view" style={{ left: `${(shownViewStart / duration) * 100}%`, width: `${(viewLength / duration) * 100}%` }} />
        )}
        <div className="stems-playhead" />
      </div>


      <ul className="stems-lanes" ref={lanesRef}>
        {stems.map((stem) => {
          const lane = mix[stem.id] ?? defaultMix(stem);
          const failed = failedIds.includes(stem.id);
          const audible = anySolo ? lane.solo : !lane.muted;
          const recorded = isRecordedStem(stem);
          const mine = recorded && Boolean(user) && stem.uploader?.id === user?.id;
          const title = stemTitle(stem);
          const expanded = expandedId === stem.id;
          return (
            <li
              key={stem.id}
              className={`stems-lane${audible ? '' : ' stems-lane--silent'}${recorded ? ' stems-lane--recorded' : ''}${expanded ? ' stems-lane--open' : ''}`}
              style={{ '--stem-color': laneColor(stem) } as CSSProperties}
            >
              <div className="stems-lane-main">
                <button
                  type="button"
                  className="stems-lane-name"
                  onClick={() => setExpandedId((id) => (id === stem.id ? null : stem.id))}
                  aria-expanded={expanded}
                  aria-label={`${title} settings`}
                  title={recorded ? `${title}, recorded by ${stem.uploader?.displayName || 'a member'}` : stem.name}
                >
                  <span className="stems-lane-dot" aria-hidden="true" />
                  {stem.visibility === 'private' && <Lock size={11} aria-label="Only you hear this part" />}
                  <span className="stems-lane-title">{title}</span>
                  {lane.volume !== 1 && <span className="stems-lane-badge">{Math.round(lane.volume * 100)}%</span>}
                </button>
                <LaneToggles title={title} lane={lane} onChange={(patch) => updateLane(stem.id, patch)} />
                {failed ? (
                  <p className="stems-error stems-lane-error">
                    {recorded ? "Couldn't load this part." : `Couldn't load (${stem.mimeType}). Import it again as MP3, WAV or Opus.`}
                  </p>
                ) : (
                  <div className="stems-waveform" aria-hidden="true" {...waveHandlers}>
                    <div className="stems-zoom">
                      <div className="stems-waveform-part" style={recorded ? partStyle(stemStartSeconds(stem), stem.durationMs / 1000, duration) : undefined}>
                        {stem.waveformBars?.length ? <WaveformPath bars={stem.waveformBars} /> : <div className="stems-waveform-empty" />}
                      </div>
                      {detail(stem.id, recorded)}
                      {loopRegion}
                      <div className="stems-playhead" />
                    </div>
                  </div>
                )}
              </div>
              {expanded && (
                <div className="stems-lane-more">
                  {recorded && stem.uploader?.displayName && (
                    <p className="stems-hint">
                      Recorded by {stem.uploader.displayName}{stem.visibility === 'private' ? ', only you hear it' : ''}
                      {!mine && effectsSummary(stem.effects) && ` · Effects: ${effectsSummary(stem.effects)}`}
                    </p>
                  )}
                  <div className="stems-lane-more-row">
                    <VolumeSlider title={title} volume={lane.volume} onChange={(volume) => updateLane(stem.id, { volume })} />
                    {canEdit && (
                      <button
                        type="button"
                        className="stems-toggle stems-toggle--quiet"
                        onClick={() => void handleDeleteStem(stem)}
                        aria-label={recorded ? `Remove ${title}` : `Remove ${title} stem`}
                        disabled={busy}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                  {mine && (
                    <div className="stems-lane-more-row">
                      <button
                        type="button"
                        className="stems-btn"
                        onClick={() => recordAgain(stem)}
                        disabled={!ready || busy || Boolean(recording.unavailable) || !punchIdle || Boolean(recording.take)}
                        title={recording.unavailable ?? 'Plays a few seconds before the section, records it and stops at its end'}
                      >
                        <Mic size={14} />{' '}
                        {(() => {
                          const range = againRange(stem);
                          const span = `${formatTime(range.from)}–${formatTime(range.to)}`;
                          return range.whole ? 'Re-record the whole part'
                            : sectionOverlapsPart(stem, range.from, range.to) ? `Re-record ${span}` : `Add ${span} to this part`;
                        })()}
                      </button>
                    </div>
                  )}
                  {mine && (
                    <RecordedStemEditor
                      stem={stem}
                      onUpdate={(patch) => void updateStem(stem, patch)}
                      onNudgePreview={(ms) => playerRef.current?.setStemStart(stem.id, stemStartSeconds({ ...stem, nudgeMs: ms }))}
                      onEffectsPreview={(effects) => {
                        const clean = sanitizeEffects(effects);
                        sentEffectsRef.current.set(stem.id, JSON.stringify(clean));
                        playerRef.current?.setStemEffects(stem.id, clean);
                      }}
                    />
                  )}
                </div>
              )}
            </li>
          );
        })}
        {take && (() => {
          const audible = anySolo ? takeLane.solo : !takeLane.muted;
          const start = take.startSample / take.sampleRate + take.nudgeMs / 1000;
          return (
            <li
              className={`stems-lane stems-lane--recorded stems-lane--take stems-lane--open${audible ? '' : ' stems-lane--silent'}`}
              style={{ '--stem-color': '#c0392b' } as CSSProperties}
            >
              <div className="stems-lane-main">
                <span className="stems-lane-name">
                  <span className="stems-lane-dot" aria-hidden="true" />
                  <span className="stems-lane-title">{take.punch ? `${stemTitle(take.punch.stem)}, new` : 'New take'}</span>
                </span>
                <LaneToggles title="the new take" lane={takeLane} onChange={updateTakeLane} />
                <div className="stems-waveform" aria-hidden="true" {...waveHandlers}>
                  <div className="stems-zoom">
                    <div className="stems-waveform-part" style={partStyle(take.punch ? take.startSample / take.sampleRate : start, take.pcm.length / take.sampleRate, duration)}>
                      <WaveformPath bars={take.bars} />
                    </div>
                    {detail(TAKE_STEM_ID, true)}
                    {loopRegion}
                    <div className="stems-playhead" />
                  </div>
                </div>
              </div>
              <div className="stems-lane-more">
                <VolumeSlider title="New take" volume={takeLane.volume} onChange={(volume) => updateTakeLane({ volume })} />
                <NudgeSlider value={take.nudgeMs} onChange={recording.setNudge} />
              </div>
            </li>
          );
        })()}
      </ul>

      {/* Opens where "Record part" was tapped, right under the lanes, where the new take appears. */}
      <StemRecordPanel
        recording={recording}
        playerRef={playerRef}
        speed={speed}
        playing={playing}
        transpose={transpose}
        selection={loop}
        ownParts={ownParts}
      />

      {error && <p className="stems-error" role="alert">{error}</p>}
      {importControls}
    </div>
  );
}
