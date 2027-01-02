import { debugEvent, provideDebugView } from '../../diag/debugLog.ts';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import { HOSTED_AGENT_ID, type AgentInfo, type AgentRef, type AgentSessions } from '../agentChat.ts';
import { bodyPlaces, onForgottenHomes, type BodyPlace, type BodyPlaces } from './bodyPlaces.ts';
import { BodyRooms } from './bodyRooms.ts';
import { WORLD_MAX_ACTORS, WorldError, type WorldActorState } from '../../world/types.ts';

/**
 * Every agent the player can talk to has a puppet in the room, which is its body (docs/EMBODIED-AGENTS.md §3a).
 * The page makes it when the bridge lists the agent's session, which it does once the session has named itself or
 * used a tool, and takes it away when the session has ended. Here: who those agents are, which puppet is whose, and where a new one stands. Knows
 * nothing of the scene or the bridge.
 */

/** Something the player can talk to: an agent session, or an open conversation of the hosted agent. */
export interface Talkable {
  /** The conversation's key (`c1`) or the agent's id (`a1`, `acp`). The two never look alike. */
  key: string;
  /** What its puppet is called. */
  name: string;
  state: Exclude<WorldActorState, 'looking'>;
  /** The one agent a request for it names; absent for the hosted agent, which takes what is for nobody else. */
  to?: AgentRef;
  /** The hosted agent's conversation that has to be in front for it. */
  convo?: string;
  /** What it is still known by after a reload or a restart of the bridge, which `key` is not: its place goes by it. */
  home?: string;
  /** Optional `#rrggbb` shell colour for its puppet. */
  color?: string;
  /** It said that the task it was there for is done (`agent_set_task`): its puppet stays until its session ends. */
  finished?: true;
  /** The puppet of a T3 Code thread. */
  thread?: true;
  /** The puppet of a thread that is still at work. */
  busy?: true;
}

/** A caller of the bridge's HTTP API is listed as an agent while it calls, yet is no session to talk to. */
const API_AGENT_ID = 'api';

/** The conversation of the hosted agent that is talked to, by its key; '' where it has no conversations of its own. */
export function frontOf(sessions: AgentSessions | null): string {
  return sessions?.can && sessions.front !== null && sessions.open.length > 0 ? sessions.front : '';
}

/**
 * Where a body goes when it is called: to its window, or else a good step in front of the player at the height of
 * their eyes; and the point it then turns to, which is the player at the body's own height.
 */
export function calledTo({ pos: head, forward }: { pos: { x: number; y: number; z: number }; forward: { x: number; z: number } }, window?: readonly [number, number, number]): { place: [number, number, number]; face: [number, number, number] } {
  const flat = Math.hypot(forward.x, forward.z) || 1;
  const place: [number, number, number] = window ? [window[0], window[1], window[2]] : [head.x + (forward.x / flat) * 1.2, head.y, head.z + (forward.z / flat) * 1.2];
  return { place, face: [head.x, place[1], head.z] };
}

/** What the bridge calls one that has not said its name yet. */
const PLACEHOLDER_NAME = /^Agent \d+$/;

/**
 * Who the player can talk to now. Each agent that connected by itself is one; the hosted agent is one for each of
 * its open conversations, which have an agent process each, and one in all where it has no such thing.
 */
export function talkables(agents: readonly AgentInfo[], sessions: AgentSessions | null, hostedStatus?: string): Talkable[] {
  const list: Talkable[] = [];
  for (const agent of agents) {
    if (agent.id === API_AGENT_ID) continue;
    if (agent.id !== HOSTED_AGENT_ID) {
      // What it said of its task counts. Else, not waiting for a request and heard from lately: it is at work.
      const finished = agent.task?.status === 'finished';
      const state = agent.working ? 'working' : agent.task ? (finished ? 'idle' : 'working') : agent.listening || agent.silent ? 'idle' : 'working';
      list.push({ key: agent.id, name: agent.name, state, to: { id: agent.id, name: agent.name }, ...(PLACEHOLDER_NAME.test(agent.name) ? {} : { home: `agent:${agent.name}` }), ...(finished ? { finished: true as const } : {}), ...(agent.thread ? { thread: true as const } : {}), ...(agent.working ? { busy: true as const } : {}) });
      continue;
    }
    if (!sessions || frontOf(sessions) === '') {
      list.push({ key: agent.id, name: agent.name, state: hostedStatus === 'working' || hostedStatus === 'starting' ? 'working' : hostedStatus === 'waiting-permission' ? 'asking' : 'idle' });
      continue;
    }
    for (const o of sessions.open) {
      const state = o.state === 'working' || o.state === 'starting' ? 'working' : o.state === 'asking' ? 'asking' : 'idle';
      const home = o.home ?? (o.id !== null ? `convo:${o.id}` : undefined);
      list.push({ key: o.key, name: o.name ?? (o.title || agent.name), state, convo: o.key, ...(home !== undefined ? { home } : {}), ...(o.color ? { color: o.color } : {}) });
    }
  }
  return list;
}

/** A body whose session is gone waits this long for it to come back before it leaves. */
export const BODY_GRACE_MS = 8000;
/** Bodies take at most this many of a side's puppets, so that agents and scripts keep room for theirs. */
export const MAX_BODIES = 12;

// --- Where a new body stands.

/**
 * The agents' area: beside their owner's seat on the side away from the friend, well clear of where the player is.
 * Metres from the seat, to that side and towards the screens. The places are taken in this order.
 */
const AREA_SIDE_M = [3.2, 3.8, 4.4];
const AREA_AHEAD_M = [1.6, 1.0, 0.4, -0.2];
/** As near as a new body comes to a puppet and to a player's head, on the floor plan. */
export const CLEAR_OF_PUPPET_M = 0.45;
export const CLEAR_OF_PLAYER_M = 0.6;
const HEIGHT_M = { min: 1.0, max: 1.7 };

export interface Surroundings {
  /** The owner's head. */
  head: Vec3Tuple;
  /** The owner's seat, on the floor: it stays where it is when they walk. */
  seat: Vec3Tuple;
  /** Where the room faces from the owner's seat (towards the screens), on the floor plan. */
  forward: readonly [number, number];
  /** 1: the friend's seat is to the owner's left, so bodies stand to the right; -1 the other way. */
  outward: 1 | -1;
  /** Heads of the players. */
  players: readonly Vec3Tuple[];
  /** The eyes of every puppet in the room, of both players. */
  puppets: readonly Vec3Tuple[];
}

/**
 * A free place for a new body: in the agents' area, at the height of the owner's eyes. The first place that is clear
 * of players and puppets; the last one tried when none is.
 */
export function freeSpot(around: Surroundings): Vec3Tuple {
  const [fx, fz] = around.forward;
  const len = Math.hypot(fx, fz) || 1;
  const f = [fx / len, fz / len];
  // To the right of forward, on the floor plan.
  const r = [-f[1] * around.outward, f[0] * around.outward];
  const y = Math.min(HEIGHT_M.max, Math.max(HEIGHT_M.min, around.head[1]));
  const clear = (at: Vec3Tuple, of: readonly Vec3Tuple[], by: number): boolean => of.every((p) => Math.hypot(p[0] - at[0], p[2] - at[2]) >= by);
  let spot: Vec3Tuple = [around.seat[0], y, around.seat[2]];
  for (const side of AREA_SIDE_M) {
    for (const ahead of AREA_AHEAD_M) {
      spot = [around.seat[0] + side * r[0] + ahead * f[0], y, around.seat[2] + side * r[1] + ahead * f[1]];
      if (clear(spot, around.puppets, CLEAR_OF_PUPPET_M) && clear(spot, around.players, CLEAR_OF_PLAYER_M)) return spot;
    }
  }
  return spot;
}

/**
 * The room as a new body of the player in seat `seat` (0 or 1) finds it. `inRoom`: a point given from a seat, in the
 * room's frame. `heads`: the players', the owner's first. `puppets`: the eyes of every puppet in the room.
 */
export function surroundingsOf(seat: number, inRoom: (seat: number, pos: Vec3Tuple) => readonly number[], heads: ReadonlyArray<readonly number[]>, puppets: readonly Vec3Tuple[]): Surroundings {
  const tuple = (pos: readonly number[]): Vec3Tuple => [pos[0], pos[1], pos[2]];
  const own = inRoom(seat, [0, 0, 0]);
  const ahead = inRoom(seat, [0, 0, -1]);
  const other = inRoom(seat === 0 ? 1 : 0, [0, 0, 0]);
  const forward: [number, number] = [ahead[0] - own[0], ahead[2] - own[2]];
  // To the right of forward on the floor plan is (-z, x).
  const right = (own[0] - other[0]) * -forward[1] + (own[2] - other[2]) * forward[0];
  return { head: tuple(heads[0]), seat: tuple(own), forward, outward: right < 0 ? -1 : 1, players: heads.map(tuple), puppets };
}

// --- Whom a call or a press means.

/** The agent that gets what is said next without a new choice: its key, or null for whichever asks first. */
export function talkKeyOf(target: string | undefined, front: string, list: readonly Talkable[]): string | null {
  if (target !== undefined && target !== HOSTED_AGENT_ID) return target;
  if (front !== '') return front;
  if (list.some((t) => t.key === HOSTED_AGENT_ID)) return HOSTED_AGENT_ID;
  return list.length === 1 ? list[0].key : null;
}

/** Who an op of the bridge is from: `by`, or the `agent` that `speak` and `room_caption` name, and `convo`. */
export function callerOf(args: Record<string, unknown>): { convo?: string; by?: string } {
  const agent = args.agent as { id?: unknown } | null | undefined;
  const by = typeof args.by === 'string' ? args.by : typeof agent === 'object' && agent !== null && typeof agent.id === 'string' ? agent.id : '';
  return { ...(typeof args.convo === 'string' && /^c\d{1,9}$/.test(args.convo) ? { convo: args.convo } : {}), ...(by !== '' ? { by } : {}) };
}

/**
 * The body of the agent an op comes from, if it has one. `convo`: as the bridge names a conversation of the hosted
 * agent. `by`: the id of the agent that calls. A bridge from before it said `by` leaves it out for agents that
 * connected by themselves: then the only such agent is meant, or else the one the player chose (`target`).
 * `front`: the key of the hosted agent's conversation in front, '' where it has none.
 */
export function bodyOfCaller(caller: { convo?: string; by?: string }, bodies: Pick<AgentBodies, 'bodyOf'>, front: string, list: readonly Talkable[], target: string | undefined): string | undefined {
  const { convo, by } = caller;
  // The hosted agent: its conversation's body, or for one that has none of its own, that of the one in front.
  if (convo !== undefined || by === HOSTED_AGENT_ID) return (convo !== undefined ? bodies.bodyOf(convo) : undefined) ?? bodies.bodyOf(front || HOSTED_AGENT_ID);
  if (by !== undefined) return bodies.bodyOf(by);
  const selfConnected = list.filter((t) => t.to !== undefined);
  const meant = selfConnected.length === 1 ? selfConnected[0].key : target;
  return meant === undefined ? undefined : bodies.bodyOf(meant);
}

// --- Whose bodies are whose to move.

/** Who a puppet op comes from: an agent of this page, by `by` and `convo`. Without it, a player, or the friend's script. */
export interface OpCaller {
  by?: string;
  convo?: string;
}

/** What the page needs to know of a puppet to see whether it is another agent's body. */
interface GateDeps {
  puppets: { get(id: string): { id: string; name: string; agent?: boolean } | null };
  bodies: Pick<AgentBodies, 'bodyOf'>;
  /** As `frontOf`: '' where the hosted agent has no conversations of its own. */
  front: () => string;
}

/**
 * `puppet`, if it is the body of another than `caller`. Its own body is that of its conversation, and never
 * stands in for the one in front, as `bodyOfCaller` does for who has none.
 */
export function othersBody(caller: OpCaller, puppet: string, { puppets, bodies, front }: GateDeps): { id: string; name: string } | null {
  const actor = puppets.get(puppet);
  if (!actor?.agent) return null;
  const key = caller.convo ?? caller.by;
  const own = key === undefined ? undefined : (bodies.bodyOf(key) ?? (front() === '' ? bodies.bodyOf(HOSTED_AGENT_ID) : undefined));
  return actor.id === own ? null : { id: actor.id, name: actor.name };
}

/** What moves a puppet. Looking around from it and listing are free. */
const MOVING = ['puppet_move', 'puppet_look', 'puppet_pose', 'puppet_remove', 'puppet_grab', 'puppet_release', 'puppet_throw', 'puppet_reach', 'puppet_catch'];

/**
 * A script's puppet ops, held to the same as its agent's own (docs/AGENT-LAYERS.md §5): another's body moves
 * only with the owner's yes, which `mayMove` asks. Without `mayMove` nothing is held back.
 */
export function gatedPuppets<Op extends string>(
  act: (op: Op, args: Record<string, unknown>) => unknown,
  deps: GateDeps & { mayMove: (caller: OpCaller, target: { id: string; name: string }) => boolean },
): (op: Op, args: Record<string, unknown>, caller?: OpCaller) => unknown {
  return (op, args, caller) => {
    const target = caller && MOVING.includes(op) ? othersBody(caller, String(args.id), deps) : null;
    if (caller && target && !deps.mayMove(caller, target)) {
      throw new WorldError('unavailable', `"${target.name}" is another agent's body: moving it needs your player's yes, which they are asked for. Try again later.`);
    }
    return act(op, args);
  };
}

/**
 * The page's `puppet_target` op: which puppet a call of the room tools means, and whether it is another's body,
 * so that the bridge's side can ask its owner before the call that moves it.
 */
export function targetOp(puppetOf: (args: Record<string, unknown>) => string, deps: GateDeps) {
  return {
    puppet_target: async (args: Record<string, unknown>): Promise<{ id: string; others: { id: string; name: string } | null }> => {
      const id = puppetOf(args);
      return { id, others: othersBody(callerOf(args), id, deps) };
    },
  };
}

/**
 * The page's `agent_body` op: an agent does nothing in the room without a puppet, so the room tools ask here
 * before each call. `sync` gives whoever has just joined its body first.
 */
export function bodyOp(sync: () => void, bodyOf: (args: Record<string, unknown>) => string | undefined, bodies: () => Pick<AgentBodies, 'isDismissed' | 'isElsewhere'>) {
  return {
    agent_body: async (args: Record<string, unknown>): Promise<{ puppet: string }> => {
      sync();
      const { convo, by } = callerOf(args);
      const key = convo ?? by ?? '';
      if (bodies().isElsewhere(key)) {
        throw new WorldError(
          'unavailable',
          'your players went to another room and you stayed behind, so you can do nothing in the room they are in. They call you over by talking to you, or with your switch on the Personas page of the wrist menu',
        );
      }
      const dismissed = bodies().isDismissed(key);
      const puppet = dismissed ? undefined : bodyOf(args);
      if (puppet !== undefined) return { puppet };
      throw new WorldError(
        'unavailable',
        dismissed
          ? 'your puppet was taken away, and without one you can do nothing in the room. Wait until your player calls it back with the Body button'
          : 'you have no puppet in the room, and without one you can do nothing there: there are too many puppets, or the page is only just connecting. Try again in a moment',
      );
    },
  };
}

// --- Which puppet is whose.

/** What it needs of `Puppets`. */
export interface BodyPuppets {
  spawn(spec: { id?: string; name: string; pos: Vec3Tuple; look_at?: Vec3Tuple; rot?: QuatTuple; agent: true; color?: string }): { id: string };
  get(id: string): { pos: Vec3Tuple; rot: QuatTuple; color?: string } | null;
  remove(id: string): boolean;
  rename(id: string, name: string): void;
  setState(id: string, state: Exclude<WorldActorState, 'looking'>): void;
  setColor?(id: string, color: string | undefined): void;
  /** Whether it is marked as still at work. */
  setBusy?(id: string, busy: boolean): void;
  has(id: string): boolean;
  /** This side's puppets. */
  list(): ReadonlyArray<{ pos: Vec3Tuple }>;
  setPose(id: string, pos: Vec3Tuple, rot: QuatTuple): unknown;
  /** Its head follows something for now, so how it is turned is not where it was left. */
  gazing(id: string): boolean;
}

/** A body as one build of the page hands it to the next in a live update: whose it is, and where it stands. */
export interface BodyRecord {
  key: string;
  puppet: string;
  name: string;
  pos: Vec3Tuple;
  rot: QuatTuple;
  color?: string;
}

/** What a page that took over in a live update needs to put the puppets back. */
export interface LiveUpdate {
  /** From the build before, and so of any shape: `bodies` (`BodyRecord[]`) and `theirs`, the friend's puppets as last heard. */
  handed: unknown;
  /** To the friend. */
  send: (message: { type: 'world_actor_gone'; id: string }) => void;
  /** As if the friend had sent it. */
  receive: (message: unknown) => void;
}

const numbers = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every((x) => typeof x === 'number' && Number.isFinite(x));

interface Body {
  puppet: string;
  name: string;
  /** When its session was first missed; null while it is there. */
  goneMs: number | null;
  home?: string | undefined;
}

/** A body that moves has its place written down this often. */
export const PLACE_SAVE_MS = 1000;

export class AgentBodies {
  private readonly bodies = new Map<string, Body>();
  private bodiless: string[] = [];
  /** Agents whose body was taken away: they get none until it is asked back or their session ends. */
  private readonly dismissed = new Set<string>();
  /** What each agent that was listed is known by across a reload (`Talkable.home`), by its key. */
  private readonly homes = new Map<string, string>();
  /** Nothing was known of the sessions at the last look. */
  private waited = false;

  /** The page took over from another build, and has not yet put the puppets back. */
  private updated: boolean;
  private savedMs = -Infinity;
  /** What was last written down of each, by `home`. */
  private readonly saved = new Map<string, string>();
  /** The seat the bodies were last looked at from. */
  private seat: number | null = null;
  private readonly places: BodyPlaces;
  private readonly rooms: BodyRooms;
  /** Who was there at the last look. */
  private list: readonly Talkable[] = [];

  /** `around`: the room now, asked once for each body that is made. `update`: this page took over in a live update. */
  constructor(
    private readonly opts: {
      puppets: BodyPuppets;
      around: () => Surroundings;
      graceMs?: number;
      max?: number;
      update?: LiveUpdate | undefined;
      /** Where bodies stood before (the browser's storage without one), and the seat their player has now. */
      places?: BodyPlaces;
      seat?: () => number;
    },
  ) {
    this.updated = opts.update !== undefined;
    this.places = opts.places ?? bodyPlaces();
    this.rooms = new BodyRooms(this.places);
    // One that was deleted does not wait, as one that may come back does.
    onForgottenHomes((homes) => this.removeDeleted(homes));
    provideDebugView('bodies', () => ({
      bodies: [...this.bodies].map(([key, b]) => ({ key, puppet: b.puppet, name: b.name, home: b.home, waiting: b.goneMs !== null })),
      without: this.bodiless,
      dismissed: [...this.dismissed],
    }));
  }

  private removeDeleted(homes: ReadonlySet<string>): void {
    for (const [key, body] of this.bodies) {
      if (body.home === undefined || !homes.has(body.home)) continue;
      this.bodies.delete(key);
      this.opts.puppets.remove(body.puppet);
      this.record('removed', key, body, 'the player deleted it');
    }
  }

  private record(what: string, key: string, body: Body, why: string, more: Record<string, unknown> = {}): void {
    debugEvent(`body.${what}`, { key, puppet: body.puppet, name: body.name, home: body.home, why, ...more });
  }

  /** The puppet that is this agent's body. */
  bodyOf(key: string): string | undefined {
    return this.bodies.get(key)?.puppet;
  }

  /** Whose body a puppet is: the key of a `Talkable`. */
  keyOf(puppet: string): string | undefined {
    for (const [key, body] of this.bodies) if (body.puppet === puppet) return key;
    return undefined;
  }

  /** The puppet is about to be removed on purpose: if it is a body, it is not to be made again. */
  dismiss(puppet: string): void {
    const key = this.keyOf(puppet);
    if (key === undefined) return;
    const body = this.bodies.get(key)!;
    this.record('removed', key, body, 'taken away on purpose');
    this.bodies.delete(key);
    this.dismissed.add(key);
    // Also for the page that is loaded next.
    if (body.home !== undefined) this.places.setAway?.(body.home, true);
  }

  /** Its body was taken away, and not asked back. */
  isDismissed(key: string): boolean {
    return this.dismissed.has(key);
  }

  /** The player asks for a body that was taken away: it is made at the next look. */
  recall(key: string): boolean {
    this.back(key);
    if (!this.dismissed.delete(key)) return false;
    this.rooms.bring(key);
    return true;
  }

  /** The agent of this key was sent away and is asked back: into the players' room, wherever it was before. */
  comesBack(key: string): void {
    this.rooms.expect(key);
  }

  /** It stayed in another room when the players left that. */
  isElsewhere(key: string): boolean {
    return this.rooms.isElsewhere(key);
  }

  /**
   * Calls an agent from another room into the one the players are in, where its body stands at once: at `at`, or at a
   * free place. False: it is in no other room, or its body was taken away.
   */
  bring(key: string, at?: BodyPlace): boolean {
    if (this.dismissed.has(key) || !this.rooms.isElsewhere(key)) return false;
    this.rooms.bring(key);
    const t = this.list.find((one) => one.key === key);
    if (!t) return true;
    // A place kept from the other room means nothing here.
    if (!this.bodies.has(key)) this.make(t, at ?? null);
    return true;
  }

  /** Those in another room than the players have no body in this one. Where they stood is kept for the way back. */
  private stayBehind(): void {
    for (const [key, body] of this.bodies) {
      if (!this.rooms.isElsewhere(key)) continue;
      const actor = this.opts.puppets.gazing(body.puppet) ? null : this.opts.puppets.get(body.puppet);
      if (actor) {
        this.rooms.left(key, { pos: actor.pos, rot: actor.rot });
        if (body.home !== undefined) this.places.set(this.seat ?? 0, body.home, { pos: actor.pos, rot: actor.rot });
      }
      this.bodies.delete(key);
      this.opts.puppets.remove(body.puppet);
      this.record('stayed', key, body, 'the players went to another room');
    }
  }

  /** The body of `key` is not kept away any longer, on the next page either. */
  private back(key: string): void {
    const home = this.homes.get(key);
    if (home !== undefined) this.places.setAway?.(home, false);
  }

  /** Whether there is a body to ask back, or to call from another room. */
  get anyToCall(): boolean {
    return this.dismissed.size > 0 || this.rooms.anyElsewhere;
  }

  get size(): number {
    return this.bodies.size;
  }

  /** Agents that are there and have no body, as there are too many puppets. */
  get without(): readonly string[] {
    return this.bodiless;
  }

  entries(): Array<[key: string, puppet: string]> {
    return [...this.bodies].map(([key, body]) => [key, body.puppet]);
  }

  /**
   * Once a frame. `list`: who can be talked to; null while that is not known (the bridge is away for a moment), when
   * every body waits as it is. A new one gets a body, one that is back within `graceMs` finds its own where it left
   * it, and one that is gone for longer loses it.
   */
  sync(list: readonly Talkable[] | null, nowMs: number): void {
    this.takeHanded();
    if (list === null) {
      if (!this.waited) debugEvent('bodies.unknown', { why: 'the bridge is away: every body waits', bodies: this.bodies.size });
      this.waited = true;
      return;
    }
    const grace = this.opts.graceMs ?? BODY_GRACE_MS;
    const { puppets } = this.opts;
    // A body that something else took away is made again below.
    for (const [key, body] of this.bodies) {
      if (puppets.has(body.puppet)) continue;
      this.record('removed', key, body, 'its puppet was taken away by something else');
      this.bodies.delete(key);
    }
    const here = new Set(list.map((t) => t.key));
    for (const [key, body] of this.bodies) {
      if (here.has(key)) {
        if (body.goneMs !== null) this.record('back', key, body, 'its agent is listed again');
        body.goneMs = null;
      }
      // The time the bridge was away does not count against it.
      else if (body.goneMs === null || this.waited) {
        if (body.goneMs === null) this.record('waiting', key, body, 'its agent is not listed');
        body.goneMs = nowMs;
      }
    }
    this.waited = false;
    // A key is another agent's once its session ended.
    this.keepAway(list, here);
    this.follow(list);
    this.list = list;
    this.rooms.look(list);
    this.stayBehind();
    const bodiless = this.bodiless;
    this.bodiless = [];
    this.reseat(list);
    for (const t of list) {
      let body = this.bodies.get(t.key);
      if (!body && (this.dismissed.has(t.key) || this.rooms.isElsewhere(t.key))) continue;
      if (!body) {
        // A session that ended and came back under a new id, by its name: it takes the body that waits.
        const waiting = [...this.bodies].filter(([key, b]) => !here.has(key) && b.name === t.name);
        if (waiting.length === 1) {
          body = { ...waiting[0][1], goneMs: null };
          this.bodies.delete(waiting[0][0]);
          this.bodies.set(t.key, body);
          this.record('reclaimed', t.key, body, 'a body of this name was waiting', { from: waiting[0][0] });
        }
      }
      body ??= this.make(t);
      if (!body) {
        this.bodiless.push(t.key);
        if (!bodiless.includes(t.key)) debugEvent('body.none', { key: t.key, name: t.name, why: 'there is no room for another puppet' });
        continue;
      }
      body.name = t.name;
      body.home = t.home;
      body.goneMs = null;
      puppets.rename(body.puppet, t.name);
      puppets.setState(body.puppet, t.state);
      puppets.setColor?.(body.puppet, t.color);
      puppets.setBusy?.(body.puppet, t.busy === true);
    }
    for (const [key, body] of this.bodies) {
      if (body.goneMs === null || nowMs - body.goneMs < grace) continue;
      this.bodies.delete(key);
      puppets.remove(body.puppet);
      this.record('removed', key, body, 'its agent stayed away for longer than the wait');
    }
    this.save(nowMs);
  }

  /** Who gets no body, as theirs was taken away: no longer those that left, and also those it was taken from before the page was loaded. */
  private keepAway(list: readonly Talkable[], here: ReadonlySet<string>): void {
    for (const key of this.dismissed) {
      if (here.has(key)) continue;
      this.back(key);
      this.dismissed.delete(key);
    }
    for (const key of this.homes.keys()) if (!here.has(key)) this.homes.delete(key);
    for (const t of list) {
      if (t.home === undefined) continue;
      this.homes.set(t.key, t.home);
      if (this.bodies.has(t.key) || this.dismissed.has(t.key) || !this.places.isAway?.(t.home)) continue;
      this.dismissed.add(t.key);
      debugEvent('body.away', { key: t.key, name: t.name, home: t.home, why: 'it was taken away on purpose before the page was loaded' });
    }
  }

  /**
   * A restarted bridge numbers its conversations anew, so a key may now be another's. A body goes to whoever has its
   * `home`; one that is in the way of that waits under no one's key.
   */
  private follow(list: readonly Talkable[]): void {
    const keys = new Map(list.flatMap((t) => (t.home ? [[t.home, t.key] as const] : [])));
    const moved: Array<[string, Body]> = [];
    for (const [key, body] of this.bodies) {
      const to = body.home === undefined ? undefined : keys.get(body.home);
      // Two can share a home (two agents of one name): each keeps its own, and they do not swap at every look.
      if (to === undefined || to === key || list.some((t) => t.key === key && t.home === body.home)) continue;
      this.record('moved', to, body, 'whoever has its home has another key now', { from: key });
      this.bodies.delete(key);
      moved.push([to, body]);
    }
    for (const [key, body] of moved) {
      const there = this.bodies.get(key);
      if (there) this.bodies.set(`gone:${there.puppet}`, { ...there, goneMs: there.goneMs ?? 0 });
      this.bodies.set(key, body);
    }
  }

  /** The player sits elsewhere than before: each body goes where it was left as seen from there. */
  private reseat(list: readonly Talkable[]): void {
    const seat = this.opts.seat?.() ?? 0;
    const before = this.seat;
    this.seat = seat;
    if (before === null || before === seat) return;
    this.saved.clear();
    for (const t of list) {
      const body = this.bodies.get(t.key);
      const place = t.home ? this.places.get(seat, t.home) : undefined;
      if (body && place) this.opts.puppets.setPose(body.puppet, place.pos, place.rot);
    }
  }

  private save(nowMs: number): void {
    const { puppets } = this.opts;
    if (nowMs - this.savedMs < PLACE_SAVE_MS) return;
    this.savedMs = nowMs;
    for (const body of this.bodies.values()) {
      const actor = body.home === undefined || body.goneMs !== null || puppets.gazing(body.puppet) ? null : puppets.get(body.puppet);
      if (!actor) continue;
      const now = JSON.stringify([actor.pos, actor.rot]);
      if (this.saved.get(body.home!) === now) continue;
      this.saved.set(body.home!, now);
      this.places.set(this.seat ?? 0, body.home!, { pos: actor.pos, rot: actor.rot });
    }
  }

  /** Every body as it is now, for the build that takes over in a live update. */
  snapshot(): BodyRecord[] {
    const records: BodyRecord[] = [];
    for (const [key, body] of this.bodies) {
      const actor = this.opts.puppets.get(body.puppet);
      if (actor) records.push({ key, puppet: body.puppet, name: body.name, pos: actor.pos, rot: actor.rot, ...(actor.color ? { color: actor.color } : {}) });
    }
    return records;
  }

  /**
   * Once, at the first look after a live update, when the friend can be told things: the puppets are as they were.
   * The bodies are put back; the friend's puppets are known again, which the friend tells only when they change. A
   * build from before any of this left its own puppets with the friend without a word: those are taken back by the
   * ids such a build gave them. That part can go once no such build is left to update.
   */
  private takeHanded(): void {
    const update = this.updated ? this.opts.update : undefined;
    this.updated = false;
    if (!update) return;
    const handed = (update.handed ?? {}) as { bodies?: unknown; theirs?: unknown };
    if (handed.bodies === undefined) for (let i = 1; i <= WORLD_MAX_ACTORS; i++) update.send({ type: 'world_actor_gone', id: `p${i}` });
    this.restore(handed.bodies);
    for (const actor of Array.isArray(handed.theirs) ? handed.theirs.slice(0, WORLD_MAX_ACTORS) : []) update.receive({ ...(actor as object), type: 'world_actor' });
  }

  /**
   * Puts the bodies back that the build before handed over, each with the id and in the place it had, so that
   * neither player sees them go and come. `records` is another build's: what is not a record is left out. Whether
   * their sessions are still there shows at the next `sync`, from which the wait counts.
   */
  restore(records: unknown): void {
    for (const raw of Array.isArray(records) ? records.slice(0, this.opts.max ?? MAX_BODIES) : []) {
      const r = raw as Partial<BodyRecord> | null;
      if (!r || typeof r.key !== 'string' || typeof r.puppet !== 'string' || typeof r.name !== 'string' || !numbers(r.pos, 3) || !numbers(r.rot, 4) || this.bodies.has(r.key)) continue;
      try {
        const { id } = this.opts.puppets.spawn({ id: r.puppet, name: r.name, pos: r.pos!, rot: r.rot!, agent: true, ...(typeof r.color === 'string' ? { color: r.color } : {}) });
        this.bodies.set(r.key, { puppet: id, name: r.name, goneMs: null });
        debugEvent('body.restored', { key: r.key, puppet: id, name: r.name, why: 'handed over by the build before' });
      } catch {
        // An id that is no id, or taken: that agent gets a new body at the next look.
      }
    }
    this.waited = true;
  }

  /** The agents were turned off: every body goes now. */
  clear(): void {
    this.takeHanded();
    for (const [key, body] of this.bodies) {
      this.opts.puppets.remove(body.puppet);
      this.record('removed', key, body, 'the agents are off, or their bridge refused the page');
    }
    this.bodies.clear();
    this.bodiless = [];
  }

  /** `at`: where, in place of where it was left; null for a free place. */
  private make(t: Talkable, at?: BodyPlace | null): Body | undefined {
    const { puppets } = this.opts;
    if (this.bodies.size >= (this.opts.max ?? MAX_BODIES) || puppets.list().length >= WORLD_MAX_ACTORS) return undefined;
    const left = at !== undefined ? at : ((t.home ? this.places.get(this.seat ?? 0, t.home) : undefined) ?? this.rooms.placeOf(t.key));
    // Where it was left, unless another puppet is there by now.
    const free = left && puppets.list().every((a) => Math.hypot(a.pos[0] - left.pos[0], a.pos[1] - left.pos[1], a.pos[2] - left.pos[2]) > 0.1);
    let spec: Parameters<BodyPuppets['spawn']>[0];
    if (left && free) spec = { name: t.name, pos: left.pos, rot: left.rot, agent: true, ...(t.color ? { color: t.color } : {}) };
    else {
      const around = this.opts.around();
      const pos = freeSpot(around);
      spec = { name: t.name, pos, look_at: [around.head[0], pos[1], around.head[2]], agent: true, ...(t.color ? { color: t.color } : {}) };
    }
    try {
      const { id } = puppets.spawn(spec);
      const body: Body = { puppet: id, name: t.name, goneMs: null, home: t.home };
      this.bodies.set(t.key, body);
      this.record('made', t.key, body, left && free ? 'new agent, where it was left' : 'new agent, at a free place');
      return body;
    } catch {
      return undefined;
    }
  }
}
