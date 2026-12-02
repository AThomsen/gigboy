import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { MixerCommand, MixerReport } from './stems/stemMixer.worklet';

const fake = vi.hoisted(() => ({
  decodes: [] as Array<{ stemId: string; from: number; count: number; resolve: (c: Float32Array[]) => void; reject: (e: Error) => void }>,
  infos: {} as Record<string, { sampleRate: number; channels: number; totalSamples: number; format: 'mp3' | 'opus' }>,
  retargeted: [] as Array<[string, number]>,
  sent: [] as unknown[],
  ctx: null as null | { currentTime: number },
  port: null as null | { onmessage: ((e: { data: unknown }) => void) | null },
  connectedTo: null as unknown,
  tap: null as null | { port: { onmessage: ((e: { data: unknown }) => void) | null; posted: unknown[] } },
}));

vi.mock('./stems/stemDecoderProtocol', () => ({
  StemDecoderClient: class {
    async open(stems: Array<{ stemId: string }>) {
      return stems.map((s) => (fake.infos[s.stemId] ? { stemId: s.stemId, info: fake.infos[s.stemId] } : { stemId: s.stemId, error: 'bad' }));
    }
    async retarget(stemId: string, sampleRate: number) {
      fake.retargeted.push([stemId, sampleRate]);
      const info = fake.infos[stemId];
      return { ...info, sampleRate, totalSamples: Math.floor((info.totalSamples * sampleRate) / info.sampleRate) };
    }
    decode(stemId: string, from: number, count: number) {
      return new Promise<Float32Array[]>((resolve, reject) => fake.decodes.push({ stemId, from, count, resolve, reject }));
    }
    dispose() {}
  },
}));
vi.mock('./stems/stemMixer.worklet.ts?worker&url', () => ({ default: 'stem-mixer.js' }));
const shifter = vi.hoisted(() => ({
  created: 0,
  scheduled: [] as Array<{ active?: boolean; semitones?: number }>,
  connectedTo: [] as unknown[],
  stopped: 0,
}));
vi.mock('./stems/pitchShift', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./stems/pitchShift')>()),
  createPitchShifter: async () => {
    shifter.created += 1;
    return {
      schedule: async (change: { active?: boolean; semitones?: number }) => { shifter.scheduled.push(change); },
      stop: async () => { shifter.stopped += 1; },
      latency: async () => 0.1,
      connect: (target: unknown) => { shifter.connectedTo.push(target); },
      disconnect: () => {},
    };
  },
}));

import { effectiveGains, normalizeLoop, pickSampleRate, rewind, StemPlayer } from './stemPlayer';
import { correctionSemitones } from './stems/pitchShift';

const lane = (id: string, patch: Partial<{ volume: number; muted: boolean; solo: boolean }> = {}) => ({
  id, volume: 1, muted: false, solo: false, ...patch,
});

describe('effectiveGains', () => {
  it('plays every unmuted lane at its volume', () => {
    expect(effectiveGains([lane('a', { volume: 0.5 }), lane('b', { muted: true })])).toEqual({ a: 0.5, b: 0 });
  });

  it('plays only soloed lanes when any lane is soloed', () => {
    expect(effectiveGains([lane('a', { solo: true }), lane('b'), lane('c', { solo: true, volume: 0.3 })]))
      .toEqual({ a: 1, b: 0, c: 0.3 });
  });

  it('lets solo win over the lane\'s own mute', () => {
    expect(effectiveGains([lane('orig', { muted: true, solo: true }), lane('b')])).toEqual({ orig: 1, b: 0 });
  });
});

describe('normalizeLoop', () => {
  it('orders and clamps the markers', () => {
    expect(normalizeLoop(30, 10, 100)).toEqual({ start: 10, end: 30 });
    expect(normalizeLoop(-5, 120, 100)).toEqual({ start: 0, end: 100 });
  });

  it('rejects a loop that is too short', () => {
    expect(normalizeLoop(10, 10.01, 100)).toBeNull();
  });
});

describe('pickSampleRate', () => {
  it('picks the most common rate', () => {
    expect(pickSampleRate([44100, 48000, 44100])).toBe(44100);
    expect(pickSampleRate([])).toBeNull();
  });
});

describe('rewind', () => {
  it('steps back, stopping at the start of the song', () => {
    expect(rewind(1000, 300, null)).toBe(700);
    expect(rewind(100, 300, null)).toBe(0);
  });

  it('wraps back across the loop start to the loop end', () => {
    expect(rewind(1100, 300, { start: 1000, end: 2000 })).toBe(1800);
  });
});

describe('correctionSemitones', () => {
  it('cancels the pitch change of varispeed and adds the transpose', () => {
    expect(correctionSemitones(0, 100)).toBe(0);
    expect(correctionSemitones(0, 50)).toBeCloseTo(12);
    expect(correctionSemitones(2, 200)).toBeCloseTo(-10);
  });
});

describe('StemPlayer coordinator', () => {
  beforeEach(() => {
    fake.decodes.length = 0;
    fake.sent.length = 0;
    const ctx = {
      sampleRate: 44100,
      currentTime: 0,
      state: 'suspended',
      destination: {},
      createGain: () => ({ gain: { value: 1, setTargetAtTime: vi.fn() }, connect() {}, disconnect() {} }),
      audioWorklet: { addModule: vi.fn(async () => {}) },
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      onstatechange: null,
    };
    fake.ctx = ctx;
    vi.stubGlobal('AudioContext', function FakeAudioContext() { return ctx; });
    vi.stubGlobal('AudioWorkletNode', function FakeNode(_ctx: unknown, name: string) {
      if (name === 'stem-tap') {
        const posted: unknown[] = [];
        const tap = { port: { postMessage: (msg: unknown) => posted.push(msg), onmessage: null, posted, close() {} }, connect() {}, disconnect() {} };
        fake.tap = tap;
        return tap;
      }
      const port = { postMessage: (msg: unknown) => fake.sent.push(msg), onmessage: null, close() {} };
      fake.port = port;
      return {
        port,
        connect(target: unknown) { fake.connectedTo = target; },
        disconnect() { fake.connectedTo = null; },
      };
    });
    shifter.created = 0;
    shifter.scheduled.length = 0;
    shifter.connectedTo.length = 0;
    shifter.stopped = 0;
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const sent = <T extends MixerCommand['type']>(type: T) =>
    fake.sent.filter((m): m is Extract<MixerCommand, { type: T }> => (m as MixerCommand).type === type);
  const last = <T,>(list: T[]) => list[list.length - 1];
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const chunk = 44100 * 4;

  it('opens the stems, configures the mixer and decodes the first chunks of every stem', async () => {
    fake.infos = {
      a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' },
      b: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' },
      odd: { sampleRate: 48000, channels: 2, totalSamples: 48000 * 40, format: 'mp3' },
    };
    const player = new StemPlayer();
    const { failed } = await player.load([{ id: 'a', url: '/a' }, { id: 'b', url: '/b' }, { id: 'odd', url: '/odd' }, { id: 'gone', url: '/gone' }]);

    expect(failed.sort()).toEqual(['gone', 'odd']);
    expect(player.duration).toBe(40);
    expect(sent('config')[0]).toMatchObject({ chunkSize: chunk, stemRate: 44100, totalSamples: chunk * 10 });
    // Two decodes in flight per stem, starting at sample 0.
    expect(fake.decodes.map((d) => [d.stemId, d.from])).toEqual([['a', 0], ['a', chunk], ['b', 0], ['b', chunk]]);
    player.dispose();
  });

  it('forwards decoded chunks to the mixer and drops them once they are behind the playhead', async () => {
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    fake.decodes.shift()!.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
    await flush();
    expect(sent('chunk').map((c) => c.index)).toEqual([0]);

    player.seek(9 * 4); // seconds → chunk 9
    expect(sent('seek')[0].position).toBe(9 * chunk);
    expect(sent('drop').map((d) => d.index)).toEqual([0]);
    // Chunk 1 was still decoding; when it arrives it isn't needed any more and is discarded.
    fake.decodes.shift()!.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
    await flush();
    expect(sent('chunk').map((c) => c.index)).toEqual([0]);
    expect(fake.decodes.some((d) => d.from === 9 * chunk)).toBe(true);
    player.dispose();
  });

  it('decodes the start again when restarting a song that played to the end, without waiting for the mixer', async () => {
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    for (const d of fake.decodes.splice(0)) d.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
    await flush();
    player.play();
    // The mixer reaches the end: only the last chunk is kept, the start is dropped.
    const report = (r: Partial<MixerReport>) =>
      (fake.port as { onmessage: (e: { data: MixerReport }) => void }).onmessage({
        data: { type: 'state', position: 0, time: 0, playing: true, underrun: false, ended: false, ...r },
      });
    report({ position: chunk * 10, playing: false, ended: true });
    for (const d of fake.decodes.splice(0)) d.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
    await flush();
    expect(player.isPlaying).toBe(false);
    expect(sent('drop').map((d) => d.index)).toContain(0);
    fake.decodes.length = 0;

    // Restart. The mixer may not answer (iOS suspends it in the background), so the player must
    // ask for the start itself.
    player.play();
    expect(fake.decodes.map((d) => d.from)).toEqual([0, chunk]);
    player.dispose();
  });

  it('replaces an AudioContext that stopped after running (iOS, after another app used the audio)', async () => {
    const contexts: Array<{ state: string; onstatechange: (() => void) | null; close: () => Promise<void>; resume: () => Promise<void> }> = [];
    vi.stubGlobal('AudioContext', function FakeAudioContext() {
      const ctx = { ...fake.ctx, state: 'suspended', onstatechange: null, close: vi.fn(async () => {}), resume: vi.fn(async () => {}) };
      contexts.push(ctx);
      return ctx;
    });
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    for (const d of fake.decodes.splice(0)) d.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
    await flush();
    player.setMasterVolume(0.5);
    player.setLoop({ start: 4, end: 12 });
    player.play();
    contexts[0].state = 'running';
    contexts[0].onstatechange?.();
    player.seek(8);
    player.pause();
    // Spotify takes the audio; iOS leaves the context interrupted.
    contexts[0].state = 'interrupted';
    contexts[0].onstatechange?.();
    fake.sent.length = 0;

    player.play();
    expect(contexts).toHaveLength(2);
    expect(contexts[0].close).toHaveBeenCalled();
    expect(contexts[1].resume).toHaveBeenCalled();
    expect(player.isPlaying).toBe(true);
    await flush();
    // The new mixer gets the whole state and the decoded audio again, from the playhead on.
    expect(fake.sent.map((m) => (m as MixerCommand).type)).toEqual(expect.arrayContaining(['config', 'speed', 'master', 'loop', 'seek', 'play']));
    expect(sent('seek')[0].position).toBe(8 * 44100);
    expect(sent('master')[0].value).toBe(0.5);
    for (const d of fake.decodes.splice(0)) d.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
    await flush();
    expect(sent('chunk').map((c) => c.index).sort()).toEqual([1, 2]);
    player.dispose();
  });

  it('pauses when the AudioContext clock stops while it claims to be running, and replaces it on the next play', async () => {
    const contexts: Array<{ state: string; currentTime: number; onstatechange: (() => void) | null }> = [];
    vi.stubGlobal('AudioContext', function FakeAudioContext() {
      const ctx = { ...fake.ctx, state: 'running', currentTime: 0, onstatechange: null, close: vi.fn(async () => {}), resume: vi.fn(async () => {}) };
      contexts.push(ctx);
      return ctx;
    });
    let frame: (() => void) | null = null;
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frame = cb; return 1; });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const onPlayingChange = vi.fn();
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer({ onPlayingChange });
    await player.load([{ id: 'a', url: '/a' }]);
    player.play();
    // Playing normally: the clock moves.
    for (let i = 0; i < 5; i++) {
      now += 1000;
      contexts[0].currentTime += 1;
      frame!();
    }
    expect(player.isPlaying).toBe(true);
    // The screen locks; iOS stops rendering but the state stays 'running'.
    now += 60_000;
    frame!();
    expect(player.isPlaying).toBe(false);
    expect(onPlayingChange).toHaveBeenLastCalledWith(false);
    expect(contexts).toHaveLength(1);

    player.play();
    expect(contexts).toHaveLength(2);
    expect(player.isPlaying).toBe(true);
    player.dispose();
  });

  it('replaces on the first play tap an AudioContext that stopped while paused but claims to be running', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const contexts: Array<{ state: string; currentTime: number; onstatechange: (() => void) | null }> = [];
    vi.stubGlobal('AudioContext', function FakeAudioContext() {
      const ctx = { ...fake.ctx, state: 'running', currentTime: 0, onstatechange: null, close: vi.fn(async () => {}), resume: vi.fn(async () => {}) };
      contexts.push(ctx);
      return ctx;
    });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    player.play();
    player.pause();
    // Paused, the context keeps running for a while…
    for (let i = 0; i < 8; i++) {
      now += 250;
      contexts[0].currentTime += 0.25;
      vi.advanceTimersByTime(250);
    }
    // …then Spotify takes the audio: the clock stops, the state stays 'running'.
    for (let i = 0; i < 8; i++) {
      now += 250;
      vi.advanceTimersByTime(250);
    }
    player.play();
    expect(contexts).toHaveLength(2);
    expect(player.isPlaying).toBe(true);
    player.dispose();
    vi.useRealTimers();
  });

  it('keeps a paused AudioContext whose clock is still moving', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const contexts: Array<{ state: string; currentTime: number }> = [];
    vi.stubGlobal('AudioContext', function FakeAudioContext() {
      const ctx = { ...fake.ctx, state: 'running', currentTime: 0, onstatechange: null };
      contexts.push(ctx);
      return ctx;
    });
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    player.play();
    player.pause();
    for (let i = 0; i < 20; i++) {
      now += 250;
      contexts[0].currentTime += 0.25;
      vi.advanceTimersByTime(250);
    }
    player.play();
    expect(contexts).toHaveLength(1);
    player.dispose();
    vi.useRealTimers();
  });

  it('suspends the AudioContext a while after pausing, and resumes the same one on play', async () => {
    const contexts: Array<{ state: string; onstatechange: null | (() => void); suspend: () => Promise<void>; resume: () => Promise<void> }> = [];
    vi.stubGlobal('AudioContext', function FakeAudioContext() {
      const ctx = {
        ...fake.ctx,
        state: 'running',
        onstatechange: null as null | (() => void),
        suspend: vi.fn(async () => { ctx.state = 'suspended'; ctx.onstatechange?.(); }),
        resume: vi.fn(async () => { ctx.state = 'running'; ctx.onstatechange?.(); }),
        createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
      };
      contexts.push(ctx);
      return ctx;
    });
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    player.play();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    onTestFinished(() => { vi.useRealTimers(); });
    player.pause();
    vi.advanceTimersByTime(4000);
    expect(contexts[0].suspend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1500);
    expect(contexts[0].suspend).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(contexts[0].state).toBe('suspended');

    player.play();
    expect(contexts).toHaveLength(1);
    expect(contexts[0].resume).toHaveBeenCalled();
    await Promise.resolve();
    expect(player.isPlaying).toBe(true);
    expect(last(sent('play'))).toBeTruthy();

    // Not while the microphone is armed.
    player.pause();
    player.armRecording({} as MediaStream);
    vi.advanceTimersByTime(10000);
    expect(contexts[0].suspend).toHaveBeenCalledTimes(1);
    player.dispose();
  });

  it('keeps the loop start decoded while an A–B loop is on', async () => {
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    for (const d of fake.decodes.splice(0)) d.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
    await flush();
    for (const d of fake.decodes.splice(0)) d.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
    await flush();
    player.seek(30); // chunks 0–2 are dropped
    expect(sent('drop').map((d) => d.index)).toContain(0);
    expect(fake.decodes.map((d) => d.from / chunk)).toContain(7); // chunk holding 30 s
    fake.decodes.length = 0;
    player.setLoop({ start: 2, end: 31 });
    expect(sent('loop')[0].loop).toEqual({ start: 2 * 44100, end: 31 * 44100 });
    // The loop jumps back to 2 s, so the chunk holding the loop start is decoded again.
    expect(fake.decodes.map((d) => d.from / chunk)).toEqual([0]);
    player.dispose();
  });

  it('puts the pitch shifter in the path on the first speed or pitch change and keeps it there', async () => {
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    const destination = (fake.ctx as unknown as { destination: unknown }).destination;
    expect(sent('speed')).toEqual([{ type: 'speed', percent: 100 }]);
    expect(shifter.created).toBe(0);

    player.setTranspose(3);
    await flush();
    expect(shifter.created).toBe(1);
    expect(last(shifter.scheduled)).toEqual({ active: true, semitones: 3 });
    expect(fake.connectedTo).not.toBe(destination);
    // The shifter feeds the speakers and the tap that records what they play.
    expect(shifter.connectedTo).toEqual([destination, fake.tap]);

    player.setSpeed(0.5);
    await flush();
    expect(last(sent('speed'))).toEqual({ type: 'speed', percent: 50 });
    expect(last(shifter.scheduled)?.semitones).toBeCloseTo(15);

    player.setSpeed(1);
    player.setTranspose(0);
    await flush();
    // Back at normal speed and pitch it stays in (no skip or gap), shifting by nothing.
    expect(last(shifter.scheduled)?.semitones).toBeCloseTo(0);
    expect(fake.connectedTo).not.toBe(destination);
    // The shifter feeds the speakers and the tap that records what they play.
    expect(shifter.connectedTo).toEqual([destination, fake.tap]);
    expect(shifter.stopped).toBe(0);
    expect(shifter.created).toBe(1);
    player.dispose();
  });

  it('decodes further ahead when playing faster', async () => {
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 20, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    player.setSpeed(1.5);
    for (let round = 0; round < 6; round++) {
      for (const d of fake.decodes.splice(0)) d.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
      await flush();
    }
    // 12 s of real time at 1.5× is 18 s of song (plus the keep-behind margin): chunks 0–4.
    expect(sent('chunk').map((c) => c.index).sort()).toEqual([0, 1, 2, 3, 4]);
    player.dispose();
  });

  it('drops a stem that keeps failing to decode, so the others keep playing', async () => {
    vi.useFakeTimers();
    fake.infos = {
      a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' },
      bad: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' },
    };
    const failedStems: string[] = [];
    const player = new StemPlayer({ onStemFailed: (id) => failedStems.push(id) });
    await player.load([{ id: 'a', url: '/a' }, { id: 'bad', url: '/bad' }]);
    for (let attempt = 0; attempt < 5 && failedStems.length === 0; attempt++) {
      for (const d of fake.decodes.splice(0)) {
        if (d.stemId === 'bad') d.reject(new Error('CompileError'));
      }
      await vi.advanceTimersByTimeAsync(1100); // retry timer
    }
    expect(failedStems).toEqual(['bad']);
    expect(sent('removeStem')).toEqual([{ type: 'removeStem', stemId: 'bad' }]);
    vi.useRealTimers();
    player.dispose();
  });

  it('never drops the chunk the mixer is still playing, even when the estimated playhead is past it', async () => {
    fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
    const player = new StemPlayer();
    await player.load([{ id: 'a', url: '/a' }]);
    for (let round = 0; round < 3; round++) {
      for (const d of fake.decodes.splice(0)) d.resolve([new Float32Array(chunk), new Float32Array(chunk)]);
      await flush();
    }
    // The mixer reports it is 10 samples before the end of chunk 0. By the time the main thread
    // handles the report, its clock says 0.1 s later, so the interpolated playhead is in chunk 1.
    fake.ctx!.currentTime = 0.1;
    fake.port!.onmessage!({ data: { type: 'state', position: chunk - 10, time: 0, playing: true, underrun: false, ended: false } });
    expect(sent('drop').map((d) => d.index)).not.toContain(0);
    player.dispose();
  });

  describe('recorded parts', () => {
    const emit = (data: unknown) => (fake.port as { onmessage: (e: { data: unknown }) => void }).onmessage({ data });

    it('resamples Opus parts to the stems’ rate and places them at their start', async () => {
      fake.retargeted.length = 0;
      fake.infos = {
        a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' },
        part: { sampleRate: 48000, channels: 1, totalSamples: 48000 * 5, format: 'opus' },
      };
      const player = new StemPlayer();
      const { failed } = await player.load([{ id: 'a', url: '/a' }, { id: 'part', url: '/p', startSeconds: 38, gainDb: 6, effects: { compressor: 0.4 } }]);
      expect(failed).toEqual([]);
      expect(fake.retargeted).toEqual([['part', 44100]]);
      const config = sent('config')[0];
      expect(config.totalSamples).toBe(44100 * 43); // the part runs past the backing
      expect(config.stems.find((st) => st.id === 'part')).toMatchObject({ startSample: 38 * 44100, totalSamples: 44100 * 5, bus: 0, effects: { compressor: 0.4 } });
      expect(config.stems.find((st) => st.id === 'part')!.baseGain).toBeCloseTo(Math.pow(10, 6 / 20));
      // Nothing of the part is needed near the start of the song.
      expect(fake.decodes.filter((d) => d.stemId === 'part')).toEqual([]);
      player.seek(37);
      expect(fake.decodes.filter((d) => d.stemId === 'part').map((d) => d.from)).toEqual([0, chunk]);
      player.dispose();
    });

    it('shifts a part recorded at another transpose by the difference only, on its own bus', async () => {
      fake.infos = {
        a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' },
        part: { sampleRate: 44100, channels: 1, totalSamples: chunk, format: 'opus' },
      };
      const player = new StemPlayer();
      await player.load([{ id: 'a', url: '/a' }, { id: 'part', url: '/p', recordTranspose: 2 }]);
      expect(sent('config')[0].stems.map((st) => [st.id, st.bus])).toEqual([['a', 0], ['part', 1]]);
      // At transpose 0 the part, recorded at +2, already needs −2.
      await flush();
      await flush();
      expect(shifter.scheduled.map((c) => c.semitones).sort()).toEqual([-2, 0]);
      shifter.scheduled.length = 0;
      // Recorded at +2 and played at +2: the part's bus needs no shift, but the backing does.
      player.setTranspose(2);
      await flush();
      await flush();
      expect(shifter.created).toBe(2);
      expect(shifter.scheduled.map((c) => c.semitones).sort()).toEqual([0, 2]);
      shifter.scheduled.length = 0;
      player.setTranspose(3);
      await flush();
      expect(shifter.scheduled.map((c) => c.semitones).sort()).toEqual([1, 3]);
      player.dispose();
    });

    it('plays an in-memory take without the decoder, and moves it on a nudge', async () => {
      fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
      const player = new StemPlayer();
      await player.load([{ id: 'a', url: '/a' }]);
      const take = new Float32Array(chunk + 100).fill(0.5);
      player.addLocalStem('take', { channels: [take], startSeconds: 0, recordTranspose: 0, gainDb: 0 });
      expect(sent('addStem')[0].stem).toMatchObject({ id: 'take', startSample: 0, totalSamples: chunk + 100 });
      const chunks = sent('chunk').filter((c) => c.stemId === 'take');
      expect(chunks.map((c) => c.index)).toEqual([0, 1]);
      expect(chunks[1].channels[0].length).toBe(100);
      expect(fake.decodes.some((d) => d.stemId === 'take')).toBe(false);

      player.setStemStart('take', 0.5);
      expect(last(sent('layout'))).toEqual({ type: 'layout', stemId: 'take', startSample: 22050, bus: 0 });
      player.setStemEffects('take', { reverb: 0.5 });
      expect(last(sent('effects'))).toEqual({ type: 'effects', stemId: 'take', effects: { reverb: 0.5 } });
      player.removeLocalStem('take');
      expect(last(sent('removeStem'))).toEqual({ type: 'removeStem', stemId: 'take' });
      player.dispose();
    });

    it('measures without moving the transport, and stops at once when cancelled', async () => {
      fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
      (fake.ctx as Record<string, unknown>).createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
      const onPosition = vi.fn();
      const onPlayingChange = vi.fn();
      const player = new StemPlayer({ onPosition, onPlayingChange });
      await player.load([{ id: 'a', url: '/a' }]);
      player.seek(12);
      player.armRecording({ getAudioTracks: () => [] } as unknown as MediaStream);
      onPosition.mockClear();

      const abort = new AbortController();
      const measuring = player.measureLatency(abort.signal);
      expect(sent('addStem').map((m) => m.stem.id)).toContain('__calibration');
      abort.abort();
      await flush();
      emit({ type: 'recordStopped' });
      fake.tap!.port.onmessage!({ data: { type: 'recordStopped' } });
      const result = await measuring;

      expect(result.cancelled).toBe(true);
      expect(sent('removeStem').map((m) => m.stemId)).toContain('__calibration');
      // The play button and playhead never showed the silent measuring run; afterwards the
      // position is where it was.
      expect(onPlayingChange).not.toHaveBeenCalled();
      expect(onPosition.mock.calls.map(([s]) => s)).toEqual([12]);
      player.dispose();
    });

    it('captures the microphone through the mixer and returns the batches on stop', async () => {
      fake.infos = { a: { sampleRate: 44100, channels: 2, totalSamples: chunk * 10, format: 'mp3' } };
      const source = { connect: vi.fn(), disconnect: vi.fn() };
      (fake.ctx as Record<string, unknown>).createMediaStreamSource = vi.fn(() => source);
      const player = new StemPlayer();
      await player.load([{ id: 'a', url: '/a' }]);
      const stream = { getAudioTracks: () => [{ getSettings: () => ({ latency: 0.01 }) }] } as unknown as MediaStream;
      player.armRecording(stream);
      expect(source.connect).toHaveBeenCalled();
      player.startRecording();
      expect(last(sent('record'))).toEqual({ type: 'record', on: true });
      emit({ type: 'input', position: 1000, speed: 100, frames: new Float32Array(2048) });
      expect(fake.tap!.port.posted).toEqual([{ type: 'record', on: true }]);
      const tapEmit = (data: unknown) => fake.tap!.port.onmessage!({ data });
      tapEmit({ type: 'reference', frame: 77, frames: new Float32Array(2048) });
      const stopping = player.stopRecording();
      emit({ type: 'input', position: 3048, speed: 100, frame: 2125, frames: new Float32Array(512) });
      emit({ type: 'recordStopped' });
      tapEmit({ type: 'recordStopped' }); // both the mixer and the tap have sent everything
      const captured = await stopping;
      expect(captured!.batches.map((b) => b.position)).toEqual([1000, 3048]);
      expect(captured!.batches[1].frame).toBe(2125);
      expect(captured!.reference.map((r) => r.frame)).toEqual([77]);
      expect(captured!.latency.inputLatency).toBe(0.01);
      expect(player.recording).toBe(false);
      player.disarmRecording();
      expect(source.disconnect).toHaveBeenCalled();
      player.dispose();
    });
  });
});
