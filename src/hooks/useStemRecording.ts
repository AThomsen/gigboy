import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { StemPlayer } from '../lib/stemPlayer';
import type { RecordedStemMeta, SongStem, StemVisibility } from '../lib/songStems';
import { getMicrophoneUnavailableReason } from '../lib/mediaAccess';
import { markReloadUnsafe } from '../lib/reloadGuard';
import { readStoredString, writeStoredString } from '../lib/safeStorage';
import { setAudioSessionType } from '../lib/webAudio';
import { encodeOpusInWorker } from '../lib/stems/opusEncodeClient';
import { DELAY_PROMINENCE_THRESHOLD } from '../lib/stems/delayEstimate';
import { assembleTake, clampTakeStart, dbToGain, estimateLatencySeconds, isClearCalibration, measureRoundTrip, normalizationGainDb, reportedRoundTrip } from '../lib/stems/recordTake';
import { computeWaveformPeaks } from '../utils/waveform';
import { STEM_WAVEFORM_BARS } from './useSongStems';

/** Player stem id of the take being reviewed (not saved yet). */
export const TAKE_STEM_ID = '__take';
/** Range of the sync nudge, in ms either way. */
export const NUDGE_RANGE_MS = 150;

const CALIBRATION_KEY = 'gigboy-record-latency-ms';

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
}

export type RecordingPhase = 'off' | 'arming' | 'armed' | 'recording' | 'processing' | 'review' | 'saving';

interface Options {
  playerRef: MutableRefObject<StemPlayer | null>;
  /** Stem transpose and speed (percent) now: what the take is recorded at. */
  transpose: number;
  speed: number;
  defaultLabel: string;
  saveRecordedStem: (blob: Blob, meta: RecordedStemMeta) => Promise<SongStem>;
}

export function useStemRecording({ playerRef, transpose, speed, defaultLabel, saveRecordedStem }: Options) {
  const [phase, setPhase] = useState<RecordingPhase>('off');
  const [take, setTake] = useState<RecordedTake | null>(null);
  const [label, setLabel] = useState('');
  const [visibility, setVisibility] = useState<StemVisibility>('band');
  /** Label of the microphone in use (calibration is stored per microphone). */
  const [micLabel, setMicLabel] = useState('');
  /** Correction for this microphone, or null when it has never been measured or set. */
  const [calibrationMs, setCalibrationMsState] = useState<number | null>(null);
  const [measuring, setMeasuring] = useState(false);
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

  /** Starts recording from the playhead (call from a tap: it starts playback). */
  const start = useCallback(() => {
    const player = playerRef.current;
    if (!player?.armed) return;
    player.removeLocalStem(TAKE_STEM_ID);
    setTake(null);
    setError(null);
    player.startRecording();
    if (!player.isPlaying) player.play();
    setPhase('recording');
  }, [playerRef]);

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
      const { pcm, startSample } = clampTakeStart(songTime, assembled.startPosition);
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
      setPhase('armed');
    }
  }, [playerRef, calibrationMs, setCalibrationMs, transpose, speed]);

  const setNudge = useCallback((nudgeMs: number) => {
    setTake((current) => {
      if (!current) return current;
      playerRef.current?.setStemStart(TAKE_STEM_ID, (current.startSample / current.sampleRate) + nudgeMs / 1000);
      return { ...current, nudgeMs };
    });
  }, [playerRef]);

  const discard = useCallback(() => {
    playerRef.current?.removeLocalStem(TAKE_STEM_ID);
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
      await saveRecordedStem(blob, {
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
  }, [take, label, defaultLabel, visibility, saveRecordedStem, playerRef, stopStream]);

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
