import { setAudioSessionType } from './webAudio';
import { chunksAhead, type LoopRegion as SampleLoop } from './stems/mixCore';
import { StemDecoderClient } from './stems/stemDecoderProtocol';
import { requestPersistentStorage } from './stems/stemCache';
import type { MixerCommand, MixerReport } from './stems/stemMixer.worklet';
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
  /** TEMPORARY diagnostics for the iOS "won't play after another app" bug. */
  onDebug?: (line: string) => void;
}

interface Lane {
  info: StreamInfo;
  /** Chunks the worklet holds. */
  resident: Set<number>;
  inFlight: Set<number>;
  failures: number;
}

let contextCount = 0;
const contextIds = new WeakMap<AudioContext, number>();
/** TEMPORARY diagnostics: a short id for a context. */
function ctxId(ctx: AudioContext | null): string {
  return ctx ? `ctx${contextIds.get(ctx) ?? '?'}` : 'ctx-none';
}

function createAudioContext(sampleRate: number): AudioContext {
  let ctx: AudioContext;
  try {
    // At the stems' own rate the mixer needs no resampling; the browser converts the final mix.
    ctx = new AudioContext({ sampleRate, latencyHint: 'playback' });
  } catch {
    ctx = new AudioContext({ latencyHint: 'playback' });
  }
  contextIds.set(ctx, ++contextCount);
  return ctx;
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
  private masterVolume = 1;
  /** Whether the current AudioContext has been running (so a stop since is an interruption). */
  private contextRan = false;
  private transpose = 0;
  private shifter: Promise<StretchNode | null> | null = null;
  /** The pitch shifter, while it's in the signal path. */
  private shifting: StretchNode | null = null;
  /** Seconds of audio inside the pitch shifter while it's in the signal path. */
  private shiftLatency = 0;
  duration = 0;

  constructor(private readonly callbacks: StemPlayerCallbacks = {}) {}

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
    const rate = pickSampleRate(opened.map((r) => r.info.sampleRate));
    if (rate === null) return { failed };
    for (const r of opened) {
      if (r.info.sampleRate !== rate) {
        console.error(`[StemPlayer] Stem ${r.stemId} is ${r.info.sampleRate} Hz; the others are ${rate} Hz.`);
        failed.push(r.stemId);
      } else {
        this.lanes.set(r.stemId, { info: r.info, resident: new Set(), inFlight: new Set(), failures: 0 });
      }
    }

    this.stemRate = rate;
    this.chunkSize = rate * CHUNK_SECONDS;
    this.totalSamples = Math.max(0, ...[...this.lanes.values()].map((l) => l.info.totalSamples));
    this.duration = this.totalSamples / rate;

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
    const node = new AudioWorkletNode(ctx, 'stem-mixer', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    node.connect(ctx.destination);
    node.port.onmessage = (event: MessageEvent<MixerReport>) => this.onReport(event.data);
    this.node = node;

    this.contextRan = ctx.state === 'running';
    this.startIdleSampling();
    let lastState = ctx.state;
    this.debug(`attach ${ctxId(ctx)} state=${ctx.state}`);
    ctx.onstatechange = () => {
      this.debug(`${ctxId(ctx)} statechange → ${ctx.state}`);
      if (ctx.state === 'running') this.contextRan = true;
      // iOS interrupts audio for calls, Siri, other apps: show it as paused.
      if (lastState === 'running' && ctx.state !== 'running' && this.playing) this.pause();
      lastState = ctx.state;
    };

    const gains = effectiveGains(this.mix);
    this.send({
      type: 'config',
      chunkSize: this.chunkSize,
      stemRate: this.stemRate,
      totalSamples: this.totalSamples,
      stems: [...this.lanes].map(([id, lane]) => ({ id, channels: lane.info.channels, totalSamples: lane.info.totalSamples, gain: gains[id] ?? 1 })),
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
    this.shifting?.disconnect();
    this.shifting = null;
    this.shifter = null;
    this.shiftLatency = 0;
    for (const lane of this.lanes.values()) lane.resident.clear();
    this.contextRan = false;
    this.clock = null;

    const ctx = createAudioContext(this.stemRate);
    this.ctx = ctx;
    this.debug(`replace ${ctxId(old)} (${old.state}) with ${ctxId(ctx)} (${ctx.state})`);
    if (ctx.state !== 'running') this.resumeLogged(ctx);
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
    const delay = this.shifting && this.lastReport?.playing ? Math.round(this.shiftLatency * this.samplesPerSecond) : 0;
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

  /**
   * Puts the pitch shifter in the signal path with the right shift. It stays in once added, even
   * back at normal speed and pitch: taking it out drops the audio inside it (a skip) and putting
   * it back in starts it empty (a gap), so only the first change has a short gap.
   */
  private async applyPitch(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || !this.node || this.disposed) return;
    if (!this.shifting && Math.abs(correctionSemitones(this.transpose, this.speedPercent)) < 0.01) return;
    this.shifter ??= createPitchShifter(ctx).catch((err: unknown) => {
      console.error('[StemPlayer] Failed to load the pitch shifter:', err);
      this.callbacks.onPitchShiftFailed?.();
      return null;
    });
    const shifter = await this.shifter;
    const node = this.node;
    if (!shifter || !node || this.disposed || this.ctx !== ctx) return;
    // Another change may have come in while the shifter was loading; apply the latest.
    const latest = correctionSemitones(this.transpose, this.speedPercent);
    if (!this.shifting && Math.abs(latest) < 0.01) return;
    void shifter.schedule({ active: true, semitones: latest });
    if (this.shifting) return;
    this.shifting = shifter;
    node.disconnect();
    node.connect(shifter);
    shifter.connect(ctx.destination);
    this.shiftLatency = await shifter.latency();
  }

  /** Must be called from the tap/click handler so Safari lets the context resume. */
  play(): void {
    const ctx = this.ctx;
    if (!ctx || !this.node || this.playing || this.lanes.size === 0) return;
    setAudioSessionType('playback');
    // At the end, the mixer rewinds to the start on 'play'. Ask for the start here rather than
    // after its next report: that report never comes while the context is suspended (iOS
    // suspends it in the background), and the song's start was dropped when it ended.
    const restart = !this.loop && this.positionSamples >= this.totalSamples;
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession?.type ?? 'n/a';
    this.debug(`play: ${ctxId(ctx)}=${ctx.state} ran=${this.contextRan} restart=${restart} vis=${document.visibilityState} session=${session}`);
    this.reportsSincePlay = 0;
    const watched = ctx;
    setTimeout(() => {
      if (this.disposed) return;
      const now = this.ctx;
      this.debug(`+2s: ${ctxId(now)}=${now?.state} t=${now?.currentTime.toFixed(2)} reports=${this.reportsSincePlay} playing=${this.playing}${now !== watched ? ' (replaced)' : ''}`);
    }, 2000);
    if (restart) this.setLocalPosition(0);
    this.playing = true;
    this.callbacks.onPlayingChange?.(true);
    if (this.contextRan && (ctx.state !== 'running' || this.isStalled(ctx, PLAY_STALL_MS))) {
      // It ran before and has stopped since: suspended in the background, interrupted by another
      // app, or stopped by iOS while the screen was locked (still claiming to be running, with a
      // frozen clock). A new context starts reliably; resuming this one doesn't on iOS.
      this.replaceContext();
    } else {
      if (ctx.state !== 'running') this.resumeLogged(ctx);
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
    this.callbacks.onPlayingChange?.(false);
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
    if (this.idleSampler !== null) clearInterval(this.idleSampler);
    this.idleSampler = null;
    this.playing = false;
    this.stopTicking();
    if (this.bufferingTimer) clearTimeout(this.bufferingTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.node?.port.close();
    this.node?.disconnect();
    this.node = null;
    this.shifting?.disconnect();
    this.shifting = null;
    this.client?.dispose();
    this.client = null;
    this.lanes.clear();
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => {});
  }

  /** TEMPORARY diagnostics. */
  private reportsSincePlay = 0;
  /** When the current context's clock last moved, while playing. */
  private clock: { ctx: AudioContext; time: number; since: number } | null = null;
  private idleSampler: ReturnType<typeof setInterval> | null = null;
  /** A context whose clock stopped while playing; the next play replaces it. */
  private stalled: AudioContext | null = null;

  private debug(line: string): void {
    console.info(`[StemPlayer] ${line}`);
    this.callbacks.onDebug?.(line);
  }

  /** TEMPORARY diagnostics: resume() with its outcome logged. */
  private resumeLogged(ctx: AudioContext): void {
    const started = performance.now();
    ctx.resume().then(
      () => this.debug(`${ctxId(ctx)} resume resolved in ${Math.round(performance.now() - started)} ms → ${ctx.state}`),
      (err: unknown) => this.debug(`${ctxId(ctx)} resume rejected: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`),
    );
  }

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
    this.callbacks.onPosition?.(position / this.stemRate);
  }

  private onReport(report: MixerReport): void {
    if (this.disposed) return;
    this.lastReport = report;
    if (this.reportsSincePlay++ === 0) {
      this.debug(`first report: pos=${(report.position / this.stemRate).toFixed(1)}s playing=${report.playing} underrun=${report.underrun}`);
    }
    if (report.ended && this.playing) {
      this.playing = false;
      this.stopTicking();
      this.setBuffering(false);
      this.callbacks.onPlayingChange?.(false);
      this.callbacks.onPosition?.(this.duration);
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
        this.callbacks.onBuffering?.(false);
      }
      return;
    }
    if (this.bufferingTimer || this.buffering) return;
    this.bufferingTimer = setTimeout(() => {
      this.bufferingTimer = null;
      this.buffering = true;
      this.callbacks.onBuffering?.(true);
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
    return chunksAhead(from, lookahead, this.chunkSize, this.totalSamples, loop)
      .filter((k) => k * this.chunkSize < lane.info.totalSamples);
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
  private startIdleSampling(): void {
    if (this.idleSampler !== null || typeof setInterval !== 'function') return;
    this.idleSampler = setInterval(() => {
      if (!this.playing && (typeof document === 'undefined' || document.visibilityState === 'visible')) this.sampleClock();
    }, IDLE_SAMPLE_MS);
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
      this.debug(`${ctxId(ctx)} clock stuck at ${ctx.currentTime.toFixed(2)} (state ${ctx.state}); pausing`);
      // Show it as paused; the next play replaces the context.
      this.stalled = ctx;
      this.pause();
    }
  }

  private tick = (): void => {
    if (!this.playing) return;
    this.watchClock();
    if (!this.playing) return;
    this.callbacks.onPosition?.(this.position);
    if (typeof requestAnimationFrame === 'function') this.frame = requestAnimationFrame(this.tick);
  };

  private stopTicking(): void {
    if (this.frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.frame);
    this.frame = null;
  }
}
