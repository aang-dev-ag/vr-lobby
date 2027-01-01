import { CLIP_RATE, StreamResampler } from './clip.ts';

export interface ClipRecorder {
  /** Ends the recording and gives what was heard, at `CLIP_RATE`. */
  stop(): Promise<Float32Array>;
  /** Ends it and throws it away. */
  cancel(): void;
  /** The microphone went away. */
  onEnded: (() => void) | null;
}

const PROCESSOR = 'vr-lobby-clip';
/** Audio blocks arrive on the main thread in pieces of this many samples (21 ms at 48 kHz). */
const PIECE = 1024;
const FLUSH_TIMEOUT_MS = 250;

/** Inline, so that nothing is fetched when the player first presses the button. */
const WORKLET = `
registerProcessor('${PROCESSOR}', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(${PIECE});
    this.n = 0;
    this.done = false;
    this.port.onmessage = () => {
      this.done = true;
      this.port.postMessage(this.buf.slice(0, this.n));
      this.port.postMessage(null);
    };
  }
  process(inputs) {
    if (this.done) return false;
    const input = inputs[0][0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      this.buf[this.n++] = input[i];
      if (this.n === this.buf.length) {
        this.port.postMessage(this.buf);
        this.n = 0;
      }
    }
    return true;
  }
});`;

const loaded = new WeakMap<AudioContext, Promise<void>>();

function loadWorklet(ctx: AudioContext): Promise<void> {
  let ready = loaded.get(ctx);
  if (!ready) {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    ready = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    loaded.set(ctx, ready);
    // A failure is not kept: the next recording tries again.
    ready.catch(() => loaded.delete(ctx));
  }
  return ready;
}

interface Tap {
  node: AudioNode;
  /** Delivers what is still in the node, then resolves. */
  flush(): Promise<void>;
}

async function workletTap(ctx: AudioContext, onSamples: (samples: Float32Array) => void): Promise<Tap> {
  await loadWorklet(ctx);
  const node = new AudioWorkletNode(ctx, PROCESSOR, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
  let flushed = (): void => {};
  node.port.onmessage = (ev: MessageEvent<Float32Array | null>) => {
    if (ev.data) onSamples(ev.data);
    else flushed();
  };
  return {
    node,
    flush: () =>
      new Promise((resolve) => {
        // A suspended context may never answer.
        const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
        flushed = () => {
          clearTimeout(timer);
          resolve();
        };
        node.port.postMessage('stop');
      }),
  };
}

/** Deprecated, but everywhere: for a browser or a policy that refuses the worklet. */
function scriptTap(ctx: AudioContext, onSamples: (samples: Float32Array) => void): Tap {
  const node = ctx.createScriptProcessor(PIECE, 1, 1);
  node.onaudioprocess = (ev) => onSamples(ev.inputBuffer.getChannelData(0));
  return { node, flush: async () => {} };
}

export interface ClipOptions {
  /** Gets what is recorded as it comes, at `rate`; the last of it during `stop()`. */
  onSamples?: (samples: Float32Array) => void;
  /** Where the recording stops growing; without it, never. */
  maxSeconds?: number;
  /** Output sample rate in Hz (default `CLIP_RATE`, 16 kHz). */
  rate?: number;
}

/**
 * Records the microphone the page already has. It listens to a clone of the track: the clone has its
 * own `enabled`, so a player who has muted themselves for the friend is still heard by this one.
 * No second `getUserMedia`, which would start another echo canceller on the Steam Frame.
 */
export async function recordClip(track: MediaStreamTrack, ctx: AudioContext, options: ClipOptions = {}): Promise<ClipRecorder> {
  const mic = track.clone();
  mic.enabled = true;

  const rate = options.rate ?? CLIP_RATE;
  const resampler = new StreamResampler(ctx.sampleRate, rate);
  const pieces: Float32Array[] = [];
  const room = rate * (options.maxSeconds ?? Infinity);
  let length = 0;
  let open = true;
  const keep = (samples: Float32Array): void => {
    const piece = samples.subarray(0, room - length);
    if (piece.length === 0) return;
    pieces.push(piece);
    length += piece.length;
    options.onSamples?.(piece);
  };
  const onSamples = (samples: Float32Array): void => {
    if (open) keep(resampler.push(samples));
  };

  let source: MediaStreamAudioSourceNode | null = null;
  let tap: Tap | null = null;
  const release = (): void => {
    open = false;
    mic.onended = null;
    mic.stop();
    source?.disconnect();
    tap?.node.disconnect();
  };

  try {
    try {
      tap = await workletTap(ctx, onSamples);
    } catch (err) {
      console.warn('[vr-lobby] AudioWorklet unavailable; recording without it:', err);
      tap = scriptTap(ctx, onSamples);
    }
    source = ctx.createMediaStreamSource(new MediaStream([mic]));
    source.connect(tap.node);
    // A node is only run when it leads somewhere. It puts out silence.
    tap.node.connect(ctx.destination);
  } catch (err) {
    release();
    throw err;
  }

  const recorder: ClipRecorder = {
    onEnded: null,
    async stop() {
      await tap?.flush();
      release();
      keep(resampler.flush());
      const all = new Float32Array(length);
      let at = 0;
      for (const piece of pieces) {
        all.set(piece, at);
        at += piece.length;
      }
      return all;
    },
    cancel: release,
  };
  mic.onended = () => recorder.onEnded?.();
  return recorder;
}
