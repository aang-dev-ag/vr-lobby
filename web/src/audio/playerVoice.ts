/**
 * Talking to each other: the player's microphone and its button, the friend's voice from where their mouth is, and
 * stepping aside while a game on this PC has a voice chat of its own.
 */
import type { Vector3 } from 'three';
import type { Feature, Session } from '../app/feature.ts';
import type { ControlMessage, ControlOf } from '../protocol/controlMessages.ts';
import { element } from '../ui/dom.ts';
import { GAME_VOICE_GRACE_MS, GAME_VOICE_REASON, GameVoice } from './gameVoice.ts';
import { SpatialVoiceEngine } from './spatialVoice.ts';

const MIC: MediaTrackConstraints = { sampleRate: 48000, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };

export interface VoiceHandoff {
  remoteMuted: boolean;
  micMuted: boolean;
  /** Games the lobby's voice chat steps aside for (absent from builds that predate it). */
  gameVoice?: GameVoice['state'];
}

export interface VoiceFrame {
  listener: { pos: Vector3; forward: Vector3; up: Vector3 };
  friendMouth: Vector3;
}

export interface PlayerVoiceDeps {
  session: Session;
  /** Whether the microphone was switched off, which a reload keeps. */
  kept: { micMuted(): boolean; setMicMuted(muted: boolean): void };
  /** Sends the microphone to the friend, if they are there. */
  attach: (track: MediaStreamTrack) => void;
  /** The player's face moves with what is heard here. */
  follow: (stream: MediaStream, context: AudioContext) => Promise<void>;
  /** A game's name, for the player and as the friend may hear it. */
  games: () => { nameHere(appId: number | null): string | undefined; nameForFriend(appId: number | null): string | undefined };
  /** Games with voice chat were started or closed: the helper may be needed only for that. */
  gamesChanged: () => void;
  /** Called once when the room's AudioContext is created. */
  onContext?: (ctx: AudioContext) => void;
}

export type PlayerVoice = ReturnType<typeof createPlayerVoice>;

export function createPlayerVoice({ session, kept, attach, follow, games, gamesChanged, onContext }: PlayerVoiceDeps, handed?: VoiceHandoff & { stream: MediaStream | null }) {
  const button = element<HTMLButtonElement>('btn-mute');
  const engine = new SpatialVoiceEngine(onContext);
  /** Whether a game on this PC has taken over from the lobby's voice chat. */
  const gameVoice = new GameVoice();
  gameVoice.restore(handed?.gameVoice);
  engine.setSilenced(gameVoice.paused);
  let graceTimer = 0;
  let muted = handed ? handed.micMuted : kept.micMuted();
  let zoneMuted = false;
  let friendMuted = handed?.remoteMuted ?? false;
  /** The friend's voice is paused for a game of theirs, as last reported. */
  let friendPaused = false;
  let stream = handed?.stream ?? null;
  let track = stream?.getAudioTracks()[0] ?? null;
  let request: Promise<void> | null = null;

  const friendId = (): string => `peer-${session.remotePeerId}`;
  /** The player's voice is being sent: not muted by them, muted by a zone, nor paused for a game. Talking to an agent leaves it on. */
  const isOn = (): boolean => !muted && !gameVoice.paused && !zoneMuted;

  function render(): void {
    if (gameVoice.paused) {
      button.textContent = 'Resume Voice';
      button.title = 'Lobby voice is paused because a game is using your microphone. It comes back when you close the game; press to bring it back now.';
    } else if (muted) {
      button.textContent = 'Unmute Mic';
      button.title = '';
    } else if (zoneMuted) {
      button.textContent = 'Mic Muted (Zone)';
      button.title = 'Your microphone is muted for others because you are inside an audio zone. Step out or toggle Bypass zones (me) in the zone menu to speak again.';
    } else {
      button.textContent = 'Mute Mic';
      button.title = '';
    }
    button.classList.toggle('danger', muted || gameVoice.paused || zoneMuted);
  }

  function tellFriend(): void {
    // Only games the player has approved for the shelf are ever named to the friend.
    const gameName = games().nameForFriend(gameVoice.pausedFor);
    session.send({
      type: 'voice_state',
      peer_id: session.localPeerId,
      muted: !isOn(),
      ...(gameVoice.paused ? { handoff_reason: GAME_VOICE_REASON } : {}),
      ...(gameName ? { game_name: gameName } : {}),
    });
  }

  /** Brings the microphone, the friend's voice, the button and the friend's page up to date. */
  function apply(): void {
    if (track) track.enabled = isOn();
    engine.setSilenced(gameVoice.paused);
    render();
    tellFriend();
  }

  /** Gates outgoing voice when standing inside an audio zone with `mute_mic: true`. Does not persist or silence incoming audio. */
  function setZoneMuted(on: boolean): void {
    if (on === zoneMuted) return;
    const wasOn = isOn();
    zoneMuted = on;
    if (track) track.enabled = isOn();
    render();
    if (isOn() !== wasOn) tellFriend();
  }

  button.onclick = () => {
    if (gameVoice.paused) {
      gameVoice.keepLobbyVoice();
    } else {
      muted = !muted;
      kept.setMicMuted(muted);
    }
    apply();
  };

  /** The helper's list of running games with voice chat; the lobby's own pauses meanwhile. */
  function gamesTalk(running: unknown): void {
    window.clearTimeout(graceTimer);
    graceTimer = 0;
    const before = gameVoice.pausedFor;
    gameVoice.setRunning(running);
    const now = gameVoice.pausedFor;
    if (now !== before) {
      apply();
      session.say(
        now !== null
          ? `Lobby voice paused while you use the voice chat in ${games().nameHere(now) ?? 'your game'}`
          : `Lobby voice chat is back on${muted ? ' (your mic is muted)' : ''}`,
      );
    }
    gamesChanged();
  }

  async function requestMic(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      session.say(
        window.isSecureContext
          ? 'Mic API unavailable — continuing receive-only'
          : 'Mic requires HTTPS or http://localhost:5173 — continuing receive-only',
      );
      return;
    }
    const context = await engine.ensureContext();
    if (stream && track) return;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: MIC, video: false });
      track = stream.getAudioTracks()[0] ?? null;
      if (track) {
        track.enabled = isOn();
        attach(track);
        await follow(stream, context);
      }
    } catch (err) {
      console.warn('[vr-lobby] Mic unavailable; continuing receive-only:', err);
      session.say('Mic unavailable — running receive-only');
    }
  }

  function friendSays(msg: ControlOf<'voice_state'>): void {
    friendMuted = msg.muted;
    if (msg.handoff_reason) session.say(`Friend voice paused (${msg.handoff_reason}${msg.game_name ? `: ${msg.game_name}` : ''})`);
    else if (friendPaused) session.say(`${session.friendName} is back on lobby voice chat`);
    friendPaused = msg.handoff_reason !== undefined;
  }

  return {
    peerArrived: tellFriend,
    receive(msg: ControlMessage): boolean {
      if (msg.type !== 'voice_state') return false;
      friendSays(msg);
      return true;
    },
    peerLeft: (): void => engine.removePeer(friendId()),
    update({ listener, friendMouth }: VoiceFrame): void {
      engine.updateListener(listener.pos, listener.forward, listener.up);
      engine.setPeerPosition(friendId(), friendMouth);
    },
    handOver: (): VoiceHandoff => ({ remoteMuted: friendMuted, micMuted: muted, gameVoice: gameVoice.state }),
    dispose(): void {
      window.clearTimeout(graceTimer);
      engine.dispose();
    },

    engine,
    get friendId(): string {
      return friendId();
    },
    get on(): boolean {
      return isOn();
    },
    get muted(): boolean {
      return muted;
    },
    /** True while an audio zone with `mute_mic: true` mutes outgoing mic audio. */
    get zoneMuted(): boolean {
      return zoneMuted;
    },
    setZoneMuted,
    /** For a game with a voice chat of its own. */
    get paused(): boolean {
      return gameVoice.paused;
    },
    get friendMuted(): boolean {
      return friendMuted;
    },
    /** A game with voice chat is running, whether or not the lobby is paused for it. */
    get gameTalks(): boolean {
      return gameVoice.active;
    },
    get stream(): MediaStream | null {
      return stream;
    },
    get track(): MediaStreamTrack | null {
      return track;
    },
    get state(): 'paused' | 'muted' | 'sending' | 'none' {
      if (gameVoice.paused) return 'paused';
      if (muted || zoneMuted) return 'muted';
      return track ? 'sending' : 'none';
    },
    friendPeak: (): number => engine.getRemoteAudioPeak(friendId()),
    /** The friend's voice has come. */
    friendTrack: (remote: MediaStreamTrack): void => void engine.attachRemoteTrack(friendId(), remote),
    /** Asks for the microphone. Two at once (joining while the talk button asks for it) share one permission prompt. */
    ensureMic: (): Promise<void> => (request ??= requestMic().finally(() => (request = null))),
    press: (): void => button.click(),
    render,
    gamesTalk,
    /** Without the helper nobody would notice the game closing: do not stay silent for good. */
    helperGone(): void {
      if (gameVoice.active && graceTimer === 0) graceTimer = window.setTimeout(() => gamesTalk([]), GAME_VOICE_GRACE_MS);
    },
    /** After a live update: the page already has user activation from the build before, so audio can start freely. */
    async restart(): Promise<void> {
      const context = await engine.ensureContext();
      if (stream && track) await follow(stream, context);
    },
    /** For automated tests. */
    diagnostics: () => ({ ...gameVoice.state, paused: gameVoice.paused, zoneMuted, sending: track?.enabled ?? null, remoteMuted: friendMuted }),
  } satisfies Feature<VoiceFrame, VoiceHandoff> & Record<string, unknown>;
}
