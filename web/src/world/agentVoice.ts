/**
 * An agent's voice: the sound of what it just said, which the bridge made (`--tts-cmd`, `--tts-url`),
 * played from where its body has its head, or in no place if it has no body. The friend's puppets'
 * voices are played here too (voiceShare.ts, docs/EMBODIED-AGENTS.md §5).
 *
 * A voice from a body is heard in full while the player looks towards it, and quietly while they look
 * away (`gazeGain`). Each page works that out from its own head, so nothing of it is sent.
 *
 * One speaker says one thing at a time; what else it says waits, a few things at most.
 */
import { WorldError } from './types.ts';

/** As much sound as one thing said may be. The bridge sends no more. */
export const VOICE_MAX_BYTES = 4 * 1024 * 1024;
/** So many things one speaker has said may wait. One more, and the oldest that waits is dropped. */
export const VOICE_MAX_WAITING = 3;
/** A voice at arm's length is as loud as recorded; further off it falls away, as things in the room do. */
const REF_DISTANCE_M = 1.5;

/** A voice within this angle of where the head points is heard in full. */
export const GAZE_FULL_DEG = 40;
/** From this angle on it is at its quietest. */
export const GAZE_AWAY_DEG = 100;
/** How loud a voice is then: not silent, so that a player notices a puppet behind them and can turn to it. */
export const GAZE_AWAY_GAIN = 0.15;
/** Time constants of the easing: up in about 0.15 s, down in about 0.5 s, so that a glance does not pump the volume. */
export const GAZE_UP_S = 0.05;
export const GAZE_DOWN_S = 0.17;
/** A smaller change of loudness than this is not scheduled anew. */
const GAZE_STEP = 0.005;

type Point = { x: number; y: number; z: number };
/** The player's head: where it is in the room, and which way it points. */
export interface Gaze {
  pos: Point;
  forward: Point;
}

/** How loud a voice at `at` is for a head that looks so: 1 towards it, `GAZE_AWAY_GAIN` away, smooth between. */
export function gazeGain({ pos, forward }: Gaze, at: Point): number {
  const x = at.x - pos.x;
  const y = at.y - pos.y;
  const z = at.z - pos.z;
  const length = Math.hypot(x, y, z) * Math.hypot(forward.x, forward.y, forward.z);
  // A head inside the puppet's, or one that points nowhere: there is no looking away.
  if (length < 1e-6) return 1;
  const deg = (Math.acos(Math.max(-1, Math.min(1, (x * forward.x + y * forward.y + z * forward.z) / length))) * 180) / Math.PI;
  const t = Math.max(0, Math.min(1, (deg - GAZE_FULL_DEG) / (GAZE_AWAY_DEG - GAZE_FULL_DEG)));
  return GAZE_AWAY_GAIN + (1 - GAZE_AWAY_GAIN) * (1 - t * t * (3 - 2 * t));
}

export interface AgentVoiceOptions {
  /** The page's audio, whose listener is where the player's ears are. Null: none yet. */
  context: () => AudioContext | null;
  /** Where the speaker's head is, in the room. Null: it has no body. */
  headOf: (speaker: string) => Point | null;
  /** The player's head. */
  gaze: () => Gaze;
  hrtf: boolean;
  /** Somebody began or stopped speaking. */
  onChange?: () => void;
}

interface Speaking {
  source: AudioBufferSourceNode;
  /** Null: it is heard in no place. */
  panner: PannerNode | null;
  /** How loud it is by where the player looks. Null as the panner is. */
  gain: GainNode | null;
  /** The loudness the gain was last sent towards. */
  level: number;
  x: number;
  y: number;
  z: number;
}

interface Speaker {
  now: Speaking | null;
  waiting: AudioBuffer[];
}

export class AgentVoice {
  private readonly speakers = new Map<string, Speaker>();
  /** What is being understood now, to be said or queued once it is. A silence drops these too. */
  private readonly coming = new Set<{ speaker: string; dropped: boolean }>();

  constructor(private readonly opts: AgentVoiceOptions) {}

  /**
   * Says it: now, or after what that speaker is still saying. Resolves once the sound is understood,
   * with how long it is and whether it comes from a body. Rejects when it is no sound.
   */
  async speak(speaker: string, bytes: Uint8Array): Promise<{ seconds: number; from: 'body' | 'nowhere'; waiting: number }> {
    if (bytes.length === 0 || bytes.length > VOICE_MAX_BYTES) throw new WorldError('invalid', `a voice is 1 to ${VOICE_MAX_BYTES} bytes of sound`);
    const ctx = this.opts.context();
    if (!ctx) throw new WorldError('unavailable', 'this page has no sound yet: the player has not started it');
    let buffer: AudioBuffer;
    const coming = { speaker, dropped: false };
    this.coming.add(coming);
    try {
      buffer = await ctx.decodeAudioData(bytes.slice().buffer);
    } catch {
      throw new WorldError('invalid', 'the browser cannot play this sound');
    } finally {
      this.coming.delete(coming);
    }
    const seconds = Math.round(buffer.duration * 100) / 100;
    const from = this.opts.headOf(speaker) ? 'body' : 'nowhere';
    if (coming.dropped) return { seconds, from, waiting: 0 };
    let entry = this.speakers.get(speaker);
    if (!entry) this.speakers.set(speaker, (entry = { now: null, waiting: [] }));
    if (entry.now) {
      entry.waiting.push(buffer);
      if (entry.waiting.length > VOICE_MAX_WAITING) entry.waiting.shift();
    } else {
      this.begin(speaker, entry, ctx, buffer);
    }
    return { seconds, from, waiting: entry.waiting.length };
  }

  private begin(speaker: string, entry: Speaker, ctx: AudioContext, buffer: AudioBuffer): void {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const head = this.opts.headOf(speaker);
    const said: Speaking = { source, panner: null, gain: null, level: 1, x: head?.x ?? 0, y: head?.y ?? 0, z: head?.z ?? 0 };
    if (head) {
      const panner = ctx.createPanner();
      panner.panningModel = this.opts.hrtf ? 'HRTF' : 'equalpower';
      panner.distanceModel = 'inverse';
      panner.refDistance = REF_DISTANCE_M;
      panner.rolloffFactor = 1;
      panner.positionX.value = head.x;
      panner.positionY.value = head.y;
      panner.positionZ.value = head.z;
      // What begins while the player looks elsewhere begins quietly.
      const gain = ctx.createGain();
      said.level = gazeGain(this.opts.gaze(), head);
      gain.gain.value = said.level;
      source.connect(gain).connect(panner).connect(ctx.destination);
      said.panner = panner;
      said.gain = gain;
    } else {
      source.connect(ctx.destination);
    }
    source.onended = () => {
      this.unplug(said);
      if (entry.now !== said) return;
      entry.now = null;
      const next = entry.waiting.shift();
      if (next) this.begin(speaker, entry, ctx, next);
      else this.speakers.delete(speaker);
      this.opts.onChange?.();
    };
    entry.now = said;
    source.start();
    this.opts.onChange?.();
  }

  private unplug({ source, gain, panner }: Speaking): void {
    source.disconnect();
    gain?.disconnect();
    panner?.disconnect();
  }

  /** Once per frame, after the poses: a voice goes along with its body, and is as loud as the player's gaze makes it. */
  update(): void {
    for (const [speaker, { now }] of this.speakers) {
      if (!now?.panner || !now.gain) continue;
      const t = now.panner.context.currentTime;
      // A body that is gone leaves its voice where it last was.
      const head = this.opts.headOf(speaker);
      if (head && (head.x !== now.x || head.y !== now.y || head.z !== now.z)) {
        now.x = head.x;
        now.y = head.y;
        now.z = head.z;
        now.panner.positionX.setTargetAtTime(head.x, t, 0.015);
        now.panner.positionY.setTargetAtTime(head.y, t, 0.015);
        now.panner.positionZ.setTargetAtTime(head.z, t, 0.015);
      }
      const level = gazeGain(this.opts.gaze(), now);
      if (Math.abs(level - now.level) < GAZE_STEP) continue;
      // The gain eases from wherever it has got to: no step is heard.
      now.gain.gain.setTargetAtTime(level, t, level > now.level ? GAZE_UP_S : GAZE_DOWN_S);
      now.level = level;
    }
  }

  /** Who is speaking now. */
  get speaking(): string[] {
    return [...this.speakers].filter(([, s]) => s.now).map(([speaker]) => speaker);
  }

  /** Silence: of one speaker, of those that match, or of all. What waited is not said either, nor what is coming. */
  stop(speaker?: string | ((speaker: string) => boolean)): void {
    const matches = typeof speaker === 'function' ? speaker : (key: string): boolean => speaker === undefined || key === speaker;
    for (const coming of this.coming) if (matches(coming.speaker)) coming.dropped = true;
    for (const [key, entry] of [...this.speakers]) {
      if (!matches(key)) continue;
      entry.waiting = [];
      const { now } = entry;
      entry.now = null;
      this.speakers.delete(key);
      if (!now) continue;
      now.source.onended = null;
      try {
        now.source.stop();
      } catch {
        // It had ended already.
      }
      this.unplug(now);
    }
    this.opts.onChange?.();
  }
}
