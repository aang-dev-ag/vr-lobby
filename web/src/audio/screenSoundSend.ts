/**
 * The sound of this PC's forwarded screen, as the friend is sent it, where its computer captures everything
 * that PC plays: the lobby's own playing of the friend, of the agents and of the friend's screen included. A
 * page cannot ask it to leave those out. So the sound is cut while the lobby plays somebody's words or the
 * friend's screen, and the friend does not get themselves back, nor does a loop build between the two PCs.
 * Where the lobby is kept out of the capture (lobbyOutput.ts) none of this is used.
 */

/**
 * How long the cut outlasts the last word heard here. The captured copy is behind the voice by this PC's audio
 * output, the capture, the stream to the page and its jitter buffer.
 */
export const HOLD_MS = 600;
/** How often it is asked whether somebody is heard. By a timer: a covered window draws no frames. */
export const LOOK_MS = 50;
/**
 * How long the friend's screen keeps the floor after it last sounded here. Longer than their sound needs to go
 * from their PC to here and ours back, so a pause in their music does not let an echo through.
 */
export const FRIEND_HOLD_MS = 1200;
/** A peak above this is sound: a PC that plays nothing is captured as silence. */
export const AUDIBLE = 0.003;
/** How long ago ours must have sounded for this side to have been first. */
const FIRST_MS = 500;

/**
 * Whose a forwarded screen's sound is: this PC's, which plays it itself; another computer's; or this PC's,
 * which is asked not to play it so that it is heard from the screen.
 */
export type SoundOf = 'pc' | 'here' | 'room';

/**
 * Forwarded screens' sounds, by screen. One played by nobody else is played here at its screen and sent as it
 * is. This PC's, where it plays it itself, is only sent: played again it would be heard twice, the friend with
 * it. One in the room is that until the lobby is seen to be out of its capture (`separated`).
 */
export function splitScreenSound(
  sounds: Iterable<readonly [string, MediaStreamTrack, SoundOf]>,
  separated: boolean,
): {
  elsewhere: Map<string, MediaStreamTrack>;
  ofThisPc: Map<string, MediaStreamTrack>;
} {
  const elsewhere = new Map<string, MediaStreamTrack>();
  const ofThisPc = new Map<string, MediaStreamTrack>();
  for (const [id, track, of] of sounds) (of === 'here' || (of === 'room' && separated) ? elsewhere : ofThisPc).set(id, track);
  return { elsewhere, ofThisPc };
}

/** What the gate is told, every time it is asked. */
export interface Hearing {
  /** The lobby is playing somebody's words on this PC. */
  talking: boolean;
  /** The loudest of what this PC's screens play, before the cut. */
  ownPeak: number;
  /** The loudest of the friend's screens' sounds, as they arrive. */
  friendPeak: number;
  /**
   * Whether the friend's screen sound is free of ours (`screens[].sound_clean`): false when their page gives
   * way as this one does, undefined from a page that does not say.
   */
  friendClean: boolean | undefined;
  /** This page is the lobby's host: what settles it when both sound at once. */
  host: boolean;
}

export interface SoundGate {
  /** Whether the sound is to be cut now. */
  cut(now: Hearing, nowMs: number): boolean;
}

/**
 * One rule keeps two sharing PCs from looping: while this one plays the friend's screen, it does not send its
 * own. Where the friend's page does the same, that would silence both when both sound, so the one that sounded
 * first is heard: the guest always gives way, and the host does unless its own was already sounding.
 */
export function soundGate(): SoundGate {
  let voiceUntil = -Infinity;
  let friendUntil = -Infinity;
  let ownAt = -Infinity;
  let first = false;
  return {
    cut({ talking, ownPeak, friendPeak, friendClean, host }, nowMs) {
      if (talking) voiceUntil = nowMs + HOLD_MS;
      const voice = nowMs < voiceUntil;
      if (friendPeak > AUDIBLE) {
        if (nowMs >= friendUntil) first = host && nowMs - ownAt < FIRST_MS;
        friendUntil = nowMs + FRIEND_HOLD_MS;
      }
      const friend = nowMs < friendUntil;
      // Not what the capture has of the voices or of the friend's screen: that is not this PC's own.
      if (ownPeak > AUDIBLE && !voice && !friend) ownAt = nowMs;
      // A friend whose page does not give way is never kept sending to: their PC would send it all back.
      return voice || (friend && !(first && friendClean === false));
    },
  };
}

/** The loudest sample an analyser has now. */
export function peakOf(meter: AnalyserNode, samples: Float32Array<ArrayBuffer>): number {
  meter.getFloatTimeDomainData(samples);
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  return peak;
}

interface Sent {
  from: MediaStreamTrack;
  out: MediaStreamTrack;
  gain: GainNode;
  meter: AnalyserNode;
  nodes: AudioNode[];
  sink: HTMLAudioElement;
}

export class ScreenSoundSend {
  private readonly sent = new Map<string, Sent>();
  /** The track last asked for, by id: one that waits for the context gives up when it changes. */
  private readonly wanted = new Map<string, MediaStreamTrack>();
  private readonly gate = soundGate();
  private readonly samples = new Float32Array(2048);
  private cut = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly context: () => Promise<AudioContext>,
    /** A track to send is there. */
    private readonly ready: () => void,
    /** What is heard here besides this PC's own. */
    private readonly hearing: () => Omit<Hearing, 'ownPeak'>,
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
    let ownPeak = 0;
    for (const { meter } of this.sent.values()) ownPeak = Math.max(ownPeak, peakOf(meter, this.samples));
    const cut = this.gate.cut({ ...this.hearing(), ownPeak }, performance.now());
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
    const meter = ctx.createAnalyser();
    meter.fftSize = this.samples.length;
    source.connect(meter);
    source.connect(gain);
    gain.connect(to);
    const out = to.stream.getAudioTracks()[0]!;
    this.sent.set(id, { from, out, gain, meter, nodes: [source, meter, gain, to], sink });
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
