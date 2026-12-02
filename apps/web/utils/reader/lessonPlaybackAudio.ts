import SignalsmithStretch from 'signalsmith-stretch';
import workletUrl from './signalsmithWorklet?worker&url';

// Ship the complete module: serialized functions can refer to bundle-local helpers.
SignalsmithStretch.moduleUrl = workletUrl;

// Preserve the library's default clock notification interval.
const CLOCK_UPDATE_SECONDS = 0.1;
// The worklet limiter looks ahead by one Web Audio render quantum.
const RENDER_QUANTUM = 128;

export type PlaybackRecording = { index: number; buffer: AudioBuffer };
export type PlaybackPosition = { index: number; time: number; duration: number };
type BufferedRecording = PlaybackRecording & { begin: number; end: number };
type StretchNode = Awaited<ReturnType<typeof SignalsmithStretch>>;

/** One sample stream preserves pitch and passage boundaries without event-driven hand-offs. */
export class LessonPlaybackAudio {
  private audioContext?: AudioContext;
  private node: Promise<StretchNode> | null = null;
  private failed = false;
  private operation = Promise.resolve();
  private stretchOrigin: number | null = null;
  private recordings: BufferedRecording[] = [];
  private anchor: { input: number; output: number; speed: number } | null = null;
  private pausedPosition: PlaybackPosition | null = null;
  private generation = 0;
  private speed = 1;
  private lastPosition: PlaybackPosition | null = null;
  private sources: AudioBufferSourceNode[] = [];
  private nativeGain?: GainNode;
  private processedGain?: GainNode;
  private stretcher?: { node: StretchNode; limiter: AudioWorkletNode };
  private processedConnected = false;
  private clockTimer: ReturnType<typeof setInterval> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  onPosition: ((position: PlaybackPosition) => void) | null = null;
  onEnded: (() => void) | null = null;
  onError: ((error: unknown) => void) | null = null;

  private get context() {
    if (!this.audioContext) throw new Error('Audio context must be initialized');
    return this.audioContext;
  }

  private requireStretcher() {
    if (!this.stretcher) throw new Error('Audio stretcher must be initialized');
    return this.stretcher;
  }

  private ensureContext() {
    if (this.failed) throw new Error('Audio context requires an explicit unlock');
    if (this.audioContext) return this.audioContext;

    try {
      const context = new AudioContext();
      this.audioContext = context;
      context.onstatechange = () => {
        if (this.audioContext === context && context.state === 'closed')
          this.reportError(new Error('Audio context closed'));
      };
      this.nativeGain = context.createGain();
      this.nativeGain.connect(context.destination);
      return context;
    } catch (error) {
      this.reportError(error);
      throw error;
    }
  }

  private ensureStretcher() {
    if (this.node !== null) return this.node;
    const pending = this.createNode(this.ensureContext());
    this.node = pending;
    void pending.catch(() => {
      if (this.node === pending) this.node = null;
    });
    return pending;
  }

  private async createNode(context: AudioContext) {
    const node = await SignalsmithStretch(context, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    if (this.audioContext !== context) return node;
    node.onprocessorerror = () => {
      if (this.audioContext === context && this.stretcher?.node === node && this.processedConnected)
        this.reportError(new Error('Audio processing failed'));
    };
    const limiter = new AudioWorkletNode(context, 'lesson-peak-limiter', {
      outputChannelCount: [2],
    });
    limiter.onprocessorerror = node.onprocessorerror;
    await node.setUpdateInterval(CLOCK_UPDATE_SECONDS, this.tick);
    if (this.audioContext === context) {
      this.stretcher = { node, limiter };
      this.processedGain = context.createGain();
      this.processedGain.gain.value = 0;
    }
    return node;
  }

  async unlock() {
    this.failed = false;
    await this.resumeContext();
  }

  private async resumeContext() {
    const context = this.ensureContext();
    try {
      await context.resume();
    } catch (error) {
      if (this.audioContext === context) this.reportError(error);
      throw error;
    }
  }

  async decode(bytes: Uint8Array): Promise<AudioBuffer> {
    return this.ensureContext().decodeAudioData(Uint8Array.from(bytes).buffer);
  }

  evictBefore(index: number) {
    const dropCount = this.recordings.findIndex(recording => recording.index >= index);
    if (dropCount <= 0) return;
    this.recordings.splice(0, dropCount);
    const keptBegin = this.recordings[0].begin;
    const generation = this.generation;
    const session = this.node;
    if (session === null || this.stretchOrigin === null) return;
    void this.enqueue(async () => {
      if (generation !== this.generation || this.stretchOrigin === null) return;
      const node = await session;
      // The worklet counts integer samples. Round away accumulated clock error at clip boundaries.
      const sampleRate = this.context.sampleRate;
      const cutoff = Math.round((keptBegin - this.stretchOrigin) * sampleRate) / sampleRate;
      await node.dropBuffers(cutoff);
    }).catch(error => {
      if (session === this.node) this.reportError(error);
    });
  }

  get position(): PlaybackPosition | null {
    return this.activePosition ?? this.pausedPosition;
  }

  get activePosition(): PlaybackPosition | null {
    if (!this.anchor) return null;
    const input = this.inputTime();
    const active =
      this.recordings.find(recording => recording.end > input) ?? this.recordings.at(-1);
    if (!active) return null;
    return {
      index: active.index,
      duration: active.buffer.duration,
      time: Math.min(active.buffer.duration, Math.max(0, input - active.begin)),
    };
  }

  async start(
    recordings: readonly PlaybackRecording[],
    offset: number,
    speed: number,
    signal: AbortSignal
  ) {
    this.pause();
    const generation = this.generation;
    this.speed = speed;
    await this.resumeContext();
    signal.throwIfAborted();
    if (generation !== this.generation) return;
    if (this.speed !== 1) await this.loadForStart(generation, signal);
    await this.enqueue(async () => {
      if (generation !== this.generation) return;
      signal.throwIfAborted();
      this.addRecordings(recordings);
      await this.startOutput(generation, offset, signal);
      if (generation !== this.generation) return;
      this.lastPosition = null;
      this.publish();
      this.clockTimer = setInterval(this.tick, CLOCK_UPDATE_SECONDS * 1000);
      this.tick();
    });
  }

  private async loadForStart(generation: number, signal: AbortSignal) {
    try {
      return await this.ensureStretcher();
    } catch (error) {
      if (generation !== this.generation || signal.aborted || this.speed === 1) return null;
      this.reportError(error);
      throw error;
    }
  }

  private async startOutput(generation: number, offset: number, signal: AbortSignal) {
    if (this.speed !== 1) {
      const node = await this.loadForStart(generation, signal);
      if (generation !== this.generation) return;
      signal.throwIfAborted();
      if (node && this.speed !== 1) await this.hydrate(node);
    }
    if (generation !== this.generation) return;
    signal.throwIfAborted();
    const input = Math.min(offset, this.recordings[0].buffer.duration);
    const output = this.context.currentTime;
    this.anchor = { input, output, speed: this.speed };
    if (this.speed === 1) this.activateNative(false);
    else await this.routeProcessed(this.requireStretcher().node, input, output, false);
  }

  select(recording: PlaybackRecording, offset: number) {
    this.pause();
    this.pausedPosition = {
      index: recording.index,
      time: offset,
      duration: recording.buffer.duration,
    };
    this.lastPosition = null;
  }

  append(recordings: readonly PlaybackRecording[]) {
    const generation = this.generation;
    return this.enqueue(async () => {
      if (!this.anchor || generation !== this.generation) return;
      const last = this.recordings.at(-1);
      // A late append must not turn elapsed silence into skipped narration.
      if (last && this.inputTime() >= last.end) {
        this.tick();
        return;
      }
      const added = this.addRecordings(
        recordings.filter(recording => !last || recording.index > last.index)
      );
      if (this.anchor.speed === 1) this.scheduleNative(added);
      else if (this.stretchOrigin !== null)
        await this.sendBuffers(this.requireStretcher().node, added);
    });
  }

  changeSpeed(speed: number) {
    this.speed = speed;
    if (!this.anchor || this.anchor.speed === speed) return;
    const generation = this.generation;
    const transition = async () => {
      if (speed !== 1) await this.ensureStretcher();
      await this.enqueue(async () => {
        if (!this.anchor || generation !== this.generation || this.speed !== speed) return;
        if (this.anchor.speed === speed) return;
        if (speed === 1) {
          this.activateNative(true);
          return;
        }
        const node = this.requireStretcher().node;
        if (this.disconnectTimer !== null) await this.retireStretcher(node);
        await this.hydrate(node);
        if (generation === this.generation && this.anchor?.speed === 1 && this.speed === 1)
          await this.retireStretcher(node);
        if (!this.anchor || generation !== this.generation || this.speed !== speed) return;
        const input = this.inputTime();
        const output = this.context.currentTime;
        if (input >= (this.recordings.at(-1)?.end ?? 0)) {
          this.tick();
          return;
        }
        await this.routeProcessed(node, input, output, true);
      });
    };
    return transition().catch(error => {
      if (generation === this.generation && this.speed === speed) this.reportError(error);
    });
  }

  pause() {
    this.stopClock();
    this.stopSources();
    if (this.nativeGain) this.nativeGain.gain.cancelScheduledValues(0);
    if (this.processedGain) {
      this.processedGain.gain.cancelScheduledValues(0);
      this.processedGain.gain.value = 0;
    }
    this.disconnectProcessed();
    this.recordings = [];
    const session = this.node;
    if (session === null || this.failed) return;
    void this.enqueue(async () => {
      if (this.node === session && this.stretchOrigin !== null)
        await this.retireStretcher(await session);
    }).catch(error => {
      if (this.node === session) this.reportError(error);
    });
  }

  close() {
    this.stopClock();
    this.stopSources();
    this.disconnectProcessed();
    this.onPosition = null;
    this.onEnded = null;
    this.releaseContext();
  }

  private releaseContext() {
    const context = this.audioContext;
    this.node = null;
    this.stretcher = undefined;
    this.nativeGain = undefined;
    this.processedGain = undefined;
    this.stretchOrigin = null;
    this.recordings = [];
    this.sources = [];
    this.audioContext = undefined;
    this.operation = Promise.resolve();
    if (!context) return;
    context.onstatechange = null;
    void context.close().catch(error => console.error('Lesson audio close failed', error));
  }

  private stopSources(when = this.audioContext?.currentTime ?? 0) {
    for (const source of this.sources) {
      source.onended = () => {
        source.disconnect();
        this.sources = this.sources.filter(active => active !== source);
      };
      source.stop(when);
    }
  }

  private scheduleNative(recordings = this.recordings, preserveOffset = false) {
    const anchor = this.anchor;
    if (!anchor) throw new Error('Native playback requires a recording clock');
    const pending = recordings
      .filter(recording => recording.end > anchor.input)
      .map(recording => ({ recording, source: this.createNativeSource(recording) }));
    // Construct nodes first: slow device setup must not discard the requested opening.
    const output = Math.max(anchor.output, this.context.currentTime);
    const input = preserveOffset
      ? anchor.input
      : anchor.input + (output - anchor.output) * anchor.speed;
    for (const { recording, source } of pending) {
      if (recording.end <= input) {
        source.disconnect();
        continue;
      }
      source.start(
        output + Math.max(0, recording.begin - input),
        Math.max(0, input - recording.begin)
      );
      this.sources.push(source);
    }
    return { input, output, speed: 1 };
  }

  private createNativeSource(recording: BufferedRecording) {
    const source = this.context.createBufferSource();
    source.buffer = recording.buffer;
    const gain = this.nativeGain;
    if (!gain) throw new Error('Native playback requires a gain node');
    source.connect(gain);
    source.onended = () => {
      source.disconnect();
      this.sources = this.sources.filter(active => active !== source);
      this.tick();
    };
    return source;
  }

  private disconnectProcessed() {
    if (this.disconnectTimer !== null) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
    if (!this.processedConnected) return;
    const { node, limiter } = this.requireStretcher();
    node.disconnect();
    limiter.disconnect();
    this.processedGain?.disconnect();
    this.processedConnected = false;
  }

  private async routeProcessed(
    node: StretchNode,
    input: number,
    output: number,
    transition: boolean
  ) {
    const lookahead = RENDER_QUANTUM / this.context.sampleRate;
    const fade = transition ? lookahead : 0;
    const origin = this.stretchOrigin;
    if (origin === null) throw new Error('Processed playback requires PCM');
    const prime = !this.processedConnected;
    const fadeStart = output + (transition && prime ? lookahead : 0);
    this.anchor = {
      input,
      output: output + (!transition && prime ? lookahead : 0),
      speed: this.speed,
    };
    this.crossfade(false, output, fadeStart, fade);
    this.stopSources(fadeStart + fade);
    if (!this.processedConnected) {
      const { limiter } = this.requireStretcher();
      const gain = this.processedGain;
      if (!gain) throw new Error('Processed playback requires a gain node');
      limiter.port.postMessage('reset');
      node.connect(limiter);
      limiter.connect(gain);
      gain.connect(this.context.destination);
      this.processedConnected = true;
    }
    // Fresh lookahead needs a real block: retain native playback while it primes.
    // An already-running limiter carries its delay in the existing stream.
    await node.schedule({
      active: true,
      input: input - origin + (transition && prime ? lookahead * this.speed : 0),
      output: prime ? output : output - lookahead,
      outputTime: output,
      rate: this.speed,
      semitones: 0,
    });
  }

  private activateNative(transition: boolean) {
    if (transition) {
      this.stopSources(this.context.currentTime);
    }
    this.anchor = this.scheduleNative(this.recordings, !transition);
    const output = this.anchor.output;
    const fade = transition ? RENDER_QUANTUM / this.context.sampleRate : 0;
    this.crossfade(true, output, output, fade);
    if (this.stretchOrigin === null) return;

    const session = this.node;
    const generation = this.generation;
    const fadeEnd = output + fade;
    const finish = () => {
      if (this.context.currentTime < fadeEnd) {
        this.disconnectTimer = setTimeout(finish, CLOCK_UPDATE_SECONDS * 1000);
        return;
      }
      void this.enqueue(async () => {
        if (generation === this.generation && this.anchor?.speed === 1)
          await this.retireStretcher(this.requireStretcher().node);
      }).catch(error => {
        if (this.node === session) this.reportError(error);
      });
    };
    this.disconnectTimer = setTimeout(
      finish,
      Math.max(0, fadeEnd - this.context.currentTime) * 1000
    );
  }

  private async retireStretcher(node: StretchNode) {
    this.disconnectProcessed();
    this.stretchOrigin = null;
    await node.stop();
    await node.dropBuffers();
  }

  private crossfade(native: boolean, output: number, start: number, duration: number) {
    for (const [gain, target] of [
      [this.nativeGain?.gain, native ? 1 : 0],
      [this.processedGain?.gain, native ? 0 : 1],
    ] as const) {
      if (!gain) continue;
      const current = gain.value;
      gain.cancelScheduledValues(output);
      gain.setValueAtTime(current, start);
      gain.linearRampToValueAtTime(target, start + duration);
    }
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.operation.then(operation);
    // Each caller observes its own error; later user actions can still recover.
    this.operation = next.catch(() => {});
    return next;
  }

  private addRecordings(recordings: readonly PlaybackRecording[]) {
    return recordings.map(recording => {
      const begin = this.recordings.at(-1)?.end ?? 0;
      const buffered = { ...recording, begin, end: begin + recording.buffer.duration };
      this.recordings.push(buffered);
      return buffered;
    });
  }

  private async hydrate(node: StretchNode) {
    if (this.stretchOrigin !== null) return;
    const first = this.recordings[0];
    if (!first) return;
    this.stretchOrigin = first.begin;
    await this.sendBuffers(node, this.recordings);
  }

  private async sendBuffers(node: StretchNode, recordings: readonly BufferedRecording[]) {
    // One message port preserves sample order; acknowledge the whole batch before playback.
    await Promise.all(
      recordings.map(({ buffer }) =>
        node.addBuffers(
          Array.from({ length: buffer.numberOfChannels }, (_, channel) =>
            buffer.getChannelData(channel)
          )
        )
      )
    );
  }

  private inputTime() {
    const anchor = this.anchor;
    if (!anchor) throw new Error('Audio clock must be running');
    return anchor.input + Math.max(0, this.context.currentTime - anchor.output) * anchor.speed;
  }

  private stopClock() {
    this.pausedPosition = this.position;
    this.anchor = null;
    this.generation++;
    if (this.clockTimer !== null) clearInterval(this.clockTimer);
    this.clockTimer = null;
  }

  private reportError(error: unknown) {
    this.stopClock();
    this.stopSources();
    this.disconnectProcessed();
    this.failed = true;
    this.releaseContext();
    console.error('Lesson audio failed', error);
    this.onError?.(error);
  }

  private publish() {
    const position = this.position;
    if (!position) return;
    if (
      position.index !== this.lastPosition?.index ||
      Math.floor(position.time) !== Math.floor(this.lastPosition.time)
    ) {
      this.lastPosition = position;
      this.onPosition?.(position);
    }
  }

  private tick = () => {
    if (!this.anchor) return;
    this.publish();
    const last = this.recordings.at(-1);
    if (last && this.inputTime() >= last.end) {
      this.pause();
      this.onEnded?.();
      return;
    }
  };
}
