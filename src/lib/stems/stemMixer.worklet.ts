/**
 * AudioWorklet that mixes every stem of a song in one render loop (see mixCore.ts). The main
 * thread (stemPlayer.ts) feeds it decoded chunks and transport commands over its port; it
 * reports the playhead, underruns and the end of the song back.
 */
import { createMixState, MAX_BUSES, removeStem, renderBlock, setStem, type LoopRegion, type MixState, type MixStem } from './mixCore';
import { createEffectState, hasEffects, type StemEffectSettings } from './stemEffects';

// Minimal AudioWorkletGlobalScope typings (not part of TypeScript's DOM lib).
declare const sampleRate: number;
declare const currentTime: number;
declare const currentFrame: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare function registerProcessor(name: string, processor: new (options?: unknown) => AudioWorkletProcessor): void;

export interface MixerStemConfig {
  id: string;
  channels: number;
  totalSamples: number;
  gain: number;
  /** Song sample where the stem starts (recorded parts). */
  startSample?: number;
  /** Output bus; see MAX_BUSES. */
  bus?: number;
  /** Fixed gain on top of the lane volume (a recorded part's normalization). */
  baseGain?: number;
  /** A recorded part's effects. */
  effects?: StemEffectSettings | null;
  /** Song samples [from, to) where the stem is silent. */
  mute?: { from: number; to: number } | null;
}

export type MixerCommand =
  | { type: 'config'; chunkSize: number; stemRate: number; totalSamples: number; stems: MixerStemConfig[] }
  | { type: 'addStem'; stem: MixerStemConfig; totalSamples: number }
  /** Moves a stem in time (a sync nudge) or to another bus; its decoded chunks stay valid. */
  | { type: 'layout'; stemId: string; startSample: number; bus: number }
  /** Silences a stem over song samples [from, to), or (null) hears it throughout again. */
  | { type: 'mute'; stemId: string; window: { from: number; to: number } | null }
  /** Changes a recorded part's effects. */
  | { type: 'effects'; stemId: string; effects: StemEffectSettings | null }
  /** Starts or stops sending microphone input (tagged with song positions) back. */
  | { type: 'record'; on: boolean }
  | { type: 'chunk'; stemId: string; index: number; channels: Float32Array[] }
  | { type: 'drop'; stemId: string; index: number }
  | { type: 'removeStem'; stemId: string }
  | { type: 'gains'; gains: Record<string, number> }
  | { type: 'master'; value: number }
  | { type: 'speed'; percent: number }
  /** The song's tempo, for the echo on recorded parts (null: the song has none). */
  | { type: 'tempo'; bpm: number | null }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'seek'; position: number }
  | { type: 'loop'; loop: LoopRegion | null };

/** A batch of microphone input, as heard while the song played from `position`. */
export interface MixerInput {
  type: 'input';
  /** Song position (stem samples, fractional) at the batch's first frame. */
  position: number;
  speed: number;
  /** Audio-clock frame (AudioWorkletGlobalScope.currentFrame) of the batch's first frame. */
  frame: number;
  frames: Float32Array;
}

/** A batch of what the player sent to the speakers (the stem-tap processor), on the same clock. */
export interface TapReference {
  type: 'reference';
  frame: number;
  frames: Float32Array;
}

export type TapMessage = TapReference | MixerRecordStopped;

/** Sent after `record: off`, once the last input batch has been sent. */
export interface MixerRecordStopped {
  type: 'recordStopped';
}

export type MixerMessage = MixerReport | MixerInput | MixerRecordStopped;

export interface MixerReport {
  type: 'state';
  position: number;
  /** AudioContext time of this report, for interpolating the playhead on the main thread. */
  time: number;
  playing: boolean;
  underrun: boolean;
  ended: boolean;
}

/** Report the playhead every this many render quanta (~50 ms at 44.1 kHz). */
const REPORT_EVERY = 16;
/** Input frames per batch sent back while recording (~45 ms). */
const INPUT_BATCH = 2048;

export const MIXER_OUTPUTS = MAX_BUSES;

class StemMixerProcessor extends AudioWorkletProcessor {
  private state: MixState | null = null;
  private blocks = 0;
  private underrun = false;
  private baseGains = new Map<string, number>();
  private bpm: number | null = null;
  private laneGains = new Map<string, number>();
  private busOutputs: Float32Array[][] = [];
  private recording = false;
  private batch: Float32Array | null = null;
  private batchLength = 0;
  private batchPosition = 0;
  private batchSpeed = 100;
  private batchFrame = 0;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<MixerCommand>) => this.command(event.data);
  }

  private command(cmd: MixerCommand): void {
    if (cmd.type === 'tempo') {
      this.bpm = cmd.bpm;
      if (this.state) for (const [id, stem] of this.state.stems) if (stem.fx) this.applyEffects(id, stem, stem.fx.settings);
      return;
    }
    if (cmd.type === 'config') {
      const state = createMixState({ chunkSize: cmd.chunkSize, stemRate: cmd.stemRate, outputRate: sampleRate });
      state.totalSamples = cmd.totalSamples;
      this.state = state;
      for (const stem of cmd.stems) this.addStem(stem);
      return;
    }
    const state = this.state;
    if (!state) return;
    switch (cmd.type) {
      case 'addStem':
        this.addStem(cmd.stem);
        state.totalSamples = Math.max(state.totalSamples, cmd.totalSamples);
        return;
      case 'layout': {
        const stem = state.stems.get(cmd.stemId);
        if (stem) {
          stem.startSample = cmd.startSample;
          stem.bus = cmd.bus;
        }
        return;
      }
      case 'mute': {
        const stem = state.stems.get(cmd.stemId);
        if (stem) {
          stem.muteFrom = cmd.window?.from;
          stem.muteTo = cmd.window?.to;
        }
        return;
      }
      case 'effects': {
        const stem = state.stems.get(cmd.stemId);
        if (stem) this.applyEffects(cmd.stemId, stem, cmd.effects);
        return;
      }
      case 'record':
        if (!cmd.on) {
          this.flushInput();
          this.port.postMessage({ type: 'recordStopped' } satisfies MixerRecordStopped);
        }
        this.recording = cmd.on;
        this.batchLength = 0;
        return;
      case 'chunk':
        state.stems.get(cmd.stemId)?.chunks.set(cmd.index, cmd.channels);
        return;
      case 'drop':
        state.stems.get(cmd.stemId)?.chunks.delete(cmd.index);
        return;
      case 'removeStem':
        removeStem(state, cmd.stemId);
        this.baseGains.delete(cmd.stemId);
        this.laneGains.delete(cmd.stemId);
        return;
      case 'gains':
        for (const [id, gain] of Object.entries(cmd.gains)) {
          this.laneGains.set(id, gain);
          const stem = state.stems.get(id);
          // With effects, the normalisation is applied before them (preGain) instead.
          if (stem) stem.targetGain = gain * (stem.fx ? 1 : (this.baseGains.get(id) ?? 1));
        }
        return;
      case 'master':
        state.targetMaster = cmd.value;
        return;
      case 'speed':
        state.speed = Math.max(1, Math.round(cmd.percent));
        break;
      case 'play':
        if (!state.loop && state.position >= state.totalSamples) state.position = 0;
        state.playing = true;
        break;
      case 'pause':
        state.playing = false;
        break;
      case 'seek':
        state.position = Math.max(0, Math.min(Math.floor(cmd.position), state.totalSamples));
        state.frac = 0;
        // A reverb tail from where the song was doesn't belong where it is now.
        for (const [id, stem] of state.stems) if (stem.fx) this.applyEffects(id, stem, stem.fx.settings);
        break;
      case 'loop':
        state.loop = cmd.loop;
        if (cmd.loop && state.position >= cmd.loop.end) {
          state.position = cmd.loop.start;
          state.frac = 0;
        }
        break;
    }
    this.report(false);
  }

  private addStem(config: MixerStemConfig): void {
    const state = this.state;
    if (!state) return;
    const base = config.baseGain ?? 1;
    const lane = this.laneGains.get(config.id) ?? config.gain;
    this.baseGains.set(config.id, base);
    const stem: MixStem = {
      channels: config.channels,
      totalSamples: config.totalSamples,
      startSample: config.startSample ?? 0,
      bus: config.bus ?? 0,
      chunks: new Map(),
      gain: lane * base,
      targetGain: lane * base,
      muteFrom: config.mute?.from,
      muteTo: config.mute?.to,
    };
    setStem(state, config.id, stem);
    if (config.effects) this.applyEffects(config.id, stem, config.effects);
  }

  /** Turns a stem's effects on, off or to new settings (fresh state: no old reverb tail). */
  private applyEffects(id: string, stem: MixStem, effects: StemEffectSettings | null): void {
    const base = this.baseGains.get(id) ?? 1;
    const lane = this.laneGains.get(id) ?? stem.targetGain / (stem.fx ? 1 : base);
    stem.fx = effects && hasEffects(effects) ? createEffectState(effects, sampleRate, this.bpm) : null;
    stem.preGain = stem.fx ? base : 1;
    stem.targetGain = lane * (stem.fx ? 1 : base);
    stem.gain = stem.targetGain;
  }

  /** Sends the collected input frames back to the main thread. */
  private flushInput(): void {
    if (!this.batch || this.batchLength === 0) return;
    const message: MixerInput = {
      type: 'input',
      position: this.batchPosition,
      speed: this.batchSpeed,
      frame: this.batchFrame,
      frames: this.batch.subarray(0, this.batchLength).slice(),
    };
    this.port.postMessage(message, [message.frames.buffer]);
    this.batchLength = 0;
  }

  /** Adds this quantum's input (down-mixed to mono) to the batch, tagged with the song position. */
  private captureInput(input: Float32Array[], position: number, speed: number): void {
    if (input.length === 0) return;
    const frames = input[0].length;
    this.batch ??= new Float32Array(INPUT_BATCH);
    if (this.batchLength + frames > this.batch.length) this.flushInput();
    if (this.batchLength === 0) {
      this.batchPosition = position;
      this.batchSpeed = speed;
      this.batchFrame = currentFrame;
    }
    const scale = 1 / input.length;
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < input.length; c++) sum += input[c][i];
      this.batch[this.batchLength + i] = sum * scale;
    }
    this.batchLength += frames;
  }

  private report(ended: boolean): void {
    const state = this.state;
    if (!state) return;
    const message: MixerReport = {
      type: 'state',
      position: state.position,
      time: currentTime,
      playing: state.playing,
      underrun: this.underrun,
      ended,
    };
    this.port.postMessage(message);
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    const left = output[0];
    const right = output[1] ?? output[0];
    const state = this.state;
    if (!state) {
      for (const out of outputs) for (const channel of out) channel.fill(0);
      return true;
    }
    if (this.busOutputs.length !== outputs.length - 1) this.busOutputs = new Array(outputs.length - 1);
    for (let b = 1; b < outputs.length; b++) this.busOutputs[b - 1] = outputs[b];
    // Input of this quantum came in while this quantum's output plays: tag it with that position.
    const position = state.position + state.frac / (state.outputRate * 100);
    const speed = state.speed;
    const result = renderBlock(state, left, right, this.busOutputs);
    if (this.recording) {
      if (result === 'played') this.captureInput(inputs[0] ?? [], position, speed);
      else this.flushInput(); // a dropout or a stop: the next batch starts at its own position
    }
    const underrun = result === 'underrun';
    const changed = underrun !== this.underrun;
    this.underrun = underrun;
    this.blocks += 1;
    if (result === 'ended' || changed || (state.playing && this.blocks % REPORT_EVERY === 0)) {
      this.report(result === 'ended');
    }
    return true;
  }
}

registerProcessor('stem-mixer', StemMixerProcessor);

/**
 * Records what the player sends to the speakers (every bus, after its pitch shifter) while a part
 * is recorded. Matched against the microphone, it gives the real round-trip delay (delayEstimate.ts).
 * Outputs silence; it is connected to the destination only so the graph keeps running it.
 */
class StemTapProcessor extends AudioWorkletProcessor {
  private recording = false;
  private batch = new Float32Array(INPUT_BATCH);
  private length = 0;
  private frame = 0;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<{ type: 'record'; on: boolean }>) => {
      if (event.data.type !== 'record') return;
      if (!event.data.on) {
        this.flush();
        this.port.postMessage({ type: 'recordStopped' } satisfies MixerRecordStopped);
      }
      this.recording = event.data.on;
      this.length = 0;
    };
  }

  private flush(): void {
    if (this.length === 0) return;
    const message: TapReference = { type: 'reference', frame: this.frame, frames: this.batch.slice(0, this.length) };
    this.port.postMessage(message, [message.frames.buffer]);
    this.length = 0;
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    for (const channel of outputs[0] ?? []) channel.fill(0);
    if (!this.recording) return true;
    const input = inputs[0] ?? [];
    const frames = input[0]?.length ?? outputs[0]?.[0]?.length ?? 128;
    if (this.length + frames > this.batch.length) this.flush();
    if (this.length === 0) this.frame = currentFrame;
    const scale = input.length > 0 ? 1 / input.length : 0;
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < input.length; c++) sum += input[c][i];
      this.batch[this.length + i] = sum * scale;
    }
    this.length += frames;
    return true;
  }
}

registerProcessor('stem-tap', StemTapProcessor);
