/**
 * The sound of this PC's forwarded screen, as the friend is sent it. Its computer captures everything that PC
 * plays, the lobby's own playing of the friend and of the agents included, and a page cannot ask it to leave
 * those out. So the sound is cut while the lobby is saying somebody's words, and the friend does not hear
 * themselves come back.
 */

/**
 * How long the cut outlasts the last word heard here. The captured copy is behind the voice by this PC's audio
 * output, the capture, the stream to the page and its jitter buffer.
 */
export const HOLD_MS = 600;
/** How often it is asked whether somebody is heard. By a timer: a covered window draws no frames. */
export const LOOK_MS = 50;

/**
 * Forwarded screens' sounds, by screen: another computer's are played here too and sent as they are; this PC's
 * is heard from the PC itself, so it is only sent. Played again it would be heard twice, the friend with it.
 */
export function splitScreenSound(sounds: Iterable<readonly [string, MediaStreamTrack, boolean]>): {
  elsewhere: Map<string, MediaStreamTrack>;
  ofThisPc: Map<string, MediaStreamTrack>;
} {
  const elsewhere = new Map<string, MediaStreamTrack>();
  const ofThisPc = new Map<string, MediaStreamTrack>();
  for (const [id, track, here] of sounds) (here ? elsewhere : ofThisPc).set(id, track);
  return { elsewhere, ofThisPc };
}

export interface QuietGate {
  /** Whether the sound is to be cut now. */
  cut(talking: boolean, nowMs: number): boolean;
}

export function quietGate(): QuietGate {
  let until = -Infinity;
  return {
    cut(talking, nowMs) {
      if (talking) until = nowMs + HOLD_MS;
      return nowMs < until;
    },
  };
}

interface Sent {
  from: MediaStreamTrack;
  out: MediaStreamTrack;
  gain: GainNode;
  nodes: AudioNode[];
  sink: HTMLAudioElement;
}

export class ScreenSoundSend {
  private readonly sent = new Map<string, Sent>();
  /** The track last asked for, by id: one that waits for the context gives up when it changes. */
  private readonly wanted = new Map<string, MediaStreamTrack>();
  private readonly gate = quietGate();
  private cut = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly context: () => Promise<AudioContext>,
    /** A track to send is there. */
    private readonly ready: () => void,
    /** The lobby is playing somebody's words on this PC. */
    private readonly talking: () => boolean,
  ) {}

  /** Exactly these are sent. */
  set(tracks: ReadonlyMap<string, MediaStreamTrack>): void {
    for (const id of this.wanted.keys()) if (!tracks.has(id)) this.remove(id);
    for (const [id, track] of tracks) {
      if (this.wanted.get(id) === track) continue;
      this.remove(id);
      this.wanted.set(id, track);
      void this.add(id, track).catch((err: unknown) => console.warn('[vr-lobby] a screen’s sound cannot be sent:', err));
    }
  }

  /** What goes to the friend for that screen; null until it is ready. */
  track(id: string): MediaStreamTrack | null {
    return this.sent.get(id)?.out ?? null;
  }

  private look(): void {
    // A bridge link that was closed, as by a live update, ends its tracks and tells nobody.
    for (const [id, { from }] of this.sent) if (from.readyState === 'ended') this.remove(id);
    if (this.sent.size === 0) return;
    const cut = this.gate.cut(this.talking(), performance.now());
    if (cut === this.cut) return;
    this.cut = cut;
    for (const { gain } of this.sent.values()) this.level(gain);
  }

  /** Shut at once, opened gently. */
  private level(gain: GainNode): void {
    gain.gain.setTargetAtTime(this.cut ? 0 : 1, gain.context.currentTime, this.cut ? 0.005 : 0.08);
  }

  private async add(id: string, from: MediaStreamTrack): Promise<void> {
    const ctx = await this.context();
    if (this.wanted.get(id) !== from) return;
    const stream = new MediaStream([from]);
    // Chromium pulls WebRTC audio into WebAudio only while an element plays it (crbug/933677).
    const sink = document.createElement('audio');
    sink.muted = true;
    sink.autoplay = true;
    sink.srcObject = stream;
    void sink.play()?.catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = this.cut ? 0 : 1;
    const to = ctx.createMediaStreamDestination();
    source.connect(gain);
    gain.connect(to);
    const out = to.stream.getAudioTracks()[0]!;
    this.sent.set(id, { from, out, gain, nodes: [source, gain, to], sink });
    this.timer ??= setInterval(() => this.look(), LOOK_MS);
    this.ready();
  }

  private remove(id: string): void {
    this.wanted.delete(id);
    const entry = this.sent.get(id);
    if (!entry) return;
    this.sent.delete(id);
    for (const node of entry.nodes) node.disconnect();
    entry.out.stop();
    entry.sink.pause();
    entry.sink.srcObject = null;
    if (this.sent.size > 0) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
