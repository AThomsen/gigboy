import { useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { Circle, Gauge, Headphones, Lock, Minus, Pause, Play, Plus, RotateCcw, Save, Square, Trash2, Users, X } from 'lucide-react';
import type { StemPlayer } from '../lib/stemPlayer';
import { COUNT_IN_SECONDS, type StemRecording } from '../hooks/useStemRecording';
import { sectionOverlapsPart, type SongStem } from '../lib/songStems';
import type { LoopRegion } from '../lib/stemPlayer';
import { showConfirmToast } from '../utils/toastDialogs';

interface Props {
  recording: StemRecording;
  playerRef: MutableRefObject<StemPlayer | null>;
  speed: number;
  /** Whether the stems are playing (the transport is far up the card; this panel has its own). */
  playing: boolean;
  /** Stem transpose now: a section is only replaced at the pitch its part was recorded at. */
  transpose: number;
  /** The selection (loop markers), which can be recorded again in one of your parts. */
  selection: LoopRegion | null;
  ownParts: Array<{ stem: SongStem; title: string }>;
}

const clock = (seconds: number) => {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
};

/** Seconds of the song played before the take when listening back. */
const LISTEN_LEAD_IN = 2;

/** Live microphone level, drawn straight to the DOM every frame. */
function InputMeter({ playerRef }: { playerRef: MutableRefObject<StemPlayer | null> }) {
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let frame = 0;
    let shown = 0;
    const draw = () => {
      const level = playerRef.current?.micLevel() ?? 0;
      // Fast attack, slow release, on a dB scale (−60…0 dBFS).
      const db = level > 0 ? Math.max(-60, 20 * Math.log10(level)) : -60;
      const target = (db + 60) / 60;
      shown = target > shown ? target : shown * 0.92 + target * 0.08;
      if (barRef.current) {
        barRef.current.style.width = `${Math.round(shown * 100)}%`;
        barRef.current.dataset.clip = level >= 0.99 ? 'true' : 'false';
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [playerRef]);
  return (
    <div className="stems-rec-meter" role="presentation" title="Microphone level">
      <div className="stems-rec-meter-bar" ref={barRef} />
    </div>
  );
}

export default function StemRecordPanel({ recording, playerRef, speed, playing, transpose, selection, ownParts }: Props) {
  const { phase, take, punch, section } = recording;
  const panelRef = useRef<HTMLElement>(null);
  const opened = phase !== 'off' && phase !== 'arming';
  // Bring the panel (and the take lane just above it) into view when it opens and after a take.
  useEffect(() => {
    if (opened) panelRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [opened, take]);
  if (phase === 'off') return null;
  if (phase === 'arming') return <p className="stems-hint" role="status">Opening the microphone…</p>;

  const isRecording = phase === 'recording';
  const busy = phase === 'processing' || phase === 'saving' || recording.measuring;
  const punchTitle = punch ? ownParts.find((p) => p.stem.id === punch.stem.id)?.title ?? 'your part' : '';
  // The new section must be sung against the same backing pitch as the rest of the part.
  const pitchMismatch = punch !== null && (punch.stem.recordTranspose ?? 0) !== transpose;
  const canRecord = !busy && !pitchMismatch;
  /** "Re-records 0:12–0:20 of Vocals" or, past the part's end, "Adds 0:12–0:20 to Vocals". */
  const punchDescription = (target: { stem: SongStem; from: number; to: number }, title: string, past: boolean) => {
    const span = `${clock(target.from)}–${clock(target.to)}`;
    return sectionOverlapsPart(target.stem, target.from, target.to)
      ? `${past ? 'Re-recorded' : 'Re-records'} ${span} of ${title}`
      : `${past ? 'Added' : 'Adds'} ${span} to ${title}`;
  };

  // Listen back from just before the take (from the playhead, if it's already inside the take).
  const toggleListen = () => {
    const player = playerRef.current;
    if (!player) return;
    if (player.isPlaying) {
      player.pause();
      return;
    }
    if (take) {
      const start = take.punch ? take.punch.from : take.startSample / take.sampleRate + take.nudgeMs / 1000;
      const end = take.punch ? take.punch.to + 1 : start + take.pcm.length / take.sampleRate;
      if (player.position < start - LISTEN_LEAD_IN || player.position >= end) player.seek(Math.max(0, start - LISTEN_LEAD_IN));
    }
    player.play();
  };

  // The test sounds are loud: never let them play straight into someone's ears.
  const handleMeasure = async () => {
    const confirmed = await showConfirmToast(
      'The test sounds are loud: take your earphones out of your ears first. To measure a headset, hold an earbud right against its microphone.',
      { confirmLabel: 'Start', cancelLabel: 'Cancel' },
    );
    if (confirmed) await recording.measureLatency();
  };

  const handleClose = async () => {
    if (take && !(await showConfirmToast('Discard the take you haven’t saved?', { confirmLabel: 'Discard' }))) return;
    recording.close();
  };

  return (
    <section className="stems-rec" aria-label="Record your part" ref={panelRef}>
      <div className="stems-rec-row">
        {isRecording ? (
          <button type="button" className="stems-btn stems-rec-btn stems-rec-btn--on" onClick={() => void recording.stop()}>
            <Square size={14} /> Stop
          </button>
        ) : (
          <button type="button" className="stems-btn stems-rec-btn" onClick={recording.start} disabled={!canRecord}>
            <Circle size={14} /> {take ? 'Retake' : punch || section ? 'Record section' : 'Record'}
          </button>
        )}
        <InputMeter playerRef={playerRef} />
        <button type="button" className="stems-btn stems-btn--quiet" onClick={() => void handleClose()} disabled={isRecording || busy} aria-label="Close recorder">
          <X size={14} />
        </button>
      </div>

      <div className="stems-rec-row">
        <button
          type="button"
          role="switch"
          aria-checked={recording.monitor.on}
          className={`stems-btn${recording.monitor.on ? ' stems-btn--active' : ''}`}
          onClick={() => recording.setMonitor({ ...recording.monitor, on: !recording.monitor.on })}
          title="Hear your microphone in your headphones while you record"
        >
          <Headphones size={14} /> Hear yourself
        </button>
        {recording.monitor.on && (
          <label className="stems-rec-nudge">
            <span className="stems-hint">{Math.round(recording.monitor.level * 100)}%</span>
            <input
              type="range"
              className="stems-volume"
              min={0.1}
              max={2}
              step={0.05}
              value={recording.monitor.level}
              onChange={(e) => recording.setMonitor({ on: true, level: Number(e.target.value) })}
              onDoubleClick={() => recording.setMonitor({ on: true, level: 1 })}
              aria-label="How loud you hear yourself"
            />
          </label>
        )}
      </div>
      {recording.monitor.on && (
        <p className="stems-hint">Headphones only: through the speaker it howls. You're heard a little late; that doesn't affect the take.</p>
      )}

      {phase === 'processing' && <p className="stems-hint" role="status">Preparing the take…</p>}
      {phase === 'saving' && <p className="stems-hint" role="status">Saving your part…</p>}

      {!take && !isRecording && selection && ownParts.length > 0 && (
        <div className="stems-rec-row" role="radiogroup" aria-label="What to record">
          <button
            type="button"
            role="radio"
            aria-checked={!punch}
            className={`stems-btn${!punch ? ' stems-btn--active' : ''}`}
            onClick={() => recording.setPunch(null)}
            disabled={busy}
          >
            New part
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={Boolean(punch)}
            className={`stems-btn${punch ? ' stems-btn--active' : ''}`}
            onClick={() => recording.setPunch({ stem: (punch ?? ownParts[0]).stem, from: selection.start, to: selection.end })}
            disabled={busy}
            title="Re-record the selection in one of your saved parts, or add it to one"
          >
            Existing part
          </button>
          {punch && ownParts.length > 1 && (
            <select
              className="stems-rec-input"
              value={punch.stem.id}
              onChange={(e) => {
                const part = ownParts.find((p) => p.stem.id === e.target.value);
                if (part) recording.setPunch({ ...punch, stem: part.stem });
              }}
              aria-label="Part to replace the section in"
              disabled={busy}
            >
              {ownParts.map((p) => <option key={p.stem.id} value={p.stem.id}>{p.title}</option>)}
            </select>
          )}
        </div>
      )}

      {!take && !isRecording && (
        <>
          <p className="stems-hint">
            <Headphones size={12} aria-hidden="true" /> Use headphones so the other stems don’t end up in your part.
            {punch
              ? ` ${punchDescription(punch, punchTitle, false)}: plays ${COUNT_IN_SECONDS} s before it (with your part) and stops at its end.`
              : section
                ? ` Records ${clock(section.from)}–${clock(section.to)} as a new part: plays ${COUNT_IN_SECONDS} s before it and stops at its end. Clear the selection to record from the playhead.`
                : ' Recording starts from the playhead.'}
          </p>
          {pitchMismatch && punch && (
            <p className="stems-error">
              {punchTitle} was recorded at a pitch of {(punch.stem.recordTranspose ?? 0) > 0 ? '+' : ''}{punch.stem.recordTranspose ?? 0} semitones.
              Set Pitch to that to record a section of it again.
            </p>
          )}
          {speed !== 100 && (
            <p className="stems-hint">Recording at {speed} %: the part is stretched back to full speed when you save it.</p>
          )}
          <div className="stems-rec-row" role="group" aria-label="Sync correction">
            <span className="stems-hint stems-rec-latency">
              {recording.calibrationMs === null
                ? `Sync ${recording.latencyMs ?? '–'} ms, estimated: tap Measure once for exact sync`
                : `Sync ${recording.latencyMs ?? '–'} ms, measured for this microphone`}
            </span>
            <div className="stems-stepper">
              <button type="button" className="stems-btn" onClick={() => recording.setCalibrationMs((recording.calibrationMs ?? 0) - 5)} aria-label="Correct 5 ms less">
                <Minus size={14} />
              </button>
              <button type="button" className="stems-btn" onClick={() => recording.setCalibrationMs((recording.calibrationMs ?? 0) + 5)} aria-label="Correct 5 ms more">
                <Plus size={14} />
              </button>
            </div>
            {recording.measuring ? (
              <button type="button" className="stems-btn" onClick={recording.cancelMeasure} aria-label="Cancel measuring">
                <X size={14} /> Cancel
              </button>
            ) : (
              <button
                type="button"
                className="stems-btn stems-btn--quiet"
                onClick={() => void handleMeasure()}
                disabled={busy}
                title="Plays short, loud test sounds and listens for them"
              >
                <Gauge size={14} /> Measure
              </button>
            )}
          </div>
          <p className="stems-hint">
            {recording.measuring
              ? 'Playing test sounds… Keep the earbud against the microphone, or the phone still.'
              : 'Measure plays short, loud test sounds and listens for them.'}
          </p>
        </>
      )}

      {take && phase !== 'processing' && (
        <>
          <p className="stems-hint" role="status">
            {take.sync.source === 'measured'
              ? `Synced from this take: the microphone heard the playback ${take.sync.ms} ms late.`
              : take.sync.source === 'calibrated'
                ? `Synced with this microphone's measured delay (${take.sync.ms} ms).`
                : `Sync is estimated (${take.sync.ms} ms). If it's off, use the Sync slider, or Measure before the next take.`}
          </p>
          {take.punch ? (
            <p className="stems-hint">
              {punchDescription(take.punch, ownParts.find((p) => p.stem.id === take.punch?.stem.id)?.title ?? 'your part', true)}.
              Nothing changes until you save.
            </p>
          ) : (
          <>
          <label className="stems-rec-field">
            <span className="stems-hint">Name</span>
            <input
              type="text"
              className="stems-rec-input"
              value={recording.label}
              maxLength={80}
              onChange={(e) => recording.setLabel(e.target.value)}
              disabled={phase === 'saving'}
            />
          </label>
          <div className="stems-rec-row" role="radiogroup" aria-label="Who hears this part">
            <button
              type="button"
              role="radio"
              aria-checked={recording.visibility === 'band'}
              className={`stems-btn${recording.visibility === 'band' ? ' stems-btn--active' : ''}`}
              onClick={() => recording.setVisibility('band')}
            >
              <Users size={14} /> Band
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={recording.visibility === 'private'}
              className={`stems-btn${recording.visibility === 'private' ? ' stems-btn--active' : ''}`}
              onClick={() => recording.setVisibility('private')}
            >
              <Lock size={14} /> Only me
            </button>
          </div>
          </>
          )}
          <div className="stems-rec-row">
            <button
              type="button"
              className="stems-btn"
              onClick={toggleListen}
              disabled={busy}
              aria-label={playing ? 'Pause' : 'Listen to the take'}
            >
              {playing ? <Pause size={14} /> : <Play size={14} />} {playing ? 'Pause' : 'Listen'}
            </button>
            <button type="button" className="stems-btn stems-btn--active" onClick={() => void recording.save()} disabled={busy}>
              <Save size={14} /> {take.punch ? 'Save to part' : 'Save part'}
            </button>
            <button type="button" className="stems-btn stems-btn--quiet" onClick={recording.start} disabled={!canRecord}>
              <RotateCcw size={14} /> Retake
            </button>
            <button type="button" className="stems-btn stems-btn--quiet" onClick={recording.discard} disabled={busy}>
              <Trash2 size={14} /> Discard
            </button>
          </div>
        </>
      )}

      {recording.error && <p className="stems-error" role="alert">{recording.error}</p>}
    </section>
  );
}
