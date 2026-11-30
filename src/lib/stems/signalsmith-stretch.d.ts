declare module 'signalsmith-stretch' {
  export interface StretchSchedule {
    output?: number;
    /** Position in the input buffers (seconds); buffer mode only. */
    input?: number;
    /** Playback rate of the input buffers (2 = twice as fast); buffer mode only. */
    rate?: number;
    active?: boolean;
    semitones?: number;
    tonalityHz?: number;
    formantSemitones?: number;
    formantCompensation?: boolean;
  }

  export interface StretchNode extends AudioWorkletNode {
    schedule(change: StretchSchedule): Promise<void>;
    start(when?: number): Promise<void>;
    stop(when?: number): Promise<void>;
    /** Appends input buffers (one typed array per channel); resolves to the input end time. */
    addBuffers(buffers: Float32Array[]): Promise<number>;
    /** Delay of live input through the node, in seconds. */
    latency(): Promise<number>;
  }

  interface CreateStretch {
    (context: BaseAudioContext, options?: AudioWorkletNodeOptions): Promise<StretchNode>;
    /** Worklet module to load instead of the library's own blob: URL. */
    moduleUrl?: string;
  }

  const SignalsmithStretch: CreateStretch;
  export default SignalsmithStretch;
}
