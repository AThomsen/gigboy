import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { StemPlayer } from '../lib/stemPlayer';
import type { RecordedAudioMeta, RecordedStemMeta, SongStem, StemVisibility } from '../lib/songStems';
import { sanitizeEffects } from '../lib/stems/stemEffects';
import { getMicrophoneUnavailableReason } from '../lib/mediaAccess';
import { markReloadUnsafe } from '../lib/reloadGuard';
import { readStoredString, writeStoredString } from '../lib/safeStorage';
import { setAudioSessionType } from '../lib/webAudio';
import { encodeOpusInWorker } from '../lib/stems/opusEncodeClient';
import { DELAY_PROMINENCE_THRESHOLD } from '../lib/stems/delayEstimate';
import {
  assembleTake,
  clampTakeStart,
  dbToGain,
  estimateLatencySeconds,
  isClearCalibration,
  measureRoundTrip,
  normalizationGainDb,
  peakLimitGainDb,
  reportedRoundTrip,
  SPLICE_FADE_SECONDS,
  spliceTake,
  trimTake,
} from '../lib/stems/recordTake';
import { computeWaveformPeaks } from '../utils/waveform';
import { STEM_WAVEFORM_BARS } from './useSongStems';

/** Player stem id of the take being reviewed (not saved yet). */
export const TAKE_STEM_ID = '__take';
/** Range of the sync nudge, in ms either way. */
export const NUDGE_RANGE_MS = 150;

const CALIBRATION_KEY = 'gigboy-record-latency-ms';
/** Whether, and how loud, you hear yourself while recording (kept between visits). */
const MONITOR_KEY = 'gigboy-record-monitor';

function readMonitor(): { on: boolean; level: number } {
  const raw = readStoredString(MONITOR_KEY);
  const [on, level] = (raw ?? '').split(':');
  const value = Number(level);
  return { on: on === '1', level: Number.isFinite(value) && value > 0 ? Math.min(2, value) : 1 };
}

/** Seconds of the song (the part being replaced included) played before a section is re-recorded. */
export const COUNT_IN_SECONDS = 4;
/**
 * Seconds recorded past the end of a section before recording stops on its own: room for the
 * round trip (what is sung at the end is heard by the mixer that much later) and the crossfade.
 */
const PUNCH_TAIL_SECONDS = 0.6;

/** A section of one of your recorded parts to record again (song seconds). */
export interface PunchTarget {
  stem: SongStem;
  from: number;
  to: number;
}

/** What a replaced section was made from, to splice it again after a sync nudge. */
interface PunchSource {
  stem: SongStem;
  old: Float32Array;
  oldStart: number;
  from: number;
  to: number;
  /** The new recording, in song time. */
  pcm: Float32Array;
  startSample: number;
}

/**
 * Corrections are kept per microphone: the same phone has a very different round trip with
 * AirPods (whose microphone is then in use) than with its own microphone and wired headphones.
 */
function calibrationKey(micLabel: string): string {
  return micLabel ? `${CALIBRATION_KEY}:${micLabel}` : CALIBRATION_KEY;
}

/** The correction (ms) on top of what the browser reports, or null when never measured or set. */
function readCalibrationMs(micLabel: string): number | null {
  const raw = readStoredString(calibrationKey(micLabel));
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.max(-500, Math.min(800, value)) : null;
}

/** How a take was put in sync. */
export interface TakeSync {
  /** `measured`: from playback the microphone picked up in this take; `calibrated`: from this
   *  device's correction; `estimated`: only what the browser reports. */
  source: 'measured' | 'calibrated' | 'estimated';
  /** Total delay taken off, in ms. */
  ms: number;
}

export interface RecordedTake {
  pcm: Float32Array;
  sampleRate: number;
  startSample: number;
  gainDb: number;
  bars: number[];
  transpose: number;
  speed: number;
  nudgeMs: number;
  sync: TakeSync;
  /** Set when the take is a part with a section replaced: `pcm` is then the whole new part. */
  punch?: PunchSource;
}

export type RecordingPhase = 'off' | 'arming' | 'armed' | 'recording' | 'processing' | 'review' | 'saving';

interface Options {
  playerRef: MutableRefObject<StemPlayer | null>;
  /** Stem transpose and speed (percent) now: what the take is recorded at. */
  transpose: number;
  speed: number;
  defaultLabel: string;
  saveRecordedStem: (blob: Blob, meta: RecordedStemMeta) => Promise<SongStem>;
  replaceStemAudio: (stem: SongStem, blob: Blob, meta: RecordedAudioMeta) => Promise<SongStem>;
}

/** The new part: the old one with the section spliced in (the new recording moved by `nudgeMs`). */
function splicePunch(source: PunchSource, rate: number, nudgeMs: number) {
  const takeStart = source.startSample + Math.round((nudgeMs / 1000) * rate);
  // Stopped early: only what was recorded replaces the old part.
  const recordedTo = takeStart + source.pcm.length - Math.ceil((SPLICE_FADE_SECONDS * rate) / 2);
  const to = Math.min(Math.round(source.to * rate), recordedTo);
  const from = Math.round(source.from * rate);
  if (to - from < rate * 0.1) return null;
  const spliced = spliceTake({ old: source.old, oldStart: source.oldStart, take: source.pcm, takeStart, from, to, fade: Math.round(SPLICE_FADE_SECONDS * rate) });
  // The old part's level, unless the new section would then clip.
  const gainDb = Math.min(source.stem.gainDb ?? 0, peakLimitGainDb(spliced.pcm));
  const gain = dbToGain(gainDb);
  const bars = computeWaveformPeaks(spliced.pcm.map((v) => v * gain), STEM_WAVEFORM_BARS, { normalize: false }).map((v) => Math.round(v * 1000) / 1000);
  return { ...spliced, gainDb, bars };
}

/** Effectively "the whole song": silences the part being replaced while its new version is reviewed. */
const WHOLE_SONG = { from: 0, to: 24 * 3600 };

export function useStemRecording({ playerRef, transpose, speed, defaultLabel, saveRecordedStem, replaceStemAudio }: Options) {
  const [phase, setPhase] = useState<RecordingPhase>('off');
  /** A section to record again instead of recording a new part (null: a new part). */
  const [punch, setPunch] = useState<PunchTarget | null>(null);
  const punchRef = useRef<PunchTarget | null>(null);
  /** A section (song seconds) to record a new part in: count-in, and only the section is kept. */
  const [section, setSection] = useState<{ from: number; to: number } | null>(null);
  /** The section the take under way stops at (a new part's, or the one being recorded again). */
  const spanRef = useRef<{ from: number; to: number } | null>(null);
  /** The part whose mute window this recorder set, to undo it. */
  const mutedRef = useRef<string | null>(null);
  const [take, setTake] = useState<RecordedTake | null>(null);
  const [label, setLabel] = useState('');
  const [visibility, setVisibility] = useState<StemVisibility>('band');
  /** Label of the microphone in use (calibration is stored per microphone). */
  const [micLabel, setMicLabel] = useState('');
  /** Correction for this microphone, or null when it has never been measured or set. */
  const [calibrationMs, setCalibrationMsState] = useState<number | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const [monitor, setMonitorState] = useState(readMonitor);
  const setMonitor = useCallback((next: { on: boolean; level: number }) => {
    setMonitorState(next);
    writeStoredString(MONITOR_KEY, `${next.on ? 1 : 0}:${next.level}`);
  }, []);
  // The player hears the microphone while the recorder is open (it forgets on disarm).
  useEffect(() => {
    if (phase === 'off' || phase === 'arming') return;
    playerRef.current?.setMonitor(monitor.on ? monitor.level : 0);
  }, [phase, monitor, playerRef]);
  const [error, setError] = useState<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const measureAbortRef = useRef<AbortController | null>(null);
  const unavailable = getMicrophoneUnavailableReason();

  const setCalibrationMs = useCallback((ms: number) => {
    const value = Math.round(Math.max(-500, Math.min(800, ms)));
    setCalibrationMsState(value);
    writeStoredString(calibrationKey(micLabel), String(value));
  }, [micLabel]);

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const close = useCallback(() => {
    const player = playerRef.current;
    // Only a player the recorder armed has anything to undo.
    if (player?.armed) {
      if (player.recording) void player.stopRecording();
      player.removeLocalStem(TAKE_STEM_ID);
      player.disarmRecording();
    }
    if (mutedRef.current) player?.setMuteWindow(mutedRef.current, null);
    mutedRef.current = null;
    punchRef.current = null;
    setPunch(null);
    stopStream();
    setTake(null);
    setPhase('off');
    setError(null);
  }, [playerRef, stopStream]);

  // Leaving the song (or the card) drops the microphone.
  useEffect(() => () => stopStream(), [stopStream]);

  // An unsaved take is lost on reload: ask first.
  useEffect(() => (take ? markReloadUnsafe() : undefined), [take]);

  /** Opens the recorder: asks for the microphone (call from a tap). */
  const open = useCallback(async () => {
    const player = playerRef.current;
    if (!player || unavailable) return;
    setError(null);
    setPhase('arming');
    // iOS: a `playback` session blocks the microphone; switch before asking for it.
    setAudioSessionType('play-and-record');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        // A part to mix, not a call: no processing that would change the sound or its level.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      if (playerRef.current !== player) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const labelOfMic = stream.getAudioTracks()[0]?.label ?? '';
      setMicLabel(labelOfMic);
      setCalibrationMsState(readCalibrationMs(labelOfMic));
      player.armRecording(stream);
      setLabel((current) => current || defaultLabel);
      setPhase('armed');
    } catch (err) {
      console.error('[StemRecording] Microphone access failed:', err);
      setError(err instanceof DOMException && err.name === 'NotAllowedError'
        ? 'Microphone access was blocked. Allow it in the browser settings to record.'
        : "Couldn't open the microphone.");
      setAudioSessionType('playback');
      setPhase('off');
    }
  }, [playerRef, unavailable, defaultLabel]);

  /**
   * Starts recording (call from a tap: it starts playback): a new part from the playhead, or with
   * a section chosen, the section again: the song plays from COUNT_IN_SECONDS before it, the old
   * part heard up to the section, and recording stops on its own at the section's end.
   */
  const start = useCallback(() => {
    const player = playerRef.current;
    if (!player?.armed) return;
    player.removeLocalStem(TAKE_STEM_ID);
    if (mutedRef.current) player.setMuteWindow(mutedRef.current, null);
    mutedRef.current = null;
    setTake(null);
    setError(null);
    const target = punch;
    punchRef.current = target;
    const span = target ?? section;
    spanRef.current = span ? { from: span.from, to: span.to } : null;
    if (span) {
      if (player.isPlaying) player.pause();
      if (target) {
        player.setMuteWindow(target.stem.id, { from: target.from, to: target.to });
        mutedRef.current = target.stem.id;
      }
      player.seek(Math.max(0, span.from - COUNT_IN_SECONDS));
    }
    player.startRecording();
    if (!player.isPlaying) player.play();
    setPhase('recording');
  }, [playerRef, punch, section]);

  /** Stops recording and puts the take in the mix for review. */
  const stop = useCallback(async () => {
    const player = playerRef.current;
    if (!player) return;
    player.pause();
    setPhase('processing');
    try {
      const input = await player.stopRecording();
      let sync: TakeSync = { source: 'estimated', ms: 0 };
      let latency = 0;
      if (input) {
        // Best: the playback the microphone picked up in this very take (speaker or leaky
        // headphones). It also calibrates this microphone for takes where nothing leaks through.
        const roundTrip = measureRoundTrip(input.batches, input.reference, input.inputRate);
        if (roundTrip) {
          latency = roundTrip.seconds + (input.latency.shifterLatency ?? 0);
          sync = { source: 'measured', ms: Math.round(latency * 1000) };
          setCalibrationMs((roundTrip.seconds - reportedRoundTrip(input.latency)) * 1000);
        } else {
          latency = estimateLatencySeconds({ ...input.latency, calibration: (calibrationMs ?? 0) / 1000 });
          sync = { source: calibrationMs === null ? 'estimated' : 'calibrated', ms: Math.round(latency * 1000) };
        }
      }
      const assembled = input ? assembleTake(input.batches, { inputRate: input.inputRate, stemRate: input.stemRate, latencySeconds: latency }) : null;
      if (!input || !assembled || assembled.pcm.length < input.inputRate * 0.2) {
        setError('Nothing was recorded. Is the microphone working?');
        setPhase('armed');
        return;
      }
      const { takeToSongTime } = await import('../lib/stems/takeToSongTime');
      const songTime = await takeToSongTime(assembled, input.stemRate);
      // Song-time start: the take's real-time start position is already in song samples.
      let { pcm, startSample } = clampTakeStart(songTime, assembled.startPosition);
      const target = punchRef.current;
      if (target) {
        const rate = input.stemRate;
        const decoded = await player.decodeStem(target.stem.id);
        const channels = decoded.channels;
        const old = channels.length > 1 ? channels[0].map((v, i) => (v + channels[1][i]) / 2) : channels[0];
        const source: PunchSource = { stem: target.stem, old, oldStart: Math.round(decoded.startSeconds * rate), from: target.from, to: target.to, pcm, startSample };
        const spliced = splicePunch(source, rate, 0);
        if (!spliced) {
          setError('Recording stopped before the section started. Nothing was replaced.');
          player.setMuteWindow(target.stem.id, null);
          mutedRef.current = null;
          setPhase('armed');
          return;
        }
        const recorded: RecordedTake = {
          pcm: spliced.pcm, sampleRate: rate, startSample: spliced.startSample, gainDb: spliced.gainDb, bars: spliced.bars,
          transpose, speed, nudgeMs: 0, sync, punch: source,
        };
        player.addLocalStem(TAKE_STEM_ID, { channels: [spliced.pcm], startSeconds: spliced.startSample / rate, recordTranspose: target.stem.recordTranspose ?? 0, gainDb: spliced.gainDb });
        player.setStemEffects(TAKE_STEM_ID, sanitizeEffects(target.stem.effects));
        // The new version stands in for the old one while you listen.
        player.setMuteWindow(target.stem.id, WHOLE_SONG);
        mutedRef.current = target.stem.id;
        player.seek(Math.max(0, target.from - COUNT_IN_SECONDS));
        setTake(recorded);
        setPhase('review');
        return;
      }
      // A new part in a section: only the section is kept.
      const span = spanRef.current;
      if (span) {
        const rate = input.stemRate;
        const trimmed = trimTake(pcm, startSample, span.from * rate, span.to * rate, SPLICE_FADE_SECONDS * rate);
        if (!trimmed || trimmed.pcm.length < rate * 0.1) {
          setError('Recording stopped before the section started.');
          setPhase('armed');
          return;
        }
        ({ pcm, startSample } = trimmed);
      }
      const gainDb = normalizationGainDb(pcm);
      const gain = dbToGain(gainDb);
      const bars = computeWaveformPeaks(pcm.map((v) => v * gain), STEM_WAVEFORM_BARS, { normalize: false }).map((v) => Math.round(v * 1000) / 1000);
      const recorded: RecordedTake = { pcm, sampleRate: input.stemRate, startSample, gainDb, bars, transpose, speed, nudgeMs: 0, sync };
      player.addLocalStem(TAKE_STEM_ID, { channels: [pcm], startSeconds: startSample / input.stemRate, recordTranspose: transpose, gainDb });
      player.seek(startSample / input.stemRate);
      setTake(recorded);
      setPhase('review');
    } catch (err) {
      console.error('[StemRecording] Failed to finish the take:', err);
      setError("Couldn't process the recording.");
      if (mutedRef.current) player.setMuteWindow(mutedRef.current, null);
      mutedRef.current = null;
      setPhase('armed');
    }
  }, [playerRef, calibrationMs, setCalibrationMs, transpose, speed]);

  // Recording a section stops on its own a moment after the section's end (or the song's).
  useEffect(() => {
    const target = spanRef.current;
    if (phase !== 'recording' || !target) return;
    const timer = setInterval(() => {
      const player = playerRef.current;
      if (!player) return;
      if (!player.isPlaying || player.position >= target.to + PUNCH_TAIL_SECONDS) {
        clearInterval(timer);
        void stop();
      }
    }, 50);
    return () => clearInterval(timer);
  }, [phase, playerRef, stop]);

  const setNudge = useCallback((nudgeMs: number) => {
    setTake((current) => {
      if (!current) return current;
      const player = playerRef.current;
      if (current.punch) {
        // Only the new section moves: splice it in again.
        const spliced = splicePunch(current.punch, current.sampleRate, nudgeMs);
        if (!spliced) return current;
        player?.addLocalStem(TAKE_STEM_ID, { channels: [spliced.pcm], startSeconds: spliced.startSample / current.sampleRate, recordTranspose: current.punch.stem.recordTranspose ?? 0, gainDb: spliced.gainDb });
        player?.setStemEffects(TAKE_STEM_ID, sanitizeEffects(current.punch.stem.effects));
        return { ...current, pcm: spliced.pcm, startSample: spliced.startSample, gainDb: spliced.gainDb, bars: spliced.bars, nudgeMs };
      }
      player?.setStemStart(TAKE_STEM_ID, (current.startSample / current.sampleRate) + nudgeMs / 1000);
      return { ...current, nudgeMs };
    });
  }, [playerRef]);

  const discard = useCallback(() => {
    playerRef.current?.removeLocalStem(TAKE_STEM_ID);
    if (mutedRef.current) playerRef.current?.setMuteWindow(mutedRef.current, null);
    mutedRef.current = null;
    setTake(null);
    setPhase(playerRef.current?.armed ? 'armed' : 'off');
  }, [playerRef]);

  /** Encodes the take as Opus and uploads it; the stem list then reloads the player. */
  const save = useCallback(async () => {
    if (!take) return;
    setPhase('saving');
    setError(null);
    try {
      const bytes = await encodeOpusInWorker(take.pcm.slice(), take.sampleRate);
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'audio/ogg' });
      if (take.punch) {
        await replaceStemAudio(take.punch.stem, blob, {
          startMs: (take.startSample / take.sampleRate) * 1000,
          nudgeMs: 0, // the nudge went into the splice
          durationMs: (take.pcm.length / take.sampleRate) * 1000,
          gainDb: take.gainDb,
          waveformBars: take.bars,
        });
        // The part's new file reloads the player; the old version's mute goes with it.
        mutedRef.current = null;
        punchRef.current = null;
        setPunch(null);
      } else await saveRecordedStem(blob, {
        label: label.trim() || defaultLabel,
        visibility,
        startMs: (take.startSample / take.sampleRate) * 1000,
        nudgeMs: take.nudgeMs,
        durationMs: (take.pcm.length / take.sampleRate) * 1000,
        recordTranspose: take.transpose,
        recordSpeed: take.speed,
        gainDb: take.gainDb,
        waveformBars: take.bars,
      });
      // Saving changes the stem list, which rebuilds the player: start over clean.
      playerRef.current?.disarmRecording();
      stopStream();
      setTake(null);
      setLabel('');
      setPhase('off');
    } catch (err) {
      console.error('[StemRecording] Failed to save the take:', err);
      setError(err instanceof Error ? err.message : "Couldn't save the part.");
      setPhase('review');
    }
  }, [take, label, defaultLabel, visibility, saveRecordedStem, replaceStemAudio, playerRef, stopStream]);

  /** Measures the round trip with sweeps over the speaker; saves the correction for this microphone. */
  const measureLatency = useCallback(async () => {
    const player = playerRef.current;
    if (!player?.armed) return;
    setMeasuring(true);
    setError(null);
    try {
      const abort = new AbortController();
      measureAbortRef.current = abort;
      const { best, inputPeak, cancelled } = await player.measureLatency(abort.signal);
      if (cancelled) return;
      if (best && isClearCalibration(best)) {
        setCalibrationMs((best.seconds - reportedRoundTrip(player.latencyParts())) * 1000);
        return;
      }
      const settings = streamRef.current?.getAudioTracks()[0]?.getSettings();
      console.warn('[StemRecording] Measurement failed', { best, inputPeak, settings });
      // The numbers help tell what went wrong when someone reports it.
      const peakDb = inputPeak > 0 ? Math.round(20 * Math.log10(inputPeak)) : -Infinity;
      const details = ` (mic peak ${Number.isFinite(peakDb) ? `${peakDb} dB` : 'silent'}, match ${best ? best.prominence.toFixed(1) : '–'} of ${DELAY_PROMINENCE_THRESHOLD} needed, echo cancellation ${settings?.echoCancellation === undefined ? 'unknown' : settings.echoCancellation ? 'on' : 'off'})`;
      if (settings?.echoCancellation === true) {
        setError(`The browser kept echo cancellation on, which removes the test sounds from the recording. Use the Sync slider on a take instead.${details}`);
      } else if (inputPeak < 0.003) {
        setError(`The microphone heard nothing. With headphones, hold an earbud right against their microphone while measuring; without, turn the volume up.${details}`);
      } else {
        setError(`The test sounds weren’t clear enough. Hold the earbud closer to the microphone, or try somewhere quieter.${details}`);
      }
    } catch (err) {
      console.error('[StemRecording] Latency measurement failed:', err);
      setError("Couldn't measure the latency.");
    } finally {
      measureAbortRef.current = null;
      setMeasuring(false);
    }
  }, [playerRef, setCalibrationMs]);

  /** Stops a measurement under way; nothing is changed. */
  const cancelMeasure = useCallback(() => {
    measureAbortRef.current?.abort();
  }, []);

  /** Total latency the next take is corrected by, in ms (what the browser reports + calibration). */
  const latencyMs = (() => {
    const player = playerRef.current;
    if (!player?.armed) return null;
    return Math.round(estimateLatencySeconds({ ...player.latencyParts(), calibration: (calibrationMs ?? 0) / 1000 }) * 1000);
  })();

  return {
    phase,
    take,
    punch,
    setPunch,
    section,
    setSection,
    monitor,
    setMonitor,
    label,
    setLabel,
    visibility,
    setVisibility,
    calibrationMs,
    setCalibrationMs,
    latencyMs,
    measuring,
    error,
    unavailable,
    open,
    close,
    start,
    stop,
    setNudge,
    discard,
    save,
    measureLatency,
    cancelMeasure,
  };
}

export type StemRecording = ReturnType<typeof useStemRecording>;
