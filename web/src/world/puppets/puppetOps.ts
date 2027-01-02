/**
 * What agents and rule scripts (world/rules/scriptSet.ts) do with puppets. `act` is the scripts' way in; `ops` is
 * the agents' ops by name (agents/agentLink.ts `PageOps`). Both ways end in `Puppets`, and a new ability belongs in
 * both. The player's Body button is apart (agents/body/agentWindows.ts).
 */
import { HAND_REACH_M, shoulders, type Puppets, type PuppetSpec } from './puppets.ts';
import type { AgentBodies } from '../../agents/body/agentBodies.ts';
import type { PuppetOp } from '../rules/scriptSet.ts';
import { puppetVoiceFields } from './puppetSpeech.ts';
import { facing, radiusOf, sight, type SensedThing, type SenseQuestion, type Senses, type Sight } from './senses.ts';
import { WorldError, type PuppetVoice, type WorldActor } from '../types.ts';

/** A player's pose as the agent sees it: room frame, metres, +Y up, `rot` as `[x, y, z, w]`. */
export interface AgentPose {
  pos: number[];
  rot: number[];
}

/** To the millimetre: these numbers are read by a language model. */
export function agentPose(pos: readonly number[], rot: readonly number[]): AgentPose {
  const round = (v: number): number => Math.round(v * 1000) / 1000;
  return { pos: pos.map(round), rot: rot.map(round) };
}

export interface PuppetActionsOptions {
  puppets: Puppets;
  bodies: Pick<AgentBodies, 'dismiss'>;
  /** The body of the agent an op comes from, if it has one. */
  bodyOf: (args: Record<string, unknown>) => string | undefined;
  /** Who is in the room, as an agent is told: `local`, and `remote` or null. */
  players: () => unknown;
  /** Where an entity is, for looking and throwing at it. */
  entity: (id: string) => { pos: readonly number[] } | null | undefined;
  /** What puppets perceive (world/puppets/senses.ts), the things there are to perceive, and how hard they fall. */
  senses: Pick<Senses, 'ready' | 'things'>;
  things: () => Iterable<SensedThing>;
  gravity: () => number;
  /** What that puppet's voice is doing: this side's (`own`) or the friend's (world/puppets/puppetSpeech.ts). Without it, every puppet is silent. */
  voiceOf?: (id: string, own: boolean) => PuppetVoice;
}

export function createPuppetActions({ puppets, bodies, bodyOf, players: describePlayers, entity: entityOf, senses, things, gravity, voiceOf }: PuppetActionsOptions) {
  /** The puppet an op is about: the one it names, or else its agent's own body. */
  function puppetOf(args: Record<string, unknown>, named: unknown = args.id): string {
    if (typeof named === 'string') return named;
    const body = bodyOf(args);
    if (body === undefined) {
      throw new WorldError('unavailable', 'you have no body in the room, and named no puppet: give the id of one (puppet_list) or make one with puppet_spawn. The room gives every agent a body by itself; yours is missing because there are too many puppets, or because you only just joined');
    }
    return body;
  }

  /** What a puppet of this side perceives: things, players and puppets, each with how far and how far to the side. */
  async function sensePuppet(id: string, question: SenseQuestion): Promise<Record<string, unknown>> {
    if (!puppets.has(id)) throw new WorldError('not_found', `there is no puppet "${id}" of this player's`);
    const radius = radiusOf(question);
    await senses.ready();
    const actor = puppets.get(id);
    if (!actor) throw new WorldError('not_found', `the puppet "${id}" was removed`);
    const holding = puppets.holding(id);
    const face = facing(actor.rot);
    const players = describePlayers() as { local: { name: string; head: AgentPose }; remote: { name: string; head: AgentPose } | null };
    const from = (pos: readonly number[]): Sight => sight(actor.pos, face, pos);
    return {
      id,
      ...agentPose(actor.pos, actor.rot),
      facing: agentPose(face, []).pos,
      ...(Object.keys(holding).length > 0 ? { holding } : {}),
      ...senses.things(
        { pos: actor.pos, rot: actor.rot, shoulders: shoulders(actor.pos), reach: HAND_REACH_M, holding: Object.values(holding), things: things(), gravity: gravity() },
        question,
      ),
      players: [
        { player: 'mine', name: players.local.name, pos: players.local.head.pos, ...from(players.local.head.pos) },
        ...(players.remote ? [{ player: 'friend', name: players.remote.name, pos: players.remote.head.pos, ...from(players.remote.head.pos) }] : []),
      ],
      puppets: puppets
        .shown()
        .filter(({ actor: other, own }) => !(own && other.id === id))
        .map(({ actor: other, own }) => ({ id: other.id, name: other.name, owner: own ? 'mine' : 'friend', pos: agentPose(other.pos, []).pos, ...(other.agent ? { agent: true } : {}), ...from(other.pos) }))
        .filter((other) => other.dist <= radius)
        .sort((a, b) => a.dist - b.dist),
    };
  }

  function describePuppet(actor: WorldActor): Record<string, unknown> {
    const holding = puppets.holding(actor.id);
    return {
      id: actor.id,
      name: actor.name,
      ...agentPose(actor.pos, actor.rot),
      state: actor.state,
      ...puppetVoiceFields(voiceOf?.(actor.id, true) ?? 'silent'),
      ...(actor.agent ? { agent: true } : {}),
      ...(Object.keys(holding).length > 0 ? { holding } : {}),
      ...(puppets.catchOf(actor.id) ? { catches: puppets.catchOf(actor.id) } : {}),
    };
  }

  /**
   * The puppets of both players, as `world_get` and rule scripts have them under `players.puppets`: where their eyes
   * are and where they look, whose they are, and whether they are speaking. `agent`: it is an agent's body.
   */
  function describeShown(peers: { local: number; remote: number }): Array<Record<string, unknown>> {
    return puppets.shown().map(({ actor, own }) => ({
      id: actor.id,
      name: actor.name,
      peer_id: own ? peers.local : peers.remote,
      head: agentPose(actor.pos, actor.rot),
      state: actor.state,
      ...puppetVoiceFields(voiceOf?.(actor.id, own) ?? 'silent'),
      ...(actor.agent ? { agent: true } : {}),
      ...(own && Object.keys(puppets.holding(actor.id)).length > 0 ? { holding: puppets.holding(actor.id) } : {}),
    }));
  }

  /** Where a puppet is to look: a point, an entity, or a player's head. */
  function lookTarget(args: Record<string, unknown>): unknown {
    if (typeof args.entity === 'string') {
      const entity = entityOf(args.entity);
      if (!entity) throw new WorldError('not_found', `there is no entity "${args.entity}"`);
      return entity.pos;
    }
    if (args.player === 'mine' || args.player === 'friend') {
      const players = describePlayers() as { local: { head: AgentPose }; remote: { head: AgentPose } | null };
      const head = args.player === 'mine' ? players.local.head : players.remote?.head;
      if (!head) throw new WorldError('unavailable', 'the friend is not in the room');
      return head.pos;
    }
    return args.at;
  }

  function removePuppet(id: unknown): { removed: string } {
    const actor = typeof id === 'string' ? puppets.get(id) : null;
    if (!actor) throw new WorldError('not_found', `there is no puppet ${JSON.stringify(id)} of this player's`);
    // An agent's body too: it stays away until the player asks for it with the Body button.
    bodies.dismiss(actor.id);
    puppets.remove(actor.id);
    return { removed: actor.id };
  }

  /** What a new puppet faces when nobody says: this side's player, level. Unturned it would have its back to them. */
  function playerFrom(pos: unknown): { look_at?: unknown } {
    const head = (describePlayers() as { local: { head: AgentPose } } | null)?.local.head.pos;
    return head && Array.isArray(pos) ? { look_at: [head[0], pos[1], head[2]] } : {};
  }

  const puppetSpec = (args: Record<string, unknown>): PuppetSpec => ({
    ...(args.id === undefined ? {} : { id: args.id as string }),
    ...(typeof args.name === 'string' ? { name: args.name } : {}),
    pos: args.pos,
    ...(args.look_at === undefined ? playerFrom(args.pos) : { look_at: args.look_at }),
    ...(typeof args.color === 'string' ? { color: args.color } : {}),
  });

  /** The same for a rule script, which names the puppet every time and does not wait for a move. */
  function act(op: PuppetOp, args: Record<string, unknown>): unknown {
    const id = String(args.id);
    switch (op) {
      case 'puppet_spawn':
        return describePuppet(puppets.spawn(puppetSpec(args)));
      case 'puppet_move':
        void puppets.moveTo(id, args.pos, args.speed ?? undefined);
        return true;
      case 'puppet_look':
        return describePuppet(puppets.lookAt(id, args.at));
      case 'puppet_pose':
        return describePuppet(puppets.setPose(id, args.pos, args.rot ?? undefined));
      case 'puppet_remove':
        return removePuppet(args.id).removed;
      case 'puppet_grab':
        return puppets.grab(id, args.entity, args.hand);
      case 'puppet_release':
        return puppets.release(id, args.hand, args.at);
      case 'puppet_throw':
        return puppets.throwAt(id, args.at, args.hand, args.speed ?? undefined);
      case 'puppet_reach':
        return describePuppet(puppets.reach(id, args.at, args.hand));
      case 'puppet_catch':
        return puppets.setCatch(id, args.order === null ? null : (args.order as Record<string, unknown>));
      case 'puppet_sense':
        return sensePuppet(id, (args.question ?? {}) as SenseQuestion);
    }
  }

  /** What an agent does with puppets, by the name of the op (agents/agentLink.ts `PageOps`). */
  const ops: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    puppet_list: async (args) => ({ puppets: puppets.list().map(describePuppet), yours: bodyOf(args) ?? null }),
    puppet_spawn: async (args) => ({ puppet: describePuppet(puppets.spawn(puppetSpec(args))) }),
    puppet_move: async (args) => {
      const id = puppetOf(args);
      const moved = await puppets.moveTo(id, args.pos, args.speed ?? undefined);
      return { id, ...moved, pos: agentPose(moved.pos, []).pos };
    },
    puppet_look: async (args) => ({ puppet: describePuppet(puppets.lookAt(puppetOf(args), lookTarget(args))) }),
    puppet_remove: async (args) => removePuppet(args.id),
    puppet_grab: async (args) => {
      const id = puppetOf(args);
      return { id, ...(await puppets.grab(id, args.entity, args.hand)) };
    },
    puppet_release: async (args) => {
      const id = puppetOf(args);
      return { id, ...(await puppets.release(id, args.hand, args.at)) };
    },
    puppet_throw: async (args) => {
      const id = puppetOf(args);
      const thrown = puppets.throwAt(id, lookTarget(args), args.hand, args.speed ?? undefined);
      return { id, ...thrown, velocity: agentPose(thrown.velocity, []).pos };
    },
    puppet_reach: async (args) => ({ puppet: describePuppet(puppets.reach(puppetOf(args), args.at, args.hand)) }),
    puppet_sense: async (args) => sensePuppet(puppetOf(args), args),
    puppet_catch: async (args) => {
      const id = puppetOf(args);
      return { id, catches: puppets.setCatch(id, args.stop === true ? null : args) };
    },
  };

  return { act, ops, puppetOf, puppetSpec, describePuppet, describeShown, lookTarget, removePuppet, sensePuppet };
}
