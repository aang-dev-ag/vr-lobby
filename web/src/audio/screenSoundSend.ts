/**
 * The sound of this PC's forwarded screen on its way to the friend. Its computer captures everything that PC
 * plays, the lobby included, and a page cannot ask it to leave that out. It is sent only while this PC is the
 * one heard in the room (audio/pcSound.ts), and then as it is: the friend's page leaves out what it would hear
 * twice. Only for a friend whose page is older and does not, it is cut while the lobby plays somebody's words.
 */

/**
 * How long the cut for an older friend outlasts the last word heard here. The captured copy is behind the voice
 * by this PC's audio output, the capture, the stream to the page and its jitter buffer.
 */
export const HOLD_MS = 600;
/** How often it is asked whether somebody is heard. By a timer: a covered window draws no frames. */
export const LOOK_MS = 50;

/** Whose a forwarded screen's sound is: this PC's, which plays it itself, or another computer's. */
export type SoundOf = 'pc' | 'here';

/**
 * Forwarded screens' sounds, by screen. Another computer's is played here at its screen and sent as it is. This
 * PC's is never played again here, and one of them at most is sent: the PC has one sound, whatever the number of
 * its screens. It is the first of `shared`, the screens the friend sees, that has one.
 */
export function splitScreenSound(
  sounds: Iterable<readonly [string, MediaStreamTrack, SoundOf]>,
  shared: readonly string[],
): {
  elsewhere: Map<string, MediaStreamTrack>;
  ofThisPc: readonly [string, MediaStreamTrack] | null;
} {
  const elsewhere = new Map<string, MediaStreamTrack>();
  const pc = new Map<string, MediaStreamTrack>();
  for (const [id, track, of] of sounds) (of === 'here' ? elsewhere : pc).set(id, track);
  const first = shared.find((id) => pc.has(id));
  return { elsewhere, ofThisPc: first === undefined ? null : [first, pc.get(first)!] };
}

export interface SoundGate {
  /** Whether the sound is to be cut now. */
  cut(talking: boolean, nowMs: number): boolean;
}

/** For a friend whose page plays all it is sent: they are not sent their own words back. */
export function soundGate(): SoundGate {
  let until = -Infinity;
  return {
    cut(talking, nowMs) {
      if (talking) until = nowMs + HOLD_MS;
      return nowMs < until;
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
  /** On the capture as it comes, before the cut. */
  meter: AnalyserNode;
  nodes: AudioNode[];
  sink: HTMLAudioElement;
}

export class ScreenSoundSend {
  private readonly samples = new Float32Array(2048);
  private readonly sent = new Map<string, Sent>();
  /** The track last asked for, by id: one that waits for the context gives up when it changes. */
  private readonly wanted = new Map<string, MediaStreamTrack>();
  private readonly gate = soundGate();
  private cut = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly context: () => Promise<AudioContext>,
    /** A track to send is there. */
    private readonly ready: () => void,
    /** The lobby plays somebody's words on this PC, and the friend's page would play them again. */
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

  /** The loudest of what the capture that is sent carries now; 0 while nothing is sent. */
  peak(): number {
    let peak = 0;
    for (const { meter } of this.sent.values()) peak = Math.max(peak, peakOf(meter, this.samples));
    return peak;
  }

  /** For a friend whose page is older, what is sent is cut now. */
  get isCut(): boolean {
    return this.cut;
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
    const meter = ctx.createAnalyser();
    meter.fftSize = this.samples.length;
    source.connect(meter);
    source.connect(gain);
    gain.connect(to);
    const out = to.stream.getAudioTracks()[0]!;
    this.sent.set(id, { from, out, gain, meter, nodes: [source, gain, to, meter], sink });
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
