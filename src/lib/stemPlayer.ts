import { setAudioSessionType } from './webAudio';
import { chunksAhead, MAX_BUSES, type LoopRegion as SampleLoop } from './stems/mixCore';
import { StemDecoderClient } from './stems/stemDecoderProtocol';
import { requestPersistentStorage } from './stems/stemCache';
import type { MixerCommand, MixerMessage, MixerReport, MixerStemConfig, TapMessage } from './stems/stemMixer.worklet';
import { calibrationSignal } from './stems/calibrationSignal';
import type { StemEffectSettings } from './stems/stemEffects';
import { analyzeRoundTrip, type InputBatch, type LatencyParts, type ReferenceBatch, type RoundTripAnalysis } from './stems/recordTake';
import type { StreamInfo } from './stems/streamDecoder';
import { correctionSemitones, createPitchShifter } from './stems/pitchShift';
import type { StretchNode } from 'signalsmith-stretch';

/**
 * Multitrack player for a song's stems, built to play long songs with many stems on phones:
 *
 * - Stem files stay compressed in the Cache API (stems/stemCache.ts).
 * - A worker decodes only the next few seconds of each stem (stems/streamDecoder.ts), with the
 *   encoder delay trimmed so sample 0 is the true start of every stem.
 * - One AudioWorklet mixes all stems at the same integer sample position (stems/mixCore.ts), so
 *   they're sample-locked; a stem that isn't decoded yet holds the playhead for all of them.
 *
 * Only ~16 s of PCM per stem is in memory at once, instead of the whole song.
 *
 * Speed and pitch: the mixer plays faster or slower (varispeed, which also moves the pitch), and
 * a pitch shifter after it (stems/pitchShift.ts) cancels that pitch change and adds the
 * transpose. The shifter is only added to the signal path on the first change, then stays in.
 *
 * Recorded parts: a part recorded at transpose +2 must be shifted by (transpose − 2), not by the
 * transpose. Stems are grouped on mixer output buses by the transpose they were recorded at, and
 * each bus gets its own shifter (all with the same latency, so the buses stay in sync).
 *
 * Recording: the mixer also takes the microphone as its input and sends it back tagged with the
 * song position it was playing at that moment (stems/recordTake.ts places the take from that).
 */

export interface LaneMix {
  id: string;
  volume: number;
  muted: boolean;
  solo: boolean;
}

/** An A–B loop in seconds. */
export interface LoopRegion {
  start: number;
  end: number;
}

/** Shortest loop the player accepts, in seconds. */
export const MIN_LOOP_SECONDS = 0.05;

/** Seconds of audio per decoded chunk. */
const CHUNK_SECONDS = 4;
/** Seconds of audio kept decoded ahead of the playhead (in play order, following the loop). */
const LOOKAHEAD_SECONDS = 12;
/** Chunk decodes in flight per stem. */
const MAX_IN_FLIGHT = 2;
/** An underrun shorter than this (a seek, a loop jump) isn't shown as buffering. */
const BUFFERING_GRACE_MS = 250;
/** Seconds of decoded audio kept behind the mixer's reported position, as a safety margin. */
const KEEP_BEHIND_SECONDS = 0.5;
/** A playing AudioContext whose clock stands still this long (ms) is treated as stopped. */
const STALL_MS = 1500;
/** At a play tap, a clock that hasn't moved for this long (ms) means the context has stopped. */
const PLAY_STALL_MS = 500;
/** How often (ms) the clock is sampled while paused and on screen. */
const IDLE_SAMPLE_MS = 250;
/**
 * Paused this long (ms), the AudioContext is suspended: a running context keeps the audio
 * hardware, the mixer and the pitch shifters working on silence, which drains a phone's battery.
 */
const IDLE_SUSPEND_MS = 5000;
/** Decode failures in a row after which a stem is dropped, so the others keep playing. */
const MAX_DECODE_FAILURES = 3;

/** Speed range, in percent of the recorded tempo. */
export const MIN_SPEED_PERCENT = 50;
export const MAX_SPEED_PERCENT = 150;
/** Transpose range, in semitones either way. */
export const MAX_TRANSPOSE = 12;

/** Plays back `samples` earlier than `position`, following the loop backwards across its start. */
export function rewind(position: number, samples: number, loop: SampleLoop | null): number {
  const p = position - samples;
  if (loop && position >= loop.start && position < loop.end && p < loop.start && loop.end > loop.start) {
    return loop.end - ((loop.start - p) % (loop.end - loop.start));
  }
  return Math.max(0, p);
}

/** Gain per lane: when any lane is soloed only soloed lanes play (solo beats a lane's own mute); otherwise muted lanes are silent. */
export function effectiveGains(lanes: LaneMix[]): Record<string, number> {
  const anySolo = lanes.some((lane) => lane.solo);
  const gains: Record<string, number> = {};
  for (const lane of lanes) {
    const audible = anySolo ? lane.solo : !lane.muted;
    gains[lane.id] = audible ? Math.max(0, lane.volume) : 0;
  }
  return gains;
}

/** Orders and clamps two marker times into a loop region, or null when it would be too short. */
export function normalizeLoop(a: number, b: number, duration: number): LoopRegion | null {
  const clamp = (t: number) => Math.min(Math.max(0, t), duration);
  const start = clamp(Math.min(a, b));
  const end = clamp(Math.max(a, b));
  return end - start >= MIN_LOOP_SECONDS ? { start, end } : null;
}

/** The most common sample rate among the stems (stems at another rate can't be sample-locked). */
export function pickSampleRate(rates: number[]): number | null {
  const counts = new Map<number, number>();
  for (const rate of rates) counts.set(rate, (counts.get(rate) ?? 0) + 1);
  let best: number | null = null;
  for (const [rate, count] of counts) if (best === null || count > (counts.get(best) ?? 0)) best = rate;
  return best;
}

export interface StemSource {
  id: string;
  url: string;
  /** Song time (seconds) where the stem's audio starts; recorded parts rarely start at 0. */
  startSeconds?: number;
  /** Stem transpose the part was recorded at (semitones). */
  recordTranspose?: number;
  /** Fixed playback gain in dB (a recorded part's normalization). */
  gainDb?: number;
  /** A recorded part's effects. */
  effects?: StemEffectSettings | null;
}

/** Audio held in memory instead of decoded from a file: an unsaved take, the calibration clicks. */
export interface LocalStem {
  /** PCM per channel at the player's sample rate (`StemPlayer.sampleRate`). */
  channels: Float32Array[];
  startSeconds: number;
  recordTranspose: number;
  gainDb?: number;
}

/** Microphone input captured while recording, ready for stems/recordTake.ts. */
export interface CapturedInput {
  batches: InputBatch[];
  /** What was sent to the speakers meanwhile, on the same clock (for measuring the round trip). */
  reference: ReferenceBatch[];
  inputRate: number;
  stemRate: number;
  latency: LatencyParts;
}

export interface StemPlayerCallbacks {
  /** Called every animation frame while playing, and after seeks/pauses. */
  onPosition?: (seconds: number) => void;
  /** Called when playback starts or stops (including reaching the end). */
  onPlayingChange?: (playing: boolean) => void;
  /** Called when playback is waiting for audio to be decoded (or stops waiting). */
  onBuffering?: (buffering: boolean) => void;
  /** Called when a stem keeps failing to decode and has been taken out of the mix. */
  onStemFailed?: (stemId: string) => void;
  /** Called when the pitch shifter couldn't be loaded: speed changes then move the pitch too. */
  onPitchShiftFailed?: () => void;
}

interface Lane {
  info: StreamInfo;
  /** Chunks the worklet holds. */
  resident: Set<number>;
  inFlight: Set<number>;
  failures: number;
  /** Song sample of the stem's first sample. */
  startSample: number;
  recordTranspose: number;
  baseGain: number;
  bus: number;
  effects?: StemEffectSettings | null;
  /** In-memory audio (no decoder): chunks are cut from it. */
  local?: Float32Array[];
  /** Song samples [from, to) where the lane is silent. */
  mute?: { from: number; to: number } | null;
  /** Waveform detail by chunk (see chunkPeaks). */
  peaks?: Map<number, Promise<Float32Array | null>>;
}

function newLane(info: StreamInfo, extra: Partial<Lane> = {}): Lane {
  return { info, resident: new Set(), inFlight: new Set(), failures: 0, startSample: 0, recordTranspose: 0, baseGain: 1, bus: 0, ...extra };
}

/** Recorded (Opus) parts play at any rate: they're resampled to the uploaded stems' rate. */
function isResamplable(info: StreamInfo): boolean {
  return info.format === 'opus';
}

const CALIBRATION_ID = '__calibration';

/** Resolution of waveform detail (chunkPeaks), in peaks per second. */
export const PEAKS_PER_SECOND = 100;

/** Peak of every 1/PEAKS_PER_SECOND s of `channels`, times `gain`, capped at 1. */
export function chunkToPeaks(channels: Float32Array[], rate: number, gain = 1): Float32Array {
  const length = channels[0]?.length ?? 0;
  const per = rate / PEAKS_PER_SECOND;
  const peaks = new Float32Array(Math.ceil(length / per));
  for (const data of channels) {
    for (let i = 0; i < length; i++) {
      const bin = Math.floor(i / per);
      const a = Math.abs(data[i]) * gain;
      if (a > peaks[bin]) peaks[bin] = a;
    }
  }
  for (let i = 0; i < peaks.length; i++) peaks[i] = Math.min(1, peaks[i]);
  return peaks;
}

function createAudioContext(sampleRate: number): AudioContext {
  try {
    // At the stems' own rate the mixer needs no resampling; the browser converts the final mix.
    return new AudioContext({ sampleRate, latencyHint: 'playback' });
  } catch {
    return new AudioContext({ latencyHint: 'playback' });
  }
}

export class StemPlayer {
  private client: StemDecoderClient | null = null;
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private lanes = new Map<string, Lane>();
  private stemRate = 44100;
  private chunkSize = 44100 * CHUNK_SECONDS;
  private totalSamples = 0;
  private loop: SampleLoop | null = null;
  private mix: LaneMix[] = [];
  private playing = false;
  private lastReport: MixerReport | null = null;
  private frame: number | null = null;
  private bufferingTimer: ReturnType<typeof setTimeout> | null = null;
  private buffering = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private speedPercent = 100;
  private bpm: number | null = null;
  private masterVolume = 1;
  /** Whether the current AudioContext has been running (so a stop since is an interruption). */
  private contextRan = false;
  private transpose = 0;
  /** Pitch shifter per bus, once loaded. */
  private shifters: Array<Promise<StretchNode | null> | undefined> = [];
  /** The shifter of each bus, while it's in the signal path. */
  private shifting: Array<StretchNode | null> = [];
  /** Shifters are in the signal path (they stay once added). */
  private shiftActive = false;
  /** Seconds of audio inside the pitch shifters while they're in the signal path. */
  private shiftLatency = 0;
  private pitchFailed = false;
  /** Transpose each bus's stems were recorded at; bus 0 is always 0. */
  private busTranspose: number[] = [0];
  private mic: {
    stream: MediaStream;
    source: MediaStreamAudioSourceNode | null;
    analyser: AnalyserNode | null;
    /** Live monitoring: the microphone straight to the speakers (not into the tap, which the sync is measured on). */
    monitor: GainNode | null;
  } | null = null;
  /** Level the microphone is heard at while armed (0: not at all). */
  private monitorLevel = 0;
  private levelBuffer: Float32Array<ArrayBuffer> | null = null;
  private captured: InputBatch[] | null = null;
  private reference: ReferenceBatch[] | null = null;
  /** Answers still due after `record: off` (mixer and tap). */
  private stopsPending = 0;
  private recordStopped: (() => void) | null = null;
  /** Records what goes to the speakers while recording (see stem-tap in the worklet). */
  private tap: AudioWorkletNode | null = null;
  duration = 0;

  constructor(private readonly callbacks: StemPlayerCallbacks = {}) {}

  /** While measuring, the transport runs silently underneath; the UI keeps showing where it was. */
  private measuring = false;

  /** Position, playing and buffering callbacks, held back while measuring. */
  private get transport(): StemPlayerCallbacks {
    return this.measuring ? {} : this.callbacks;
  }

  /**
   * Opens every stem (downloading and caching it on first use) and prepares the mixer. Returns
   * the ids of stems that couldn't be opened or don't share the other stems' sample rate.
   */
  async load(stems: StemSource[], onProgress?: (loaded: number, total: number) => void): Promise<{ failed: string[] }> {
    try {
      return await this.open(stems, onProgress);
    } catch (err) {
      // dispose() during loading (the card closed, the song changed) isn't an error.
      if (this.disposed) return { failed: [] };
      throw err;
    }
  }

  private async open(stems: StemSource[], onProgress?: (loaded: number, total: number) => void): Promise<{ failed: string[] }> {
    requestPersistentStorage();
    const client = new StemDecoderClient();
    this.client = client;
    onProgress?.(0, stems.length);
    const results = await client.open(stems.map((s) => ({ stemId: s.id, url: s.url })), onProgress);
    if (this.disposed) return { failed: [] };

    const failed = results.filter((r) => !r.info).map((r) => r.stemId);
    for (const r of results) if (r.error) console.error(`[StemPlayer] Failed to open stem ${r.stemId}: ${r.error}`);
    const opened = results.filter((r): r is { stemId: string; info: StreamInfo } => Boolean(r.info));
    // Recorded (Opus) parts are resampled to whatever rate the uploaded stems have.
    const fixed = opened.filter((r) => !isResamplable(r.info));
    const rate = pickSampleRate((fixed.length ? fixed : opened).map((r) => r.info.sampleRate));
    if (rate === null) return { failed };
    const bySource = new Map(stems.map((s) => [s.id, s]));
    for (const r of opened) {
      let info = r.info;
      if (info.sampleRate !== rate && isResamplable(info)) {
        try {
          info = await client.retarget(r.stemId, rate);
        } catch (err) {
          console.error(`[StemPlayer] Failed to resample ${r.stemId}:`, err);
        }
        if (this.disposed) return { failed: [] };
      }
      if (info.sampleRate !== rate) {
        console.error(`[StemPlayer] Stem ${r.stemId} is ${info.sampleRate} Hz; the others are ${rate} Hz.`);
        failed.push(r.stemId);
        continue;
      }
      const source = bySource.get(r.stemId);
      this.lanes.set(r.stemId, newLane(info, {
        startSample: Math.max(0, Math.round((source?.startSeconds ?? 0) * rate)),
        recordTranspose: source?.recordTranspose ?? 0,
        baseGain: Math.pow(10, (source?.gainDb ?? 0) / 20),
        effects: source?.effects ?? null,
      }));
    }

    this.stemRate = rate;
    this.chunkSize = rate * CHUNK_SECONDS;
    this.assignBuses();
    this.updateLength();

    const ctx = createAudioContext(rate);
    this.ctx = ctx;
    await this.attach(ctx, 0);
    return { failed };
  }

  /**
   * Adds the mixer to `ctx` and gives it the current state: the stems and their gains, speed,
   * loop, volume and playhead, and plays if the player is playing. Decoded audio is sent by the
   * refill that follows.
   */
  private async attach(ctx: AudioContext, position: number): Promise<void> {
    const { default: workletUrl } = await import('./stems/stemMixer.worklet.ts?worker&url');
    await ctx.audioWorklet.addModule(workletUrl);
    if (this.disposed || this.ctx !== ctx) return;
    const node = new AudioWorkletNode(ctx, 'stem-mixer', {
      numberOfInputs: 1,
      numberOfOutputs: MAX_BUSES,
      outputChannelCount: Array.from({ length: MAX_BUSES }, () => 2),
    });
    const tap = new AudioWorkletNode(ctx, 'stem-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    tap.connect(ctx.destination); // silent; keeps the tap running
    tap.port.onmessage = (event: MessageEvent<TapMessage>) => this.onTapMessage(event.data);
    for (let bus = 0; bus < MAX_BUSES; bus++) {
      node.connect(ctx.destination, bus);
      node.connect(tap, bus, 0);
    }
    node.port.onmessage = (event: MessageEvent<MixerMessage>) => this.onMessage(event.data);
    this.node = node;
    this.tap = tap;
    this.connectMic();

    this.contextRan = ctx.state === 'running';
    if (!this.playing) this.goIdle();
    let lastState = ctx.state;
    ctx.onstatechange = () => {
      if (ctx.state === 'running') this.contextRan = true;
      // Our own idle suspend landing just after a play tap isn't an interruption: play resumes it.
      const ours = ctx.state === 'suspended' && this.idleSuspending === ctx;
      if (ctx.state !== 'suspended') this.idleSuspending = null;
      // iOS interrupts audio for calls, Siri, other apps: show it as paused.
      if (lastState === 'running' && ctx.state !== 'running' && this.playing && !ours) this.pause();
      lastState = ctx.state;
    };

    const gains = effectiveGains(this.mix);
    this.send({ type: 'tempo', bpm: this.bpm }); // before the stems, so their echo starts on the beat
    this.send({
      type: 'config',
      chunkSize: this.chunkSize,
      stemRate: this.stemRate,
      totalSamples: this.totalSamples,
      stems: [...this.lanes].map(([id, lane]) => this.stemConfig(id, lane, gains[id] ?? 1)),
    });
    this.send({ type: 'speed', percent: this.speedPercent });
    if (this.masterVolume !== 1) this.send({ type: 'master', value: this.masterVolume });
    if (this.loop) this.send({ type: 'loop', loop: this.loop });
    if (position > 0) this.send({ type: 'seek', position });
    if (this.playing) this.send({ type: 'play' });
    void this.applyPitch();
    this.refill();
  }

  /**
   * Swaps a stuck AudioContext for a new one (called from the play tap, so iOS lets the new one
   * start). After another app has used the audio (Spotify, a call), iOS can leave the context
   * suspended or "interrupted" for good: resume() does nothing, the mixer never runs, and play
   * sits at its position without a sound. The decoder and the stem files are kept; the decoded
   * audio, which lived in the old mixer, is decoded again.
   */
  private replaceContext(): void {
    const old = this.ctx;
    if (!old) return;
    console.warn(`[StemPlayer] The AudioContext is ${old.state} and didn't come back; replacing it.`);
    const position = this.positionSamples;
    old.onstatechange = null;
    if (this.node) {
      this.node.port.onmessage = null;
      this.node.port.close();
      this.node.disconnect();
      this.node = null;
    }
    this.dropTap();
    this.dropShifters();
    if (this.mic) {
      this.mic.source = null;
      this.mic.analyser = null;
      this.mic.monitor = null;
    }
    for (const lane of this.lanes.values()) lane.resident.clear();
    this.contextRan = false;
    this.clock = null;
    this.suspendedIdle = null;
    this.idleSuspending = null;

    const ctx = createAudioContext(this.stemRate);
    this.ctx = ctx;
    if (ctx.state !== 'running') void ctx.resume().catch(() => {});
    if (old.state !== 'closed') void old.close().catch(() => {});
    this.setLocalPosition(position);
    this.attach(ctx, position).catch((err: unknown) => {
      console.error('[StemPlayer] Failed to set up a new AudioContext:', err);
      if (this.ctx === ctx) this.pause();
    });
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  /** Playhead in stem samples, interpolated between the mixer's reports. */
  private get positionSamples(): number {
    const report = this.lastReport;
    if (!report) return 0;
    if (!report.playing || report.underrun || !this.ctx) return report.position;
    let p = report.position + Math.max(0, this.ctx.currentTime - report.time) * this.samplesPerSecond;
    const loop = this.loop;
    if (loop && report.position < loop.end && p >= loop.end) p = loop.start + ((p - loop.start) % (loop.end - loop.start));
    return Math.min(Math.floor(p), this.totalSamples);
  }

  /** Stem samples played per second of real time. */
  private get samplesPerSecond(): number {
    return (this.stemRate * this.speedPercent) / 100;
  }

  /** Position of the audio being heard now, in seconds (the pitch shifter delays it a little). */
  get position(): number {
    const samples = this.positionSamples;
    const delay = this.shiftActive && this.lastReport?.playing ? Math.round(this.shiftLatency * this.samplesPerSecond) : 0;
    return (delay > 0 ? rewind(samples, delay, this.loop) : samples) / this.stemRate;
  }

  /** Playback speed as a fraction of the recorded tempo (1 = as recorded); the pitch is kept. */
  setSpeed(speed: number): void {
    const percent = Math.round(Math.min(MAX_SPEED_PERCENT, Math.max(MIN_SPEED_PERCENT, speed * 100)));
    if (percent === this.speedPercent) return;
    // Re-anchor the interpolated playhead so it doesn't jump when its rate changes.
    const position = this.positionSamples;
    this.speedPercent = percent;
    this.send({ type: 'speed', percent });
    if (this.lastReport) this.lastReport = { ...this.lastReport, position, time: this.ctx?.currentTime ?? 0 };
    void this.applyPitch();
    this.refill();
  }

  /** Shifts the pitch by whole semitones, keeping the tempo. */
  setTranspose(semitones: number): void {
    const value = Math.round(Math.min(MAX_TRANSPOSE, Math.max(-MAX_TRANSPOSE, semitones)));
    if (value === this.transpose) return;
    this.transpose = value;
    void this.applyPitch();
  }

  /** Shift (semitones) bus `bus` needs now. */
  private busCorrection(bus: number): number {
    return correctionSemitones(this.transpose - (this.busTranspose[bus] ?? 0), this.speedPercent);
  }

  /** Buses some stem plays on. */
  private usedBuses(): number[] {
    const used = new Set<number>([0]);
    for (const lane of this.lanes.values()) used.add(lane.bus);
    return [...used].sort((a, b) => a - b);
  }

  /**
   * Puts a pitch shifter on every used bus, each with its bus's shift. They stay in once added,
   * even back at normal speed and pitch: taking one out drops the audio inside it (a skip) and
   * putting it back starts it empty (a gap), so only the first change has a short gap. All used
   * buses get one, even one that needs no shift, so every bus has the same delay.
   */
  private async applyPitch(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || !this.node || this.disposed) return;
    const used = this.usedBuses();
    if (!this.shiftActive && used.every((bus) => Math.abs(this.busCorrection(bus)) < 0.01)) return;
    this.shiftActive = true;
    await Promise.all(used.map((bus) => this.applyBusPitch(ctx, bus)));
  }

  private async applyBusPitch(ctx: AudioContext, bus: number): Promise<void> {
    this.shifters[bus] ??= createPitchShifter(ctx).catch((err: unknown) => {
      console.error('[StemPlayer] Failed to load the pitch shifter:', err);
      if (!this.pitchFailed) {
        this.pitchFailed = true;
        this.callbacks.onPitchShiftFailed?.();
      }
      return null;
    });
    const shifter = await this.shifters[bus];
    const node = this.node;
    if (!shifter || !node || this.disposed || this.ctx !== ctx) return;
    // Another change may have come in while the shifter was loading; apply the latest.
    void shifter.schedule({ active: true, semitones: this.busCorrection(bus) });
    if (this.shifting[bus]) return;
    this.shifting[bus] = shifter;
    node.disconnect(ctx.destination, bus);
    node.connect(shifter, bus, 0);
    shifter.connect(ctx.destination);
    // The tap hears what the speakers get: after the shifter.
    if (this.tap) {
      node.disconnect(this.tap, bus);
      shifter.connect(this.tap);
    }
    this.shiftLatency = await shifter.latency();
  }

  private dropTap(): void {
    if (!this.tap) return;
    this.tap.port.onmessage = null;
    this.tap.port.close();
    this.tap.disconnect();
    this.tap = null;
  }

  private dropShifters(): void {
    for (const shifter of this.shifting) shifter?.disconnect();
    this.shifting = [];
    this.shifters = [];
    this.shiftActive = false;
    this.shiftLatency = 0;
  }

  /** Groups stems on buses by the transpose they were recorded at (bus 0: transpose 0). */
  private assignBuses(): void {
    const transposes = [0];
    for (const lane of this.lanes.values()) {
      let bus = transposes.indexOf(lane.recordTranspose);
      if (bus === -1 && transposes.length < MAX_BUSES) {
        transposes.push(lane.recordTranspose);
        bus = transposes.length - 1;
      }
      if (bus === -1) console.warn(`[StemPlayer] Too many recorded transposes; a part recorded at ${lane.recordTranspose} plays unshifted.`);
      lane.bus = Math.max(0, bus);
    }
    this.busTranspose = transposes;
  }

  private updateLength(): void {
    this.totalSamples = Math.max(0, ...[...this.lanes.values()].map((l) => l.startSample + l.info.totalSamples));
    this.duration = this.totalSamples / this.stemRate;
  }

  private stemConfig(id: string, lane: Lane, gain: number): MixerStemConfig {
    return {
      id,
      channels: lane.info.channels,
      totalSamples: lane.info.totalSamples,
      gain,
      startSample: lane.startSample,
      bus: lane.bus,
      baseGain: lane.baseGain,
      effects: lane.effects ?? null,
      mute: lane.mute ?? null,
    };
  }

  /**
   * Silences a stem over song time [from, to) seconds (null: heard throughout). For re-recording a
   * section of a part: the old take is heard up to where the new one starts.
   */
  setMuteWindow(id: string, window: { from: number; to: number } | null): void {
    const lane = this.lanes.get(id);
    if (!lane) return;
    const rate = this.stemRate;
    lane.mute = window ? { from: Math.round(window.from * rate), to: Math.round(window.to * rate) } : null;
    this.send({ type: 'mute', stemId: id, window: lane.mute });
  }

  /** Where a stem sits in the song, in seconds; null when there's no such stem. */
  stemSpan(id: string): { startSeconds: number; seconds: number } | null {
    const lane = this.lanes.get(id);
    if (!lane) return null;
    return { startSeconds: lane.startSample / this.stemRate, seconds: lane.info.totalSamples / this.stemRate };
  }

  /** Seconds of audio per decoded chunk (the unit chunkPeaks works in). */
  get chunkSeconds(): number {
    return CHUNK_SECONDS;
  }

  /** Decodes `count` of a stem's own samples from `from` (at the player's rate). */
  private async decodeRange(id: string, lane: Lane, from: number, count: number): Promise<Float32Array[]> {
    const length = Math.max(0, Math.min(count, lane.info.totalSamples - from));
    if (lane.local) return lane.local.map((c) => c.slice(from, from + length));
    if (!this.client) throw new Error('The stems are not loaded.');
    return this.client.decode(id, from, length);
  }

  /** A stem's whole audio at the player's rate (mono parts have one channel), and where it starts. */
  async decodeStem(id: string): Promise<{ channels: Float32Array[]; startSeconds: number }> {
    const lane = this.lanes.get(id);
    if (!lane) throw new Error('No such stem.');
    const total = lane.info.totalSamples;
    const channels = Array.from({ length: lane.info.channels }, () => new Float32Array(total));
    for (let from = 0; from < total; from += this.chunkSize) {
      const part = await this.decodeRange(id, lane, from, this.chunkSize);
      part.forEach((data, c) => channels[c]?.set(data.subarray(0, total - from), from));
    }
    return { channels, startSeconds: lane.startSample / this.stemRate };
  }

  /** One waveform detail job at a time, so they never crowd out decoding for playback. */
  private peakQueue: Promise<unknown> = Promise.resolve();

  /**
   * Waveform detail of chunk `index` of a stem: the peak (0–1, the part's gain applied) of every
   * 1/PEAKS_PER_SECOND s. Decoded on demand for a zoomed-in view and kept; null if it fails.
   */
  chunkPeaks(id: string, index: number): Promise<Float32Array | null> {
    const lane = this.lanes.get(id);
    if (!lane || index < 0 || index * this.chunkSize >= lane.info.totalSamples) return Promise.resolve(null);
    lane.peaks ??= new Map();
    const cached = lane.peaks.get(index);
    if (cached) return cached;
    const job = this.peakQueue.then(async () => {
      if (this.disposed || this.lanes.get(id) !== lane) return null;
      const channels = await this.decodeRange(id, lane, index * this.chunkSize, this.chunkSize);
      return chunkToPeaks(channels, this.stemRate, lane.baseGain);
    }).catch((err: unknown) => {
      console.warn(`[StemPlayer] No waveform detail for ${id} chunk ${index}:`, err);
      lane.peaks?.delete(index);
      return null;
    });
    this.peakQueue = job;
    lane.peaks.set(index, job);
    return job;
  }

  /** Changes a recorded part's effects while it plays. */
  setStemEffects(id: string, effects: StemEffectSettings | null): void {
    const lane = this.lanes.get(id);
    if (!lane) return;
    lane.effects = effects;
    this.send({ type: 'effects', stemId: id, effects });
  }

  /** The song's tempo (beats per minute), which the echo on recorded parts follows. */
  setTempo(bpm: number | null | undefined): void {
    const value = bpm && Number.isFinite(bpm) && bpm > 0 ? bpm : null;
    if (value === this.bpm) return;
    this.bpm = value;
    this.send({ type: 'tempo', bpm: value });
  }

  /** The rate stems play at: in-memory audio for `addLocalStem` must be at this rate. */
  get sampleRate(): number {
    return this.stemRate;
  }

  /**
   * Adds audio held in memory (an unsaved take) to the mix, or replaces it. Chunks are cut from
   * it as the playhead needs them, like decoded ones.
   */
  addLocalStem(id: string, stem: LocalStem): void {
    if (this.disposed) return;
    if (this.lanes.has(id)) this.removeLocalStem(id);
    const lane = newLane(
      { sampleRate: this.stemRate, channels: stem.channels.length, totalSamples: stem.channels[0]?.length ?? 0, format: 'wav' },
      {
        startSample: Math.max(0, Math.round(stem.startSeconds * this.stemRate)),
        recordTranspose: stem.recordTranspose,
        baseGain: Math.pow(10, (stem.gainDb ?? 0) / 20),
        local: stem.channels,
      },
    );
    this.lanes.set(id, lane);
    this.assignBuses();
    this.updateLength();
    const gain = effectiveGains(this.mix)[id] ?? 1;
    this.send({ type: 'addStem', stem: this.stemConfig(id, lane, gain), totalSamples: this.totalSamples });
    // A new bus may have been added: re-send every stem's bus.
    for (const [otherId, other] of this.lanes) {
      if (otherId !== id) this.send({ type: 'layout', stemId: otherId, startSample: other.startSample, bus: other.bus });
    }
    void this.applyPitch();
    this.refill();
  }

  removeLocalStem(id: string): void {
    const lane = this.lanes.get(id);
    if (!lane?.local) return;
    this.lanes.delete(id);
    this.send({ type: 'removeStem', stemId: id });
    this.updateLength();
  }

  /** Moves a stem in the song (a sync nudge of a recorded part), keeping its decoded audio. */
  setStemStart(id: string, startSeconds: number): void {
    const lane = this.lanes.get(id);
    if (!lane) return;
    lane.startSample = Math.max(0, Math.round(startSeconds * this.stemRate));
    this.updateLength();
    this.send({ type: 'layout', stemId: id, startSample: lane.startSample, bus: lane.bus });
    this.refill();
  }

  /** Latency parts the browser reports for the current output and microphone. */
  latencyParts(): LatencyParts {
    const ctx = this.ctx;
    const track = this.mic?.stream.getAudioTracks()[0];
    const settings = track?.getSettings() as (MediaTrackSettings & { latency?: number }) | undefined;
    return {
      outputLatency: ctx?.outputLatency,
      baseLatency: ctx?.baseLatency,
      inputLatency: settings?.latency,
      shifterLatency: this.shiftActive ? this.shiftLatency : 0,
    };
  }

  /**
   * Feeds the microphone into the mixer. Call before recording, from a tap (iOS needs the
   * play-and-record session). The caller owns the stream and stops its tracks.
   */
  armRecording(stream: MediaStream): void {
    this.disarmRecording();
    setAudioSessionType('play-and-record');
    this.mic = { stream, source: null, analyser: null, monitor: null };
    this.connectMic();
    this.wakeIdle(); // the input meter needs a running context
  }

  disarmRecording(): void {
    if (!this.mic) return;
    this.send({ type: 'record', on: false });
    this.mic.source?.disconnect();
    this.mic.analyser?.disconnect();
    this.mic.monitor?.disconnect();
    this.mic = null;
    this.captured = null;
    setAudioSessionType('playback');
    if (!this.playing) this.goIdle();
  }

  get armed(): boolean {
    return this.mic !== null;
  }

  private connectMic(): void {
    const ctx = this.ctx;
    const mic = this.mic;
    if (!ctx || !this.node || !mic || mic.source) return;
    mic.source = ctx.createMediaStreamSource(mic.stream);
    mic.source.connect(this.node, 0, 0);
    if (typeof ctx.createAnalyser === 'function') {
      mic.analyser = ctx.createAnalyser();
      mic.analyser.fftSize = 2048;
      mic.source.connect(mic.analyser);
    }
    mic.monitor = ctx.createGain();
    mic.monitor.gain.value = this.measuring ? 0 : this.monitorLevel;
    mic.source.connect(mic.monitor);
    mic.monitor.connect(ctx.destination);
  }

  /**
   * Hear the microphone live while the recorder is open, at `level` (0 turns it off). It's heard
   * a little late (the device's input and output delay), and only belongs in headphones.
   */
  setMonitor(level: number): void {
    this.monitorLevel = Math.max(0, Math.min(2, level));
    this.applyMonitor();
  }

  private applyMonitor(): void {
    const monitor = this.mic?.monitor;
    if (!monitor || !this.ctx) return;
    // Silent while measuring: the test sounds must reach the microphone only through the air.
    monitor.gain.setTargetAtTime(this.measuring ? 0 : this.monitorLevel, this.ctx.currentTime, 0.01);
  }

  /** Peak level (0–1) of the microphone over the last ~40 ms, for an input meter. */
  micLevel(): number {
    const analyser = this.mic?.analyser;
    if (!analyser) return 0;
    if (this.levelBuffer?.length !== analyser.fftSize) this.levelBuffer = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(this.levelBuffer);
    let peak = 0;
    for (let i = 0; i < this.levelBuffer.length; i++) peak = Math.max(peak, Math.abs(this.levelBuffer[i]));
    return peak;
  }

  /** Starts capturing microphone input; play() starts the song. */
  startRecording(): void {
    if (!this.mic) throw new Error('The microphone is not armed.');
    this.captured = [];
    this.reference = [];
    this.send({ type: 'record', on: true });
    this.tap?.port.postMessage({ type: 'record', on: true });
  }

  get recording(): boolean {
    return this.captured !== null;
  }

  /** Stops capturing and returns what came in (null when not recording). */
  async stopRecording(): Promise<CapturedInput | null> {
    const batches = this.captured;
    const reference = this.reference ?? [];
    if (!batches || !this.ctx) return null;
    this.stopsPending = this.tap ? 2 : 1;
    const stopped = new Promise<void>((resolve) => {
      this.recordStopped = resolve;
      setTimeout(resolve, 500); // a stuck context never answers
    });
    this.send({ type: 'record', on: false });
    this.tap?.port.postMessage({ type: 'record', on: false });
    await stopped;
    this.recordStopped = null;
    this.captured = null;
    this.reference = null;
    return { batches, reference, inputRate: this.ctx.sampleRate, stemRate: this.stemRate, latency: this.latencyParts() };
  }

  /**
   * Measures the round trip from the output back into the microphone with frequency sweeps, the
   * other stems silent: over the speaker, or with headphones an earbud held to their microphone.
   * Plays from the current position. Returns the match and how loud the microphone heard it.
   */
  async measureLatency(signal?: AbortSignal): Promise<RoundTripAnalysis & { cancelled?: boolean }> {
    if (!this.mic || !this.ctx) throw new Error('The microphone is not armed.');
    const rate = this.stemRate;
    if (this.playing) this.pause();
    const start = this.positionSamples;
    const sounds = calibrationSignal(rate);
    const mix = this.mix;
    this.measuring = true;
    this.applyMonitor();
    this.setMix([...mix.map((lane) => ({ ...lane, muted: true, solo: false })), { id: CALIBRATION_ID, volume: 1, muted: false, solo: false }]);
    // On bus 0, which already has its shifter if any: a new bus's shifter could arrive mid-measurement.
    this.addLocalStem(CALIBRATION_ID, { channels: [sounds], startSeconds: start / rate, recordTranspose: 0 });
    try {
      this.startRecording();
      this.play();
      // Runs until the test sounds are done, or until cancelled.
      const cancelled = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), (sounds.length / rate) * 1000 + 900);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(true); }, { once: true });
      });
      this.pause();
      const input = await this.stopRecording();
      if (cancelled) return { best: null, inputPeak: 0, cancelled: true };
      return input ? analyzeRoundTrip(input.batches, input.reference, input.inputRate, 'phat') : { best: null, inputPeak: 0 };
    } finally {
      this.captured = null;
      this.reference = null;
      this.removeLocalStem(CALIBRATION_ID);
      this.setMix(mix);
      this.seek(start / rate);
      this.measuring = false;
      this.applyMonitor();
      this.callbacks.onPosition?.(start / rate);
    }
  }

  /** Must be called from the tap/click handler so Safari lets the context resume. */
  play(): void {
    const ctx = this.ctx;
    if (!ctx || !this.node || this.playing || this.lanes.size === 0) return;
    setAudioSessionType(this.mic ? 'play-and-record' : 'playback');
    // At the end, the mixer rewinds to the start on 'play'. Ask for the start here rather than
    // after its next report: that report never comes while the context is suspended (iOS
    // suspends it in the background), and the song's start was dropped when it ended.
    const restart = !this.loop && this.positionSamples >= this.totalSamples;
    if (restart) this.setLocalPosition(0);
    this.playing = true;
    this.transport.onPlayingChange?.(true);
    this.stopIdle();
    if (this.suspendedIdle === ctx && (ctx.state === 'suspended' || ctx.state === 'running')) {
      // Suspended by us while paused: resume it. If iOS won't let it run again (another app took
      // the audio meanwhile), the clock watch pauses within STALL_MS and the next tap replaces it.
      this.suspendedIdle = null;
      this.clock = null;
      void ctx.resume().catch(() => {});
      this.send({ type: 'play' });
      if (restart) this.refill();
    } else if (this.contextRan && (ctx.state !== 'running' || this.isStalled(ctx, PLAY_STALL_MS))) {
      // It ran before and has stopped since: suspended in the background, interrupted by another
      // app, or stopped by iOS while the screen was locked (still claiming to be running, with a
      // frozen clock). A new context starts reliably; resuming this one doesn't on iOS.
      this.replaceContext();
    } else {
      if (ctx.state !== 'running') void ctx.resume().catch(() => {});
      this.send({ type: 'play' });
      if (restart) this.refill();
    }
    this.tick();
  }

  pause(): void {
    if (!this.playing) return;
    const position = this.positionSamples;
    this.playing = false;
    this.send({ type: 'pause' });
    this.setLocalPosition(position);
    this.setBuffering(false);
    this.stopTicking();
    this.goIdle();
    this.transport.onPlayingChange?.(false);
  }

  seek(seconds: number): void {
    const target = Math.max(0, Math.min(Math.round(seconds * this.stemRate), this.totalSamples));
    this.send({ type: 'seek', position: target });
    this.setLocalPosition(target);
    this.refill();
  }

  /** Sets (or clears, with null) the A–B loop. Takes effect immediately while playing. */
  setLoop(loop: LoopRegion | null): void {
    this.loop = loop ? { start: Math.round(loop.start * this.stemRate), end: Math.round(loop.end * this.stemRate) } : null;
    this.send({ type: 'loop', loop: this.loop });
    if (this.loop && this.positionSamples >= this.loop.end) this.setLocalPosition(this.loop.start);
    this.refill();
  }

  setMix(mix: LaneMix[]): void {
    this.mix = mix;
    this.send({ type: 'gains', gains: effectiveGains(mix) });
  }

  setMasterVolume(volume: number): void {
    this.masterVolume = Math.max(0, volume);
    this.send({ type: 'master', value: this.masterVolume });
  }

  /** Stops playback, closes the AudioContext and the decoder, and drops all decoded audio. */
  dispose(): void {
    this.disposed = true;
    this.stopIdle();
    this.playing = false;
    this.stopTicking();
    if (this.bufferingTimer) clearTimeout(this.bufferingTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.mic?.source?.disconnect();
    this.mic = null;
    this.node?.port.close();
    this.node?.disconnect();
    this.node = null;
    this.dropTap();
    this.dropShifters();
    this.client?.dispose();
    this.client = null;
    this.lanes.clear();
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {});
  }

  /** When the current context's clock last moved, while playing. */
  private clock: { ctx: AudioContext; time: number; since: number } | null = null;
  private idleSampler: ReturnType<typeof setInterval> | null = null;
  private idleSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  /** The context this player suspended while paused; play resumes it rather than replacing it. */
  private suspendedIdle: AudioContext | null = null;
  /** Set from the idle suspend until the context next changes state to something else. */
  private idleSuspending: AudioContext | null = null;
  /** A context whose clock stopped while playing; the next play replaces it. */
  private stalled: AudioContext | null = null;

  private send(command: MixerCommand, transfer: Transferable[] = []): void {
    this.node?.port.postMessage(command, transfer);
  }

  private setLocalPosition(position: number): void {
    this.lastReport = {
      type: 'state',
      position,
      time: this.ctx?.currentTime ?? 0,
      playing: this.playing,
      underrun: false,
      ended: false,
    };
    this.transport.onPosition?.(position / this.stemRate);
  }

  private onMessage(message: MixerMessage): void {
    if (this.disposed) return;
    if (message.type === 'input') {
      this.captured?.push({ position: message.position, speed: message.speed, frame: message.frame, frames: message.frames });
      return;
    }
    if (message.type === 'recordStopped') {
      this.onRecordStopped();
      return;
    }
    this.onReport(message);
  }

  private onTapMessage(message: TapMessage): void {
    if (this.disposed) return;
    if (message.type === 'reference') this.reference?.push({ frame: message.frame, frames: message.frames });
    else this.onRecordStopped();
  }

  private onRecordStopped(): void {
    this.stopsPending -= 1;
    if (this.stopsPending <= 0) this.recordStopped?.();
  }

  private onReport(report: MixerReport): void {
    this.lastReport = report;
    if (report.ended && this.playing) {
      this.playing = false;
      this.stopTicking();
      this.goIdle();
      this.setBuffering(false);
      this.transport.onPlayingChange?.(false);
      this.transport.onPosition?.(this.duration);
    }
    this.setBuffering(this.playing && report.underrun);
    this.refill();
  }

  /** Reports buffering only once the mixer has waited for audio longer than the grace period. */
  private setBuffering(waiting: boolean): void {
    if (!waiting) {
      if (this.bufferingTimer) clearTimeout(this.bufferingTimer);
      this.bufferingTimer = null;
      if (this.buffering) {
        this.buffering = false;
        this.transport.onBuffering?.(false);
      }
      return;
    }
    if (this.bufferingTimer || this.buffering) return;
    this.bufferingTimer = setTimeout(() => {
      this.bufferingTimer = null;
      this.buffering = true;
      this.transport.onBuffering?.(true);
    }, BUFFERING_GRACE_MS);
  }

  /**
   * Chunks a stem needs now, in play order: from a little before the mixer's last reported
   * position to LOOKAHEAD_SECONDS ahead. This deliberately uses the reported position, not the
   * interpolated one: the estimate runs slightly ahead of the mixer, and dropping a chunk the
   * mixer is still finishing makes it wait for a re-decode — an audible gap.
   */
  private neededChunks(lane: Lane): number[] {
    const reported = this.lastReport?.position ?? 0;
    const margin = Math.round(this.stemRate * KEEP_BEHIND_SECONDS);
    const loop = this.loop;
    // Inside a loop, "behind" the loop start is the loop end, which the window already covers.
    const from = loop && reported >= loop.start && reported - margin < loop.start ? loop.start : Math.max(0, reported - margin);
    // Faster playback eats through the lookahead faster; keep the same lead in real time.
    const lookahead = Math.round(this.stemRate * LOOKAHEAD_SECONDS * Math.max(1, this.speedPercent / 100)) + margin;
    return chunksAhead(from, lookahead, this.chunkSize, this.totalSamples, loop, lane.startSample, lane.info.totalSamples);
  }

  /** Drops chunks that are no longer ahead of the playhead and requests the missing ones. */
  private refill(): void {
    const client = this.client;
    if (this.disposed || !client || !this.node) return;
    for (const [id, lane] of this.lanes) {
      const needed = this.neededChunks(lane);
      const keep = new Set(needed);
      for (const k of [...lane.resident]) {
        if (!keep.has(k)) {
          lane.resident.delete(k);
          this.send({ type: 'drop', stemId: id, index: k });
        }
      }
      if (lane.local) {
        for (const k of needed) {
          if (lane.resident.has(k)) continue;
          lane.resident.add(k);
          const channels = lane.local.map((c) => c.slice(k * this.chunkSize, (k + 1) * this.chunkSize));
          this.send({ type: 'chunk', stemId: id, index: k, channels }, channels.map((c) => c.buffer));
        }
        continue;
      }
      // Decodes for chunks a seek has left behind don't hold up the new position.
      let busy = needed.filter((k) => lane.inFlight.has(k)).length;
      for (const k of needed) {
        if (busy >= MAX_IN_FLIGHT) break;
        if (lane.resident.has(k) || lane.inFlight.has(k)) continue;
        busy += 1;
        lane.inFlight.add(k);
        client
          .decode(id, k * this.chunkSize, this.chunkSize)
          .then((channels) => {
            lane.inFlight.delete(k);
            lane.failures = 0;
            if (this.disposed || this.lanes.get(id) !== lane) return;
            // The playhead may have moved on while this chunk was decoding.
            // No mixer while a stuck context is being replaced: the chunk is decoded again for the new one.
            if (this.node && this.neededChunks(lane).includes(k)) {
              lane.resident.add(k);
              this.send({ type: 'chunk', stemId: id, index: k, channels }, channels.map((c) => c.buffer));
            }
            this.refill();
          })
          .catch((err: unknown) => {
            lane.inFlight.delete(k);
            if (this.disposed || this.lanes.get(id) !== lane) return;
            console.error(`[StemPlayer] Failed to decode ${id} chunk ${k}:`, err);
            lane.failures += 1;
            if (lane.failures >= MAX_DECODE_FAILURES) {
              // Without this the mixer would wait for the stem forever ("Buffering…").
              this.lanes.delete(id);
              this.send({ type: 'removeStem', stemId: id });
              this.callbacks.onStemFailed?.(id);
              this.refill();
              return;
            }
            this.retryTimer ??= setTimeout(() => {
              this.retryTimer = null;
              this.refill();
            }, 1000);
          });
      }
    }
  }

  /**
   * Whether `ctx`'s clock has stood still for STALL_MS. iOS can stop a context's rendering (with
   * the screen locked, after another app used the audio) while it keeps reporting 'running'.
   */
  private isStalled(ctx: AudioContext, ms: number): boolean {
    if (this.stalled === ctx) return true;
    this.sampleClock();
    const clock = this.clock;
    return Boolean(clock && clock.ctx === ctx && ctx.currentTime === clock.time && performance.now() - clock.since > ms);
  }

  /** Notes when the current context's clock last moved. */
  private sampleClock(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const clock = this.clock;
    if (!clock || clock.ctx !== ctx || ctx.currentTime !== clock.time) {
      this.clock = { ctx, time: ctx.currentTime, since: performance.now() };
    }
  }

  /**
   * While paused and on screen, keeps the clock sample fresh, so a play tap can tell a context
   * that stopped while paused (another app took the audio) from one that is still running.
   */
  private goIdle(): void {
    if (this.disposed) return;
    if (this.idleSampler === null && typeof setInterval === 'function') {
      this.idleSampler = setInterval(() => {
        if (!this.playing && (typeof document === 'undefined' || document.visibilityState === 'visible')) this.sampleClock();
      }, IDLE_SAMPLE_MS);
    }
    if (this.idleSuspendTimer !== null) clearTimeout(this.idleSuspendTimer);
    this.idleSuspendTimer = setTimeout(() => {
      this.idleSuspendTimer = null;
      this.suspendIdle();
    }, IDLE_SUSPEND_MS);
  }

  /** Suspends the context while paused, unless the microphone is in use. */
  private suspendIdle(): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed || this.playing || this.mic || this.measuring || ctx.state !== 'running') return;
    if (this.idleSampler !== null) clearInterval(this.idleSampler);
    this.idleSampler = null;
    this.suspendedIdle = ctx;
    this.idleSuspending = ctx;
    void ctx.suspend().catch(() => {});
  }

  private stopIdle(): void {
    if (this.idleSampler !== null) clearInterval(this.idleSampler);
    this.idleSampler = null;
    if (this.idleSuspendTimer !== null) clearTimeout(this.idleSuspendTimer);
    this.idleSuspendTimer = null;
  }

  /** Resumes a context suspended while paused, without playing (for the microphone meter). */
  private wakeIdle(): void {
    const ctx = this.ctx;
    if (!ctx || this.suspendedIdle !== ctx) return;
    this.suspendedIdle = null;
    this.clock = null;
    void ctx.resume().catch(() => {});
    if (!this.playing) this.goIdle();
  }

  /** While playing: notes when the clock last moved, and pauses once it has stood still too long. */
  private watchClock(): void {
    const ctx = this.ctx;
    if (!ctx || !this.node) return;
    const clock = this.clock;
    if (!clock || clock.ctx !== ctx || ctx.currentTime !== clock.time) {
      this.sampleClock();
      return;
    }
    if (performance.now() - clock.since > STALL_MS) {
      console.warn(`[StemPlayer] The AudioContext clock stopped at ${ctx.currentTime.toFixed(2)} s (state ${ctx.state}); pausing.`);
      // Show it as paused; the next play replaces the context.
      this.stalled = ctx;
      this.pause();
    }
  }

  private tick = (): void => {
    if (!this.playing) return;
    this.watchClock();
    if (!this.playing) return;
    this.transport.onPosition?.(this.position);
    if (typeof requestAnimationFrame === 'function') this.frame = requestAnimationFrame(this.tick);
  };

  private stopTicking(): void {
    if (this.frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.frame);
    this.frame = null;
  }
}
