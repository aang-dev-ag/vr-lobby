/**
 * An agent's voice: the sound of what it just said, which the bridge made (`--tts-cmd`, `--tts-url`),
 * played from where its body has its head, or in no place if it has no body. Only on this player's
 * page: the friend does not hear it (docs/EMBODIED-AGENTS.md §5, §7).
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

export interface AgentVoiceOptions {
  /** The page's audio, whose listener is where the player's ears are. Null: none yet. */
  context: () => AudioContext | null;
  /** Where the speaker's head is, in the room. Null: it has no body. */
  headOf: (speaker: string) => { x: number; y: number; z: number } | null;
  hrtf: boolean;
  /** Somebody began or stopped speaking. */
  onChange?: () => void;
}

interface Speaking {
  source: AudioBufferSourceNode;
  /** Null: it is heard in no place. */
  panner: PannerNode | null;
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
    try {
      buffer = await ctx.decodeAudioData(bytes.slice().buffer);
    } catch {
      throw new WorldError('invalid', 'the browser cannot play this sound');
    }
    let entry = this.speakers.get(speaker);
    if (!entry) this.speakers.set(speaker, (entry = { now: null, waiting: [] }));
    if (entry.now) {
      entry.waiting.push(buffer);
      if (entry.waiting.length > VOICE_MAX_WAITING) entry.waiting.shift();
    } else {
      this.begin(speaker, entry, ctx, buffer);
    }
    return { seconds: Math.round(buffer.duration * 100) / 100, from: this.opts.headOf(speaker) ? 'body' : 'nowhere', waiting: entry.waiting.length };
  }

  private begin(speaker: string, entry: Speaker, ctx: AudioContext, buffer: AudioBuffer): void {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const head = this.opts.headOf(speaker);
    const said: Speaking = { source, panner: null, x: head?.x ?? 0, y: head?.y ?? 0, z: head?.z ?? 0 };
    if (head) {
      const panner = ctx.createPanner();
      panner.panningModel = this.opts.hrtf ? 'HRTF' : 'equalpower';
      panner.distanceModel = 'inverse';
      panner.refDistance = REF_DISTANCE_M;
      panner.rolloffFactor = 1;
      panner.positionX.value = head.x;
      panner.positionY.value = head.y;
      panner.positionZ.value = head.z;
      source.connect(panner).connect(ctx.destination);
      said.panner = panner;
    } else {
      source.connect(ctx.destination);
    }
    source.onended = () => {
      source.disconnect();
      said.panner?.disconnect();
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

  /** Once per frame, after the poses: a voice goes along with its body. */
  update(): void {
    for (const [speaker, { now }] of this.speakers) {
      if (!now?.panner) continue;
      const head = this.opts.headOf(speaker);
      if (!head || (head.x === now.x && head.y === now.y && head.z === now.z)) continue;
      now.x = head.x;
      now.y = head.y;
      now.z = head.z;
      const t = now.panner.context.currentTime;
      now.panner.positionX.setTargetAtTime(head.x, t, 0.015);
      now.panner.positionY.setTargetAtTime(head.y, t, 0.015);
      now.panner.positionZ.setTargetAtTime(head.z, t, 0.015);
    }
  }

  /** Who is speaking now. */
  get speaking(): string[] {
    return [...this.speakers].filter(([, s]) => s.now).map(([speaker]) => speaker);
  }

  /** Silence: of one speaker, or of all. What waited is not said either. */
  stop(speaker?: string): void {
    for (const [key, entry] of [...this.speakers]) {
      if (speaker !== undefined && key !== speaker) continue;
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
      now.source.disconnect();
      now.panner?.disconnect();
    }
    this.opts.onChange?.();
  }
}
