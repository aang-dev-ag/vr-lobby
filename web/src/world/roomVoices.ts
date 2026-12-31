/**
 * The voices of puppets in the room, for this player: what their own agents say (the bridge makes the
 * sound, world/agentVoice.ts), what the friend's puppets say (world/voiceShare.ts), the one switch that
 * mutes them all, and the samples of the Voices window (world/voices/voicePicker.ts).
 *
 * Voices are muted until the player turns them on, and nothing here turns them on for them.
 */
import type { Vec3Tuple } from '../protocol/packets.ts';
import { soundLevels } from '../audio/soundLevels.ts';
import { MAX_VOLUME } from '../ui/soundOptions.ts';
import { agentGizmoKey } from './agentGizmo.ts';
import { AgentVoice, VOICE_MAX_BYTES, type Gaze } from './agentVoice.ts';
import { theirPuppetGizmos, theirPuppetKey, type TheirPuppet } from './theirPuppetGizmos.ts';
import { WorldError, type WorldVoiceMessage } from './types.ts';
import { PlayerTalking, TalkHold, type TalkSigns } from './voiceFloor.ts';
import { VoiceShare } from './voiceShare.ts';

/** Who speaks: one of this side's agents (its conversation's key or its id), a puppet of this side by its id, or a puppet of the friend's. */
export type VoiceOf = { kind: 'agent' | 'puppet' | 'their'; id: string };

const THEIR_VOICE = 'their:';
const PUPPET_VOICE = 'puppet:';
/** Where the loudness an agent chose for its own voice is kept (audio/soundLevels.ts). */
const ownVoiceKey = (agent: string): string => `own-voice:${agent}`;
/** How long a sample is taken to be where its length is not known: the player is muted, and only the friend hears it. */
const SAMPLE_SECONDS = 4;

export interface RoomVoicesOptions {
  audio: { readonly audioContext: AudioContext | null; ensureContext(): Promise<unknown> };
  /** Where that speaker's head is. Never nowhere: a voice without a place is heard inside the listener's head. */
  headOf: (who: VoiceOf) => Vec3Tuple;
  gaze: () => Gaze;
  hrtf: boolean;
  /** To the friend, if they are there. */
  send: (message: WorldVoiceMessage) => void;
  /** Who an op comes from, and the puppet that is its body, if it stands in the room. */
  callerOf: (args: Record<string, unknown>) => { convo?: string; by?: string };
  bodyOf: (args: Record<string, unknown>) => string | undefined;
  /** Whether that puppet of this side's is in the room. */
  hasPuppet: (puppet: string) => boolean;
  /** The agent whose body that puppet of this side's is. */
  keyOf?: (puppet: string) => string | undefined;
  /** The friend's puppets that are in the room. */
  theirPuppets?: () => readonly TheirPuppet[];
  /** '1': the player hears puppets' voices. Anything else, and at first: muted. */
  stored: { read: () => string | null; write: (value: string) => void };
  /** A puppet was slapped, this side's (`own`) or the friend's: take its words away, and quiet its agent where it is this side's. */
  slapped: (puppet: string, own: boolean) => void;
  /** The page's button for the switch. */
  button: HTMLButtonElement;
  now?: () => number;
}

export function createRoomVoices(opts: RoomVoicesOptions) {
  const now = opts.now ?? (() => performance.now());
  const whoOf = (speaker: string): VoiceOf =>
    speaker.startsWith(THEIR_VOICE)
      ? { kind: 'their', id: speaker.slice(THEIR_VOICE.length) }
      : speaker.startsWith(PUPPET_VOICE)
        ? { kind: 'puppet', id: speaker.slice(PUPPET_VOICE.length) }
        : { kind: 'agent', id: speaker };

  /** How loud this player has a voice: that of its agent's gizmo, or of the friend's puppet's. */
  const levelOf = (speaker: string): number => {
    const { kind, id } = whoOf(speaker);
    if (kind === 'their') return soundLevels.gain(theirPuppetKey(id)) * (theirVolumes.get(id) ?? 1);
    const key = agentOf(kind === 'puppet' ? id : opts.bodyOf({ convo: id, by: id }), id);
    return soundLevels.gain(agentGizmoKey(key)) * soundLevels.gain(ownVoiceKey(key));
  };
  /** The agent whose body that puppet is; without one, `otherwise`. */
  const agentOf = (puppet: string | undefined, otherwise: string): string => (puppet !== undefined ? opts.keyOf?.(puppet) : undefined) ?? otherwise;
  /** How loud the agent of that puppet set its own voice. */
  const ownVolume = (puppet: string): number => soundLevels.gain(ownVoiceKey(agentOf(puppet, puppet)));
  /** The same of the friend's agents, as their page last said. */
  const theirVolumes = new Map<string, number>();
  const theirGizmos = theirPuppetGizmos(() => opts.theirPuppets?.() ?? []);

  /** Whether this player talks: agents wait for them, here and on the friend's page. */
  const talking = new PlayerTalking();
  /** The friend's page may be an older one, which says that its player talks for as long as its microphone hears anything. */
  const friendHold = new TalkHold();
  /** What agents say, aloud: the bridge makes the sound, and it comes from the agent's body. */
  const agentVoice = new AgentVoice({
    context: () => opts.audio.audioContext,
    headOf: (speaker) => {
      const [x, y, z] = opts.headOf(whoOf(speaker));
      return { x, y, z };
    },
    gaze: opts.gaze,
    levelOf,
    hrtf: opts.hrtf,
    talking: () => {
      const at = now();
      const friend = friendHold.holds(share.friendSpeaks, at);
      return talking.holds(at) || friend;
    },
    isSample: (speaker) => speaker.startsWith(PUPPET_VOICE),
    now,
  });

  /** Whether this player hears puppets' voices: their own agents' and the friend's. Muted until they turn it on. */
  let on = opts.stored.read() === '1';
  /** What a puppet of one player says, for the other to hear. */
  const share: VoiceShare = new VoiceShare({
    send: opts.send,
    now,
    // At once, also where no frames are drawn.
    friendSpoke: () => agentVoice.update(),
    hears: () => on,
    play: (actor, bytes, volume) => {
      theirVolumes.set(actor, volume);
      void opts.audio.ensureContext().catch(() => undefined);
      // A sound the browser cannot play is the friend's bridge's to put right.
      void agentVoice.speak(`${THEIR_VOICE}${actor}`, bytes).catch(() => undefined);
    },
    hushed: (actor, own) => {
      hush(actor, own);
      // The friend slapped one of this side's: they are told it is silent, and what was still on its way stops.
      if (own) share.hush(actor, true);
    },
  });

  /** Cuts off what comes from that puppet, and what waits or is coming. */
  const silence = (puppet: string, own: boolean): void => {
    if (!own) return agentVoice.stop(`${THEIR_VOICE}${puppet}`);
    if (friendNext?.puppet === puppet) friendNext = null;
    agentVoice.stop((speaker) => {
      const { kind, id } = whoOf(speaker);
      return kind !== 'their' && (kind === 'puppet' ? id : opts.bodyOf({ convo: id, by: id })) === puppet;
    });
  };

  /** A slap on a puppet: silent for both, and the side it belongs to tells its agent's link. */
  function hush(puppet: string, own: boolean): void {
    silence(puppet, own);
    opts.slapped(puppet, own);
  }

  function set(next: boolean): void {
    on = next;
    opts.stored.write(on ? '1' : '0');
    opts.button.textContent = on ? 'Agent Voices: On' : 'Agent Voices: Muted';
    opts.button.classList.toggle('active', on);
    if (!on) agentVoice.stop();
    share.hearsChanged();
  }
  opts.button.onclick = () => set(!on);
  set(on);

  /** Until when the friend is taken to be hearing a sample, and the one that waits behind it. */
  let friendBusyUntil = -Infinity;
  let friendNext: { puppet: string; sound: Uint8Array } | null = null;
  let friendTimer: ReturnType<typeof setTimeout> | undefined;

  /** The friend's page plays what it is sent one after another, so a sample is sent only once the one before is over; of those that wait, the newest. */
  const shareSample = (puppet: string, sound: Uint8Array, seconds: number): void => {
    const wait = friendBusyUntil - now();
    if (wait > 0) {
      friendNext = { puppet, sound };
      friendTimer ??= setTimeout(() => {
        friendTimer = undefined;
        const next = friendNext;
        friendNext = null;
        if (next) shareSample(next.puppet, next.sound, seconds);
      }, wait);
      return;
    }
    if (opts.hasPuppet(puppet) && share.share(puppet, sound, ownVolume(puppet))) friendBusyUntil = now() + seconds * 1000;
  };

  /** The bridge sends the sound of what an agent just said. */
  const speakOp = async (args: Record<string, unknown>): Promise<unknown> => {
    const b64 = typeof args.audio_b64 === 'string' ? args.audio_b64 : '';
    // Four characters hold three bytes.
    if (!b64 || b64.length > Math.ceil(VOICE_MAX_BYTES / 3) * 4 + 4) throw new WorldError('invalid', `audio_b64 has to be 1 to ${VOICE_MAX_BYTES} bytes of sound`);
    let bytes: Uint8Array;
    try {
      bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    } catch {
      throw new WorldError('invalid', 'audio_b64 is not base64');
    }
    const caller = opts.callerOf(args);
    // Whose voice it is: the conversation of the hosted agent, or else the agent, whose body it comes from.
    const convo = caller.convo ?? caller.by ?? '';
    // What a body says, the friend may hear too, from that body: only if they listen, and only a body.
    const body = opts.bodyOf(args);
    const shared = body !== undefined && opts.hasPuppet(body) && share.share(body, bytes, ownVolume(body));
    if (!on) return { muted: true, shared };
    // The player may not have touched the page yet: the sound waits in a context that is not running.
    void opts.audio.ensureContext().catch(() => undefined);
    return { ...(await agentVoice.speak(convo, bytes)), shared };
  };

  /** The `puppet_volume` tool: the caller's own voice, on top of what each player has it at. */
  const volumeOp = async (args: Record<string, unknown>): Promise<unknown> => {
    const caller = opts.callerOf(args);
    const key = ownVoiceKey(agentOf(opts.bodyOf(args), caller.convo ?? caller.by ?? ''));
    const { volume } = args;
    if (volume !== undefined && volume !== null) {
      if (typeof volume !== 'number' || !(volume >= 0 && volume <= MAX_VOLUME)) throw new WorldError('invalid', `volume has to be a number from 0 to ${MAX_VOLUME}`);
      soundLevels.set(key, { volume });
      agentVoice.update();
    }
    return { volume: soundLevels.get(key).volume };
  };

  return {
    agentVoice,
    share,
    /** What an agent's link asks of the voices. */
    /** The bridge sends the sound of what an agent just said. */
    speakOp,
    ops: { speak: speakOp, puppet_volume: volumeOp },
    /** The gizmos of the friend's puppets, for how loud they are here. */
    movables: theirGizmos,
    get on(): boolean {
      return on;
    },
    set,

    /**
     * A sample of a voice, from the head of this side's puppet, for the friend too if they listen. It cuts off
     * the sample before it instead of following it. Resolves with its seconds; null, and nothing is played or
     * sent, where this player has voices muted: a friend is not sent what the player cannot hear.
     */
    async sample(puppet: string, sound: Uint8Array): Promise<number | null> {
      if (!on) return null;
      const speaker = `${PUPPET_VOICE}${puppet}`;
      agentVoice.stop(speaker);
      void opts.audio.ensureContext().catch(() => undefined);
      const { seconds } = await agentVoice.speak(speaker, sound);
      shareSample(puppet, sound, seconds || SAMPLE_SECONDS);
      return seconds;
    },

    /** This player slapped that puppet. */
    slap(puppet: string, own: boolean): void {
      hush(puppet, own);
      share.hush(puppet, own);
    },

    /** Once a frame, after the poses, with what shows of this player talking. */
    update(signs?: TalkSigns): void {
      if (signs) talking.hear(signs, now());
      share.speaking(talking.holds(now()));
      agentVoice.update();
      share.update();
    },

    dispose(): void {
      clearTimeout(friendTimer);
      agentVoice.stop();
    },
  };
}

export type RoomVoices = ReturnType<typeof createRoomVoices>;
