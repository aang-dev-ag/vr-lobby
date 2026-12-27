import { CLIP_MAX_SEC, CLIP_MIN_SEC, CLIP_RATE, encodeWav, isSilent } from '../audio/clip.ts';
import type { ClipRecorder } from '../audio/clipRecorder.ts';

/**
 * `starting`: held, the recorder is not running yet. `listening`: recording. `waiting`: let go, and
 * the bridge has not said yet what it heard.
 */
export type TalkState = 'idle' | 'starting' | 'listening' | 'waiting';

/** `heard`: the transcript. `problem`: the player has to know. `hint`: only for whoever looks. */
export interface TalkNote {
  kind: 'heard' | 'problem' | 'hint';
  text: string;
}

/** Bridge → page after `speech`. */
export type Transcript = { text: string } | { error: { code: string; message: string } };

export interface AgentTalkOptions<Context> {
  /** Why the agent cannot be spoken to now, in words for the player; null when it can. */
  unavailable: () => string | null;
  /** The page's microphone, asked for if there is none yet. Rejects in words for the player. */
  openMic: () => Promise<MediaStreamTrack>;
  record: (track: MediaStreamTrack) => Promise<ClipRecorder>;
  /**
   * `holding` has changed: brings the outgoing voice in line with it. The player's own mute setting
   * is never touched, so there is nothing to put back but this one flag.
   */
  onHold: () => void;
  /** What "this" means: read when the player starts to speak. */
  context: () => Context;
  /** False when the bridge has gone meanwhile. */
  send: (wav: Uint8Array<ArrayBuffer>, context: Context) => Promise<boolean>;
  onChange: (state: TalkState, note?: TalkNote) => void;
}

/** The bridge gives a transcriber a minute; a bridge from before speech never answers. */
export const TRANSCRIPT_TIMEOUT_MS = 90_000;

const words = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Push-to-talk to the player's own agent. While a control is held, the microphone goes to a recording
 * and not to the friend; letting go sends the recording to the bridge. Knows nothing of buttons,
 * audio nodes or the network, and does nothing at all until the first press.
 */
export class AgentTalk<Context> {
  /** The control that is being held; its release is the only one that counts. */
  private holder: string | null = null;
  private recorder: ClipRecorder | null = null;
  private context: Context | null = null;
  /** Tells a hold apart from the one before it, across the waits in `press`. */
  private hold = 0;
  private limitTimer: ReturnType<typeof setTimeout> | undefined;
  private transcriptTimer: ReturnType<typeof setTimeout> | undefined;
  /** Recordings on their way, or at the bridge. */
  private waiting = 0;
  private disposed = false;

  constructor(private readonly opts: AgentTalkOptions<Context>) {}

  /** The player's voice belongs to the agent now, and must not reach the friend. */
  get holding(): boolean {
    return this.holder !== null;
  }

  get heldBy(): string | null {
    return this.holder;
  }

  get state(): TalkState {
    if (this.holder !== null) return this.recorder ? 'listening' : 'starting';
    return this.waiting > 0 ? 'waiting' : 'idle';
  }

  async press(source: string): Promise<void> {
    if (this.disposed || this.holder !== null) return;
    const reason = this.opts.unavailable();
    if (reason !== null) return this.report({ kind: 'problem', text: reason });

    const hold = ++this.hold;
    this.holder = source;
    this.opts.onHold();
    this.report();
    let recorder: ClipRecorder;
    try {
      this.context = this.opts.context();
      const mic = await this.opts.openMic();
      if (hold !== this.hold) return;
      recorder = await this.opts.record(mic);
    } catch (err) {
      if (hold === this.hold) this.cancel({ kind: 'problem', text: words(err) });
      return;
    }
    if (hold !== this.hold) return recorder.cancel();
    this.recorder = recorder;
    recorder.onEnded = () => this.cancel({ kind: 'problem', text: 'Your microphone stopped, so nothing was sent.' });
    this.limitTimer = setTimeout(() => {
      void this.finish({ kind: 'hint', text: `That is the longest at once (${CLIP_MAX_SEC} s), so it was sent.` });
    }, CLIP_MAX_SEC * 1000);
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
    const { recorder } = this;
    this.letGo();
    recorder?.cancel();
    this.report(note);
  }

  private async finish(note?: TalkNote): Promise<void> {
    const { recorder, context } = this;
    // The friend hears the player again at once, whatever becomes of the recording.
    this.letGo();
    if (!recorder) return this.report({ kind: 'hint', text: 'Hold it a moment longer, and speak once it is listening.' });
    this.waiting++;
    this.report(note);
    let problem: TalkNote | null;
    try {
      problem = await this.deliver(await recorder.stop(), context as Context);
    } catch (err) {
      problem = { kind: 'problem', text: `Your words could not be sent: ${words(err)}` };
    }
    if (this.disposed) return;
    if (problem) return this.settle(problem);
    if (this.waiting === 0) return; // answered already
    clearTimeout(this.transcriptTimer);
    this.transcriptTimer = setTimeout(
      () => this.lost('The lobby bridge did not say what it heard. If this keeps happening, update and restart it.'),
      TRANSCRIPT_TIMEOUT_MS,
    );
  }

  /** Null once it is with the bridge, else why it is not. */
  private async deliver(samples: Float32Array, context: Context): Promise<TalkNote | null> {
    if (this.disposed) return null;
    if (samples.length < CLIP_MIN_SEC * CLIP_RATE) {
      return { kind: 'hint', text: 'That was too short. Hold it while you speak.' };
    }
    if (isSilent(samples)) return { kind: 'problem', text: 'I heard nothing. Is your microphone on?' };
    if (await this.opts.send(encodeWav(samples), context)) return null;
    return { kind: 'problem', text: 'Not sent: the lobby bridge is not connected.' };
  }

  /** The bridge answered. One that comes late is shown all the same. */
  transcript(result: Transcript): void {
    this.settle('text' in result ? { kind: 'heard', text: result.text } : { kind: 'problem', text: result.error.message });
  }

  /** The bridge is gone, and with it whatever it had not answered yet. */
  linkLost(): void {
    this.cancel({ kind: 'problem', text: 'The lobby bridge went away, so nothing was sent.' });
    this.lost('The lobby bridge went away before it said what it heard. Say it again.');
  }

  dispose(): void {
    this.cancel();
    this.disposed = true;
    this.waiting = 0;
    clearTimeout(this.transcriptTimer);
  }

  private lost(text: string): void {
    if (this.waiting === 0) return;
    this.waiting = 1;
    this.settle({ kind: 'problem', text });
  }

  private settle(note: TalkNote): void {
    if (this.disposed) return;
    this.waiting = Math.max(0, this.waiting - 1);
    if (this.waiting === 0) clearTimeout(this.transcriptTimer);
    this.report(note);
  }

  private letGo(): void {
    clearTimeout(this.limitTimer);
    this.hold++;
    this.holder = null;
    this.recorder = null;
    this.context = null;
    this.opts.onHold();
  }

  private report(note?: TalkNote): void {
    if (!this.disposed) this.opts.onChange(this.state, note);
  }
}
