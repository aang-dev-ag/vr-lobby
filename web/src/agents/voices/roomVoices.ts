/**
 * The voices of puppets in the room, for this player: what their own agents say (the bridge makes the
 * sound, agents/voices/agentVoice.ts), what the friend's puppets say (agents/voices/voiceShare.ts), the one switch that
 * mutes them all, and the samples of the Voices window (agents/voices/voicePicker.ts). While a player talks the
 * voices are quieter (agents/voices/voiceFloor.ts), and a player can hold one with the button over its puppet
 * (agents/voices/voicePause.ts).
 *
 * Voices are muted until the player turns them on, and nothing here turns them on for them.
 */
import type { Vec3Tuple } from '../../protocol/packets.ts';
import { soundLevels } from '../../audio/soundLevels.ts';
import { MAX_VOLUME } from '../../ui/soundOptions.ts';
import { roomPlaysWhile } from '../../ui/roomPlaying.ts';
import { agentGizmoKey } from '../body/agentGizmo.ts';
import { AgentVoice, VOICE_MAX_BYTES, type Gaze, type HeldVoice } from './agentVoice.ts';
import { PuppetSpeech, wavSeconds } from '../../world/puppets/puppetSpeech.ts';
import { theirPuppetGizmos, theirPuppetKey, type TheirPuppet } from '../../world/theirPuppetGizmos.ts';
import { WORLD_VOICE_MAX_BYTES, WorldError, type PuppetVoice, type WorldVoiceMessage } from '../../world/types.ts';
import { LevelGate, PlayerTalking, TalkFade, TalkHold, type TalkSigns } from './voiceFloor.ts';
import { pauseButton, VoicePauses, type PauseButton } from './voicePause.ts';
import { VoiceShare } from './voiceShare.ts';
import { fromBase64 } from '../../shared/bytes.ts';

/** Who speaks: one of this side's agents (its conversation's key or its id), a puppet of this side by its id, or a puppet of the friend's. */
export type VoiceOf = { kind: 'agent' | 'puppet' | 'their'; id: string };

const THEIR_VOICE = 'their:';
const PUPPET_VOICE = 'puppet:';
/** Where the loudness an agent chose for its own voice is kept (audio/soundLevels.ts). */
const ownVoiceKey = (agent: string): string => `own-voice:${agent}`;
/** How long a sample is taken to be where its length is not known: the player is muted, and only the friend hears it. */
const SAMPLE_SECONDS = 4;

/** The puppets a player holds and what they have still to say, for the build that takes the page over (live/hotUpdate.ts). */
export interface VoicesHandoff {
  held: string[];
  voices: HeldVoice[];
}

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
  /** The agent is in another room than the players. */
  isElsewhere?: (args: Record<string, unknown>) => boolean;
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
  /** The voice of a puppet began, was held or ended: this side's (`own`) or the friend's (world/puppets/puppetSpeech.ts). */
  voiceChanged?: (puppet: string, own: boolean, voice: PuppetVoice) => void;
  /** What the build before this one held, after a live update. */
  handed?: VoicesHandoff | undefined;
  now?: () => number;
  /** How many bytes wait to leave for the friend, by the channel of `send`. */
  queued?: () => number;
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

  /** Whether this player talks: no agent begins an answer then, here or on the friend's page. */
  const talking = new PlayerTalking();
  /** The friend's page may be an older one, which says that its player talks for as long as its microphone hears anything. */
  const friendHold = new TalkHold();
  /** Whether somebody is heard talking at this moment, by this page itself: the voices are low then, and come back. */
  const fade = new TalkFade();
  const friendHeard = new LevelGate();
  let low = false;
  /** This side's puppet that a voice comes from; undefined for the friend's, a sample's, and one without a body. */
  const ownBody = (speaker: string): string | undefined => {
    const { kind, id } = whoOf(speaker);
    return kind === 'agent' ? opts.bodyOf({ convo: id, by: id }) : undefined;
  };
  /** The puppets a player holds (agents/voices/voicePause.ts), and the speakers that were found held, by their puppet. */
  const heldSpeakers = new Map<string, string>();
  const pauses: VoicePauses = new VoicePauses({
    send: opts.send,
    now,
    hasPuppet: (puppet, own) => (own ? opts.hasPuppet(puppet) : (opts.theirPuppets?.().some((actor) => actor.id === puppet) ?? true)),
    // It left while it was held: nothing of it is said from nowhere.
    gone: (puppet, own) => {
      if (!own) return agentVoice.stop(`${THEIR_VOICE}${puppet}`);
      agentVoice.stop((speaker) => heldSpeakers.get(speaker) === puppet);
      for (const [speaker, body] of heldSpeakers) if (body === puppet) heldSpeakers.delete(speaker);
    },
  });
  const isHeld = (speaker: string): boolean => {
    const { kind, id } = whoOf(speaker);
    if (kind === 'their') return pauses.isHeld(id, false);
    const body = ownBody(speaker) ?? heldSpeakers.get(speaker);
    if (body === undefined || !pauses.isHeld(body, true)) return heldSpeakers.delete(speaker) && false;
    heldSpeakers.set(speaker, body);
    return true;
  };
  /** What stands over each puppet now, by `own:<id>` and `their:<id>`. */
  const buttons = new Map<string, PauseButton>();
  const buttonKey = (puppet: string, own: boolean): string => `${own ? 'own' : 'their'}:${puppet}`;
  const lookAtButtons = (): void => {
    if (buttons.size > 0) buttons.clear();
    for (const speaker of agentVoice.answering) {
      const { kind, id } = whoOf(speaker);
      const own = kind !== 'their';
      const puppet = own ? ownBody(speaker) : id;
      if (puppet !== undefined) buttons.set(buttonKey(puppet, own), pauseButton({ answering: true, held: pauses.isHeld(puppet, own) }));
    }
    // One that is held has its button also while it has nothing more to say, or is not heard on this page at all.
    for (const { puppet, own } of pauses.held()) buttons.set(buttonKey(puppet, own), pauseButton({ answering: false, held: true }));
  };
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
    low: () => low,
    held: isHeld,
    isSample: (speaker) => speaker.startsWith(PUPPET_VOICE),
    now,
    cueOf: (speaker, say) => {
      const body = ownBody(speaker);
      return body === undefined ? undefined : share.cueOf(body, say);
    },
  });
  // Both lobbies play an agent's voice and this player's: they are turned down in the friend's PC sound
  // (audio/pcSound.ts). Only one that sounds now, not one held or waiting; and of the microphone only talk, as
  // `TalkFade` tells it from a breath and from noise that never ends.
  const ownTalk = new TalkFade();
  let ownTalks = false;
  const notHeardTwice = [roomPlaysWhile('an agent’s voice', () => agentVoice.speaking.length > 0), roomPlaysWhile('your voice', () => ownTalks)];

  const NOBODY = { agents: [] as string[], theirs: [] as string[] };
  /** Whether each puppet is speaking, for scripts and agents. */
  const speech = new PuppetSpeech({
    now,
    soundOf: (who) => agentVoice.soundOf('agent' in who ? who.agent : `${THEIR_VOICE}${who.their}`),
    sounding: () => {
      const all = agentVoice.answering;
      if (all.length === 0) return NOBODY;
      const found = { agents: [] as string[], theirs: [] as string[] };
      for (const speaker of all) {
        if (speaker.startsWith(THEIR_VOICE)) found.theirs.push(speaker.slice(THEIR_VOICE.length));
        else found.agents.push(speaker);
      }
      return found;
    },
    bodyOf: (key) => ownBody(key),
    isHeld: (puppet, own) => pauses.isHeld(puppet, own),
    send: opts.send,
    ...(opts.voiceChanged ? { changed: opts.voiceChanged } : {}),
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
    play: (actor, bytes, volume, cued) => {
      theirVolumes.set(actor, volume);
      void opts.audio.ensureContext().catch(() => undefined);
      // A sound the browser cannot play is the friend's bridge's to put right.
      void agentVoice
        .speak(`${THEIR_VOICE}${actor}`, bytes, cued)
        .catch(() => undefined)
        // Also when it cannot be played here: its own player need not wait for that.
        .finally(() => cued !== undefined && share.isReady(actor, cued));
    },
    start: (actor, say, from, atMs) => agentVoice.cued(`${THEIR_VOICE}${actor}`, say, from, atMs),
    // At once, also where no frames are drawn.
    ready: () => agentVoice.update(),
    ...(opts.queued ? { queued: opts.queued } : {}),
    hushed: (actor, own) => {
      hush(actor, own);
      // The friend slapped one of this side's: they are told it is silent, and what was still on its way stops.
      if (own) share.hush(actor, true);
    },
    paused: (message) => {
      pauses.handle(message);
      // At once, also where no frames are drawn.
      agentVoice.update();
      speech.update();
      lookAtButtons();
    },
    voiceState: (message) => {
      speech.handle(message);
      speech.update();
    },
    joined: () => speech.peerJoined(),
    closed: () => {
      pauses.peerClosed();
      speech.peerClosed();
    },
  });
  if (opts.handed) {
    pauses.restore(opts.handed.held);
    agentVoice.adopt(opts.handed.voices);
  }

  /** Cuts off what comes from that puppet, and what waits or is coming. It is held no longer. */
  const silence = (puppet: string, own: boolean): void => {
    pauses.set(puppet, own, false);
    if (!own) return agentVoice.stop(`${THEIR_VOICE}${puppet}`);
    if (friendNext?.puppet === puppet) friendNext = null;
    speech.cut((key) => ownBody(key) === puppet);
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
    if (!on) {
      agentVoice.leaveToFriend();
      agentVoice.stop();
    }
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
      bytes = fromBase64(b64);
    } catch {
      throw new WorldError('invalid', 'audio_b64 is not base64');
    }
    const caller = opts.callerOf(args);
    // Whose voice it is: the conversation of the hosted agent, or else the agent, whose body it comes from.
    const convo = caller.convo ?? caller.by ?? '';
    // What a body says, the friend may hear too, from that body: only if they listen, and only a body.
    const body = opts.bodyOf(args);
    const sharedFrom = body !== undefined && opts.hasPuppet(body) ? body : null;
    // More than one voice may be is said in two: the friend would hear nothing of it else.
    const pieces = bytes.length > WORLD_VOICE_MAX_BYTES ? (await import('../../speech/cutWav.ts')).cutWav(bytes, WORLD_VOICE_MAX_BYTES) : [bytes];
    // One that stayed in another room is not heard in this one.
    if (!on || opts.isElsewhere?.(args)) {
      const shared = sharedFrom !== null && pieces.map((piece) => share.share(sharedFrom, piece, ownVolume(sharedFrom))).every(Boolean);
      // It is not heard here, and lasts as long all the same: the friend may hear it, and a script waits for it.
      const seconds = wavSeconds(bytes);
      speech.unheard(convo, seconds);
      return { muted: true, shared, ...(seconds !== null ? { seconds: Math.round(seconds * 100) / 100 } : {}) };
    }
    // The player may not have touched the page yet: the sound waits in a context that is not running.
    void opts.audio.ensureContext().catch(() => undefined);
    let all = { seconds: 0, from: 'nowhere' as 'body' | 'nowhere', waiting: 0, shared: sharedFrom !== null };
    for (const piece of pieces) {
      const { shared, cue } = sharedFrom === null ? { shared: false } : share.shareTogether(sharedFrom, piece, ownVolume(sharedFrom));
      try {
        const said = await agentVoice.speak(convo, piece, cue);
        all = { ...said, seconds: Math.round((all.seconds + said.seconds) * 100) / 100, shared: all.shared && shared };
      } catch (error) {
        // It cannot be heard here. The friend, who may hear it, does not wait for this page.
        cue?.started(0);
        throw error;
      }
    }
    return all;
  };

  /** The volume of the tool `voice_set`: the caller's own voice, on top of what each player has it at. */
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

    /** Once a frame, after the poses, with what shows of this player talking and how loud the friend arrives. */
    update(signs?: TalkSigns): void {
      const at = now();
      if (signs) talking.hear(signs, at);
      share.speaking(talking.holds(at));
      // Exactly what is heard here now: this player's own microphone or talk control, and the friend's voice as it arrives.
      ownTalks = ownTalk.update(signs?.heard ?? false, at);
      low = fade.update((signs?.held ?? false) || (signs?.heard ?? false) || friendHeard.hear(signs?.friend ?? 0), at);
      pauses.update();
      agentVoice.update();
      share.update();
      speech.update();
      lookAtButtons();
    },

    /** The players are in another room: what the agents of the one they left were saying is heard no longer. */
    roomChanged(): void {
      agentVoice.stop((speaker) => {
        const { kind, id } = whoOf(speaker);
        return kind === 'agent' && opts.isElsewhere?.({ convo: id, by: id }) === true;
      });
    },

    /** This puppet of the friend's has left: nothing of it is said from nowhere. */
    theirGone: (puppet: string): void => agentVoice.stop(`${THEIR_VOICE}${puppet}`),

    /** What stands over that puppet's head: a button to hold what it says, one to let it go on, or none. */
    pauseButton: (puppet: string, own: boolean): PauseButton => buttons.get(buttonKey(puppet, own)) ?? null,

    /** This player pressed it. */
    pressPause(puppet: string, own: boolean): void {
      pauses.press(puppet, own);
      agentVoice.update();
      speech.update();
      lookAtButtons();
    },

    /**
     * What an agent said is taken to be spoken: its puppet is speaking from now on. The function it gives back is
     * called once all of it was given to the page as sound, was dropped or failed (`voiced` false: nothing speaks here).
     */
    saying(text: string, about: { agent?: { id: string }; convo?: string }): (voiced: boolean) => void {
      const done = speech.accept(about.convo ?? about.agent?.id ?? '', text);
      speech.update();
      return (voiced) => {
        done(voiced);
        speech.update();
      };
    },

    /** What that puppet's voice is doing: 'silent', 'queued', 'speaking' or 'paused' (world/puppets/puppetSpeech.ts). */
    voiceOf: (puppet: string, own: boolean): PuppetVoice => speech.voiceOf(puppet, own),

    /** What is held, for the build that takes the page over. */
    handOver: (): VoicesHandoff => ({ held: pauses.snapshot(), voices: agentVoice.handOver() }),

    dispose(): void {
      clearTimeout(friendTimer);
      for (const remove of notHeardTwice) remove();
      agentVoice.stop();
    },
  };
}

export type RoomVoices = ReturnType<typeof createRoomVoices>;
