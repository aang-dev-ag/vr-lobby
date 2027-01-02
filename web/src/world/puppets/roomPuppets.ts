import type { Vector3 } from 'three';
/**
 * The puppets in the room (docs/EMBODIED-AGENTS.md): heads with hands that agents and scripts move and see from.
 * Every agent the player can talk to has one that is its body, with a voice that comes from there. A puppet knows
 * nothing of that; here is where the two are brought together.
 */
import { playEarcon } from '../../audio/earcon.ts';
import type { SpatialVoiceEngine } from '../../audio/spatialVoice.ts';
import type { Session } from '../../app/feature.ts';
import type { WebRTCPeer } from '../../net/webrtcPeer.ts';
import type { LobbyScene } from '../../scene/lobbyScene.ts';
import type { SpatialTemplate } from '../../avatar/spatialTemplate.ts';
import { readStored, writeStored } from '../../storedSettings.ts';
import { element } from '../../ui/dom.ts';
import type { createOwnerQuestions } from '../../approval/ownerQuestions.ts';
import { Puppets } from './puppets.ts';
import { PuppetView } from './puppetView.ts';
import { puppetOfWho, type Who } from './who.ts';
import {
  AgentBodies,
  bodyOfCaller,
  callerOf,
  freeSpot,
  gatedPuppets,
  surroundingsOf,
  targetOp,
  bodyOp,
  type BodyRecord,
  type Surroundings,
} from '../../agents/body/agentBodies.ts';
import type { BuiltWorld } from '../builtWorld.ts';
import { EyeContact } from '../../agents/body/eyeContact.ts';
import type { OwnAgents } from '../../agents/ownAgents.ts';
import type { PlayersInRoom } from '../playersInRoom.ts';
import { createPuppetActions } from './puppetOps.ts';
import { puppetVoiceEvent } from './puppetSpeech.ts';
import { createRoomVoices, type VoicesHandoff } from '../../agents/voices/roomVoices.ts';
import type { RulesHostOptions } from '../rules/types.ts';
import { Senses, type Holder, type SensedThing } from './senses.ts';
import { palmOf, SlapDetector } from './slap.ts';
import { litBody, talkChoiceOf, type TalkChoice } from '../../agents/talk/talkAim.ts';
import { WorldError, type WorldActor, type WorldActorMessage } from '../types.ts';
import { peerEngines } from '../worldStore.ts';
import { onRoom } from '../../shared/roomNow.ts';

/** '1': the player hears puppets' voices. Anything else, and at first: muted. */
const AGENT_VOICES_KEY = 'vr-lobby.agentVoices';
/** A rule set can wake an agent this often, so that a loop in it does not keep the agent busy. */
const WAKES_A_MINUTE = 6;
/** So long after a change of room the friend's puppets that go are taken to have stayed behind. */
const STAYS_BEHIND_MS = 3000;

export interface PuppetsHandoff {
  /** The agents' bodies, to stand where they stood. Absent from a build that had none to hand over. */
  bodies?: BodyRecord[];
  /** The friend's puppets as last heard: the friend tells of one only when it changes. */
  theirs?: WorldActor[];
  /** The puppets a player holds with the pause button, and what they have still to say. */
  voices?: VoicesHandoff;
}

export interface RoomPuppetsDeps {
  session: Session;
  stage: LobbyScene;
  world: BuiltWorld;
  peer: () => WebRTCPeer | null;
  audio: SpatialVoiceEngine;
  template: SpatialTemplate;
  agents: OwnAgents;
  players: PlayersInRoom;
  /** Where the friend's head is drawn; null while they are not in the room. */
  friendHead: () => { position: [number, number, number] } | null;
  personas: () => Pick<ReturnType<typeof createOwnerQuestions>['personas'], 'outdated' | 'friendsListener' | 'spokenTo'>;
  /** The player pressed a puppet. True when that did something. */
  pressed: (puppet: string) => boolean;
  talk: () => Parameters<typeof litBody>[0] & { readonly idle: boolean; readonly spokenTo: Parameters<EyeContact['update']>[0] };
  /** A puppet came, went or spoke. */
  changed: () => void;
}

export interface PuppetFrame {
  dtSec: number;
  worldMs: number;
}

export type RoomPuppets = ReturnType<typeof createRoomPuppets>;

/** `handed`: null on a page that starts anew. */
export function createRoomPuppets(deps: RoomPuppetsDeps, handed: PuppetsHandoff | null | undefined) {
  const { session, stage, world, audio, agents, players } = deps;

  // Like everything of the world: only to a friend who has said hello.
  const sendActor = (message: WorldActorMessage): void => {
    if (peerEngines(world.store) !== null) deps.peer()?.sendWorld(message);
  };
  const gravity = (): number => Math.max(0, -world.store.physics.gravity[1]);

  const puppets = new Puppets({
    send: sendActor,
    onChange: deps.changed,
    // Hands take things as a player's do (worldInteract.ts): the same claim, the same events, with the puppet named.
    world: {
      thing: (id) => {
        const entity = world.store.get(id);
        if (!entity) return null;
        const inPlayersHand = world.interact.holdsEntity(id);
        // What can be caught: what physics moves, in nobody's hand on either side.
        const free = entity.body?.type === 'dynamic' && !inPlayersHand && !world.runtime.isHeld(id) && !world.runtime.isPeerHeld(id);
        return { pos: entity.pos, rot: entity.rot, grabbable: entity.grabbable === true, inPlayersHand, free };
      },
      tagged: (tag) => [...world.store.entities()].filter((e) => e.tags?.includes(tag)).map((e) => e.id),
      grab: (id) => world.runtime.grab(id),
      moveHeld: (id, pos, rot) => world.runtime.moveHeld(id, pos, rot),
      release: (id, linvel, angvel) => world.runtime.release(id, linvel, angvel),
      isHeld: (id) => world.runtime.isHeld(id),
      emit: (name, id, puppet, v, caught) => {
        const data = { puppet, ...(v ? { vx: v[0], vy: v[1], vz: v[2] } : {}), ...(caught ? { caught: true } : {}) };
        world.store.emit({ name, id, peer_id: session.localPeerId, data }, true);
      },
      gravity,
    },
  });

  /** What puppets perceive. */
  const senses = new Senses();
  function* sensedThings(): Generator<SensedThing> {
    const inPuppetsHand = new Map<string, string>();
    for (const { id } of puppets.list()) {
      for (const entity of Object.values(puppets.holding(id))) inPuppetsHand.set(entity, id);
    }
    const holderOf = (id: string): Holder | undefined => {
      const puppet = inPuppetsHand.get(id);
      if (puppet !== undefined) return { puppet };
      if (world.interact.holdsEntity(id)) return { player: 'mine' };
      return world.runtime.isPeerHeld(id) ? { player: 'friend' } : undefined;
    };
    for (const e of world.store.entities()) {
      const held_by = holderOf(e.id);
      yield {
        id: e.id,
        pos: e.pos,
        ...(e.tags ? { tags: e.tags } : {}),
        grabbable: e.grabbable === true,
        dynamic: e.body?.type === 'dynamic',
        ...(held_by ? { held_by } : {}),
      };
    }
  }

  /**
   * Made and taken away here as sessions come and go: an agent's id, or the key of a conversation of the hosted
   * agent, to the puppet's id. After a live update the puppets are put back as they were (the friend's too), at the
   * first frame.
   */
  const bodies = new AgentBodies({
    puppets,
    around: surroundings,
    seat: () => session.localPeerId,
    update: handed === null ? undefined : { handed, send: sendActor, receive: (m: unknown) => puppets.handleMessage(m) },
  });

  /** The room as a new body finds it: its place is in the agents' area, to its player's side away from the friend. */
  function surroundings(): Surroundings {
    const { local, remote } = players.describe();
    const inRoom = (seat: number, pos: [number, number, number]): number[] => deps.template.toWorldPose(seat, pos, [0, 0, 0, 1]).position;
    const heads = [local.head.pos, ...(remote ? [remote.head.pos] : [])];
    return surroundingsOf(session.localPeerId, inRoom, heads, puppets.shown().map(({ actor }) => actor.pos));
  }

  /** The agent an op comes from stayed in another room than the players'. */
  const isElsewhere = (args: Record<string, unknown>): boolean => {
    const { convo, by } = callerOf(args);
    return bodies.isElsewhere(convo ?? by ?? '');
  };
  /** The body of the agent an op comes from, if it has one: `convo` and `by` say who that is. */
  const bodyOf = (args: Record<string, unknown>): string | undefined =>
    isElsewhere(args) ? undefined : bodyOfCaller(callerOf(args), bodies, agents.frontKey(), agents.talkable(), agents.target?.id);

  const view = new PuppetView(
    deps.pressed,
    (puppet) => deps.personas().outdated(bodies.keyOf(puppet)),
    { button: (id, own) => voices.pauseButton(id, own), press: (id, own) => voices.pressPause(id, own), tips: () => stage.touchTips() },
  );
  stage.scene.add(view.group);

  /** The voices of puppets, for this player: their agents', the friend's, the switch that mutes them, and samples. */
  const voices = createRoomVoices({
    audio,
    headOf: ({ kind, id }) => {
      const own = (): WorldActor | null => puppets.get(kind === 'puppet' ? id : (bodyOf({ convo: id, by: id }) ?? ''));
      const actor = kind === 'their' ? puppets.shown().find((a) => !a.own && a.actor.id === id)?.actor : own();
      if (actor) return actor.pos;
      // A voice is never heard inside the listener's head. One without a body (it has just joined, or the room is
      // full of puppets) comes from where its body would stand, beside its player; the friend's from the friend.
      if (kind !== 'their') return freeSpot(surroundings());
      const seat = session.remotePeerId === 0 ? 0 : 1;
      return deps.friendHead()?.position ?? deps.template.toWorldPose(seat, [0, 0, 0], [0, 0, 0, 1]).position;
    },
    gaze: () => stage.getListenerPose(),
    hrtf: stage.graphics.id !== 'steam-frame',
    send: (message) => {
      if (peerEngines(world.store) !== null) deps.peer()?.sendWorld(message);
    },
    queued: () => deps.peer()?.worldQueued ?? 0,
    callerOf,
    bodyOf,
    isElsewhere,
    hasPuppet: (puppet) => puppets.has(puppet),
    keyOf: (puppet) => bodies.keyOf(puppet),
    theirPuppets: () => puppets.shown().flatMap(({ actor, own }) => (!own && actor.agent ? [actor] : [])),
    stored: { read: () => readStored(AGENT_VOICES_KEY), write: (value) => writeStored(AGENT_VOICES_KEY, value) },
    button: element<HTMLButtonElement>('btn-agent-voices'),
    handed: handed?.voices,
    voiceChanged: (puppet, own, voice) =>
      world.store.emit(puppetVoiceEvent(puppet, own ? session.localPeerId : session.remotePeerId, voice)),
    slapped: (puppet, own) => {
      view.hush(puppet, !own);
      const key = own ? bodies.keyOf(puppet) : undefined;
      if (key !== undefined) agents.link.interrupt(key);
      playEarcon(audio.audioContext, 'stop');
    },
  });

  /** Puppets that are nobody's body stay in the room they were made in too, for as long as the page is open. */
  /** The last change of room; `settled`: who came along is known since. */
  let moved = { ms: -Infinity, settled: true };
  const loose = new Map<string, WorldActor[]>();
  const stopListening = onRoom((entered, left) => {
    const staying = puppets.list().filter(({ id }) => bodies.keyOf(id) === undefined);
    for (const { id } of staying) puppets.remove(id);
    loose.set(left, staying);
    for (const { id, name, pos, rot, color } of loose.get(entered) ?? []) puppets.spawn({ id, name, pos, rot, ...(color ? { color } : {}) });
    loose.delete(entered);
    moved = { ms: performance.now(), settled: false };
  });

  const slaps = new SlapDetector();
  /** A hand of this player's that strikes a puppet's head silences it. */
  function watchSlaps(nowMs: number): void {
    const { left, right } = stage.getSeatLocalHands();
    if (!left && !right) return;
    const palms = [left, right].map((hand) => {
      const at = hand && palmOf(hand);
      return at && (players.seatToRoom(session.localPeerId, at.pos, at.rot).pos as [number, number, number]);
    });
    const heads = puppets.shown().map(({ actor, own }) => ({ id: actor.id, own, pos: actor.pos }));
    for (const { id, own } of slaps.update(palms, heads, nowMs)) voices.slap(id, own);
  }

  /** The body of the agent the player speaks to looks at them while they hold the button. */
  const eyeContact = new EyeContact(puppets);

  /** Whom a press of the talk control would be for now. Facing counts in VR; on the page there is a list. */
  function talkChoice(): TalkChoice {
    const { pos, forward } = stage.getListenerPose();
    const gaze = stage.inVR ? { head: pos.toArray(), forward: forward.toArray() } : null;
    return talkChoiceOf(agents.pick, gaze, puppets.shown(), view.aimedId, (puppet) => bodies.keyOf(puppet));
  }

  /** Every agent that can be talked to has its body, named after it; one whose session has ended loses it. Once a frame. */
  function syncBodies(): void {
    const { link, on } = agents;
    if (!on || link.state === 'off' || link.state === 'unauthorized') return bodies.clear();
    // While the bridge is away for a moment nothing is known of the sessions: the bodies wait.
    bodies.sync(link.state === 'connected' ? agents.talkable() : null, performance.now());
    if (!moved.settled) {
      moved.settled = true;
      voices.roomChanged();
    }
    // The one that would be addressed if the talk control were pressed now is lit, so that the player knows before.
    const talk = deps.talk();
    const choice = stage.inVR && talk.idle ? talkChoice() : null;
    const personas = deps.personas();
    view.setHeard(...litBody(talk, choice, (key) => bodies.bodyOf(key), personas.friendsListener, personas.spokenTo()));
  }

  const actions = createPuppetActions({
    puppets,
    bodies,
    bodyOf,
    players: players.describe,
    entity: (id) => world.store.get(id),
    senses,
    voiceOf: (id, own) => voices.voiceOf(id, own),
    things: sensedThings,
    gravity,
  });
  /** How one agent goes to another to talk (visit.ts), loaded when one first does. */
  const visiting = (op: 'persona_visit' | 'persona_listen' | 'persona_face') => async (args: Record<string, unknown>): Promise<unknown> => {
    const { createVisitOps } = await import('./visit.ts');
    return createVisitOps({ puppets, bodyOf: (convo) => bodies.bodyOf(convo), heads: () => surroundings().players, voiceOf: (id, own) => voices.voiceOf(id, own) })[op](args);
  };
  const gate = { puppets, bodies, front: agents.frontKey };

  /** When each conversation was last woken by a rule set. */
  const wakes = new Map<string, number[]>();

  return {
    puppets,
    bodies,
    view,
    voices,
    eyeContact,
    bodyOf,
    talkChoice,
    /** The panel of a talk hangs over this one too (`PuppetView.hangPanel`). */
    hangPanel(who: Who, out: Vector3): boolean {
      const found = puppetOfWho(who, puppets, (convo) => bodies.bodyOf(convo));
      return found !== null && view.hangPanel(found.actor.id, found.own, out);
    },
    /** Which puppet an op is about; throws when it is not the caller's to move. */
    puppetOf: actions.puppetOf,
    describeShown: actions.describeShown,
    /** What agents ask of their puppets, by name. */
    ops: actions.ops,
    /** And of their own body. */
    bodyOps: { ...bodyOp(syncBodies, bodyOf, () => bodies), ...targetOp(actions.puppetOf, gate), persona_visit: visiting('persona_visit'), persona_listen: visiting('persona_listen'), persona_face: visiting('persona_face') },
    /** What a script asks of one, which may not be another player's or another agent's body. */
    act: gatedPuppets(actions.act, { ...gate, mayMove: (caller, target) => agents.link.mayMove?.(caller, target) ?? true }),

    /**
     * Rooms as agents ask for them: one that takes the players to another comes along, as it is asked to do something
     * there. No other does.
     */
    roomOps<Ops extends { room_go(args: { room?: unknown }): Promise<unknown> }>(ops: Ops): Ops {
      return {
        ...ops,
        room_go: async (args: { room?: unknown }) => {
          const went = await ops.room_go(args);
          const { convo, by } = callerOf(args as Record<string, unknown>);
          bodies.bring(convo ?? by ?? '');
          return went;
        },
      };
    },

    /** A rule set asks the agent whose body `puppet` is to take a turn (`world.wake`). */
    wake: ((rules, puppet, text, player) => {
      const key = bodies.keyOf(puppet);
      const woken = key === undefined ? undefined : agents.talkable().find((t) => t.key === key);
      if (key === undefined || !woken) throw new WorldError('invalid', `the puppet "${puppet}" is not the body of one of this player's agents`);
      const now = performance.now();
      const recent = (wakes.get(key) ?? []).filter((at) => now - at < 60_000);
      if (recent.length >= WAKES_A_MINUTE) {
        throw new WorldError('limit', `an agent is woken at most ${WAKES_A_MINUTE} times a minute: wait ${Math.ceil((60_000 - (now - recent[0])) / 1000)} s`);
      }
      // An open conversation of the hosted agent by its key; any other agent by its id.
      const to = woken.convo !== undefined ? { convo: woken.convo } : woken.to ? { to: woken.to.id } : {};
      if (!agents.link.sendWake(text, { rules, player, ...to })) throw new WorldError('unavailable', 'the agents cannot be reached now');
      wakes.set(key, [...recent, now]);
      return { woken: puppet };
    }) satisfies NonNullable<RulesHostOptions['wake']>,

    /** Puppets' hands move what they hold, as the player's just did: before the step of the physics. */
    beforeStep({ dtSec, worldMs }: PuppetFrame): void {
      syncBodies();
      eyeContact.update(deps.talk().spokenTo, players.head().pos as [number, number, number]);
      puppets.update(dtSec, worldMs);
    },
    afterStep: ({ dtSec, worldMs }: PuppetFrame): void => senses.track(sensedThings(), dtSec, worldMs),
    watchSlaps,

    peerJoined(): void {
      puppets.peerJoined();
      voices.share.peerJoined();
    },
    peerClosed(): void {
      puppets.peerClosed();
      voices.share.peerClosed();
    },
    /** False when the message is not about puppets. */
    handleMessage(msg: unknown): boolean {
      if (!puppets.handleMessage(msg)) return voices.share.handleMessage(msg);
      const { type, id } = msg as { type?: unknown; id?: unknown };
      // The friend's agents that stay in the room both left are heard no longer.
      if (type === 'world_actor_gone' && typeof id === 'string' && performance.now() - moved.ms < STAYS_BEHIND_MS) voices.theirGone(id);
      return true;
    },

    /** Takes the puppets away, and returns what the build that takes over needs. The player's puppets that are nobody's body are lost. */
    stop(): PuppetsHandoff {
      const kept: PuppetsHandoff = {
        bodies: bodies.snapshot(),
        theirs: puppets.shown().flatMap(({ actor, own }) => (own ? [] : [actor])),
        voices: voices.handOver(),
      };
      // The friend is told that the other puppets are gone. The bodies stay as they are for them: the next build has them again.
      for (const { id } of puppets.list()) if (bodies.keyOf(id) === undefined) puppets.remove(id);
      stopListening();
      puppets.dispose();
      view.dispose();
      return kept;
    },
  };
}
