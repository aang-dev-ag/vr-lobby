import { CLIP_MIN_SEC, CLIP_RATE, isSilent } from '../../audio/clip.ts';
import type { ClipRecorder } from '../../audio/clipRecorder.ts';

/**
 * `starting`: held, the recorder is not running yet. `listening`: recording. `waiting`: let go, and
 * the bridge has not said yet what it heard.
 */
export type TalkState = 'idle' | 'starting' | 'listening' | 'waiting';

/** `partial`: what was heard so far. `heard`: the transcript. `problem`: the player has to know. `hint`: only for whoever looks. */
export interface TalkNote {
  kind: 'partial' | 'heard' | 'problem' | 'hint';
  text: string;
}

/** A recording that the bridge writes down while it is spoken (audio/listenStream.ts). */
export interface TalkStream {
  push(samples: Float32Array): void;
  /** The whole text. After a rejection the recording is still there, and this tries again. */
  finish(): Promise<string>;
  cancel(): void;
}

export interface AgentTalkOptions<Context> {
  /** Why the agent cannot be spoken to now, in words for the player; null when it can. */
  unavailable: () => string | null;
  /** The page's microphone, asked for if there is none yet. Rejects in words for the player. */
  openMic: () => Promise<MediaStreamTrack>;
  /** `onSamples` gets the recording as it comes. */
  record: (track: MediaStreamTrack, onSamples: (samples: Float32Array) => void) => Promise<ClipRecorder>;
  /** A new recording for the bridge; null when it cannot write one down. */
  listen: (onText: (text: string) => void) => TalkStream | null;
  /**
   * Who the words are for and what "this" means: read when the player starts to speak with `source`.
   */
  context: (source: string) => Context;
  /** The text to whoever it is for. False when there is no agent to give it to; a string says why not. */
  send: (text: string, context: Context) => boolean | string;
  /** Whether a recording that could not be written down is tried again later. Without it, every one is. */
  keep?: (context: Context) => boolean;
  onChange: (state: TalkState, note?: TalkNote) => void;
}

/** Recordings that could not be written down yet; the oldest goes when there are more. */
export const MAX_KEPT = 5;
/**
 * How long the recording goes on after the control is let go. People let go while they finish the
 * last word, and the microphone's sound reaches the page a little after it was spoken.
 */
export const RELEASE_TAIL_MS = 400;
/** Failures that another try cannot cure. */
const HOPELESS = ['bad_token', 'stt_not_configured'];

interface Utterance<Context> {
  stream: TalkStream;
  context: Context;
}

const rms = (samples: Float32Array): number => Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / (samples.length || 1));

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Push-to-talk to the player's own agent. While a control is held, the microphone is recorded and
 * streamed to the bridge, and the friend goes on hearing the player; letting go sends the text to the
 * agent. There is no limit on how long one holds. What could not be written down is kept and tried
 * again. Knows nothing of buttons, audio nodes or the network, and does nothing until the first press.
 */
export class AgentTalk<Context> {
  /** The control that is being held; its release is the only one that counts. */
  private holder: string | null = null;
  private recorder: ClipRecorder | null = null;
  private loudness = 0;
  private current: Utterance<Context> | null = null;
  /** Tells a hold apart from the one before it, across the waits in `press`. */
  private hold = 0;
  /** Recordings on their way, or at the bridge. */
  private waiting = 0;
  /** Those the bridge could not write down yet, oldest first. */
  private kept: Utterance<Context>[] = [];
  /** Streams that are being written down now. */
  private readonly written = new Set<TalkStream>();
  /** Keeps the texts in the order they were spoken in. */
  private order: Promise<void> = Promise.resolve();
  /** Raised by `abandon`: what was under way before is not sent. */
  private generation = 0;
  private disposed = false;

  constructor(private readonly opts: AgentTalkOptions<Context>) {}

  /** A control is held: the player is speaking to the agent, or is about to. */
  get holding(): boolean {
    return this.holder !== null;
  }

  get heldBy(): string | null {
    return this.holder;
  }

  /** How loud the microphone is in the recording that is running (RMS, 0..1); 0 when none is. */
  get level(): number {
    return this.recorder ? this.loudness : 0;
  }

  get state(): TalkState {
    if (this.holder !== null) return this.recorder ? 'listening' : 'starting';
    return this.waiting > 0 ? 'waiting' : 'idle';
  }

  /** How many recordings wait to be tried again. */
  get keptCount(): number {
    return this.kept.length;
  }

  async press(source: string): Promise<void> {
    if (this.disposed || this.holder !== null) return;
    const reason = this.opts.unavailable();
    if (reason !== null) return this.report({ kind: 'problem', text: reason });

    const hold = ++this.hold;
    this.holder = source;
    this.loudness = 0;
    this.report();
    let recorder: ClipRecorder;
    let stream: TalkStream | null = null;
    let context: Context;
    try {
      context = this.opts.context(source);
      const mic = await this.opts.openMic();
      if (hold !== this.hold) return;
      stream = this.opts.listen((text) => {
        if (hold === this.hold && text) this.report({ kind: 'partial', text });
      });
      if (!stream) throw new Error('The lobby bridge cannot write down speech: set up [stt] in its configuration.');
      const to = stream;
      recorder = await this.opts.record(mic, (samples) => {
        if (hold === this.hold) this.loudness = rms(samples);
        to.push(samples);
      });
    } catch (err) {
      stream?.cancel();
      if (hold === this.hold) this.cancel({ kind: 'problem', text: words(err) });
      return;
    }
    if (hold !== this.hold) {
      recorder.cancel();
      stream.cancel();
      return;
    }
    this.recorder = recorder;
    this.current = { stream, context };
    recorder.onEnded = () => this.cancel({ kind: 'problem', text: 'Your microphone stopped, so nothing was sent.' });
    this.report();
  }

  release(source: string): void {
    if (this.holder === source) void this.finish();
  }

  /** For a control that cannot be held, such as a menu item: starts, or stops and sends. */
  toggle(source: string): void {
    if (this.holder === source) void this.finish();
    else void this.press(source);
  }

  /** Stops and throws the recording away. Does nothing when no control is held. */
  cancel(note?: TalkNote): void {
    if (this.holder === null) return;
    const { recorder, current } = this;
    this.letGo();
    recorder?.cancel();
    current?.stream.cancel();
    this.report(note);
  }

  private async finish(): Promise<void> {
    const { recorder, current } = this;
    this.letGo();
    if (!recorder || !current) return this.report({ kind: 'hint', text: 'Hold it a moment longer, and speak once it is listening.' });
    this.waiting++;
    const generation = this.generation;
    await new Promise((resolve) => setTimeout(resolve, RELEASE_TAIL_MS));
    // Told only now, so that the chime that says "stopped" is not in the recording.
    this.report();
    let samples: Float32Array;
    try {
      samples = await recorder.stop();
    } catch (err) {
      current.stream.cancel();
      return this.settle(generation, { kind: 'problem', text: `Your words could not be sent: ${words(err)}` });
    }
    if (generation !== this.generation) return current.stream.cancel();
    const nothing: TalkNote | null =
      samples.length < (CLIP_MIN_SEC + RELEASE_TAIL_MS / 1000) * CLIP_RATE
        ? { kind: 'hint', text: 'That was too short. Hold it while you speak.' }
        : isSilent(samples)
          ? { kind: 'problem', text: 'I heard nothing. Is your microphone on?' }
          : null;
    if (nothing) {
      current.stream.cancel();
      return this.settle(generation, nothing);
    }
    this.deliver(current);
  }

  /** Writes one down and sends it, after those spoken before it. */
  private deliver(utterance: Utterance<Context>): void {
    const generation = this.generation;
    // Written down side by side, sent one after the other.
    this.written.add(utterance.stream);
    const written = utterance.stream.finish().then(
      (text) => ({ text }),
      (error: unknown) => ({ error }),
    );
    this.order = this.order.then(async () => {
      const result = await written;
      this.written.delete(utterance.stream);
      if (generation !== this.generation) return utterance.stream.cancel();
      if ('text' in result) {
        const text = result.text.trim();
        if (!text) return this.settle(generation, { kind: 'problem', text: 'I heard nothing that could be written down.' });
        const sent = this.opts.send(text, utterance.context);
        if (sent !== true) {
          return this.settle(generation, { kind: 'problem', text: sent || 'Not sent: personas are off.' });
        }
        this.settle(generation, { kind: 'heard', text });
        // The bridge writes down speech again: now is the time for what it could not.
        this.retry();
        return;
      }
      const code = (result.error as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && HOPELESS.includes(code)) {
        utterance.stream.cancel();
        return this.settle(generation, { kind: 'problem', text: words(result.error) });
      }
      // Words for a text field are not typed later, when the player is elsewhere.
      if (this.opts.keep && !this.opts.keep(utterance.context)) {
        utterance.stream.cancel();
        return this.settle(generation, { kind: 'problem', text: `${words(result.error)} Nothing was sent.` });
      }
      this.kept.push(utterance);
      while (this.kept.length > MAX_KEPT) this.kept.shift()?.stream.cancel();
      this.settle(generation, {
        kind: 'problem',
        text: `${words(result.error)} What you said is kept, and goes out when this works again.`,
      });
    });
  }

  /** Tries what is kept again: call when the bridge is back. */
  retry(): void {
    const again = this.kept;
    if (this.disposed || again.length === 0) return;
    this.kept = [];
    this.waiting += again.length;
    this.report();
    for (const utterance of again) this.deliver(utterance);
  }

  /** The agent is off: whatever is under way or kept is thrown away. */
  abandon(note?: TalkNote): void {
    this.cancel();
    const lost = this.waiting + this.kept.length;
    this.generation++;
    this.order = Promise.resolve();
    for (const stream of this.written) stream.cancel();
    this.written.clear();
    for (const { stream } of this.kept) stream.cancel();
    this.kept = [];
    this.waiting = 0;
    if (lost > 0) this.report(note);
  }

  dispose(): void {
    this.abandon();
    this.disposed = true;
  }

  private settle(generation: number, note: TalkNote): void {
    if (this.disposed || generation !== this.generation) return;
    this.waiting = Math.max(0, this.waiting - 1);
    this.report(note);
  }

  private letGo(): void {
    this.hold++;
    this.holder = null;
    this.recorder = null;
    this.current = null;
  }

  private report(note?: TalkNote): void {
    if (!this.disposed) this.opts.onChange(this.state, note);
  }
}
