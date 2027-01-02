/** Where the two players are in the room, in the frame that the built things are in, as agents and scripts are told. */
import type { HandPose } from '../xr/hands.ts';
import type { Session } from '../app/feature.ts';
import type { SpatialTemplate } from '../avatar/spatialTemplate.ts';
import { describePlayerAudioZone } from '../audio/zoneEval.ts';
import { agentPose, type AgentPose } from './puppets/puppetOps.ts';
import type { WorldEntity } from './types.ts';

interface Hands {
  left: HandPose | null;
  right: HandPose | null;
}

export interface PlayersInRoomDeps {
  session: Session;
  template: SpatialTemplate;
  stage: { getSeatLocalHead(): { position: [number, number, number]; quaternion: [number, number, number, number] }; getSeatLocalHands(): Hands };
  /** Where the friend is drawn; null while they are not in the room. */
  friend: () => { head: { position: readonly number[]; quaternion: readonly number[] }; hands: Partial<Hands> } | null;
  /** Where the friend's way into the room stands. */
  connection: () => unknown;
  puppets: () => unknown;
  /** Optional world entity reader so `world_get` and scripts include each player's active audio zone. */
  entities?: () => Iterable<WorldEntity>;
}

export type PlayersInRoom = ReturnType<typeof createPlayersInRoom>;

export function createPlayersInRoom({ session, template, stage, friend, connection, puppets, entities }: PlayersInRoomDeps) {
  /** From relative to a seat, as tracked and sent, to the room. */
  function seatToRoom(seat: number, pos: [number, number, number], rot: [number, number, number, number]): AgentPose {
    const pose = template.toWorldPose(seat, pos, rot);
    return agentPose(pose.position, pose.quaternion);
  }

  /** The player's own head. */
  function head(): AgentPose {
    const { position, quaternion } = stage.getSeatLocalHead();
    return seatToRoom(session.localPeerId, position, quaternion);
  }

  /**
   * Both players for the agent's `world_get`:
   * `{ local: Player, remote: Player | null }`, where `Player` is
   * `{ peer_id, name, head: Pose, hands: { left: Pose | null, right: Pose | null } }` and `Pose` is
   * `{ pos: [x, y, z], rot: [x, y, z, w] }` in the room frame. A hand (the wrist) is null while it is
   * not tracked, as always outside VR; `remote` is null until the friend's pose has arrived. `connection` says where
   * the friend's way into the room stands (diag/link.watch.ts: `summary`).
   */
  function describe() {
    const hands = stage.getSeatLocalHands();
    const own = (hand: HandPose | null): AgentPose | null => hand && seatToRoom(session.localPeerId, hand.wristPos, hand.wristQuat);
    const theirs = (hand: HandPose | null | undefined): AgentPose | null => (hand ? agentPose(hand.wristPos, hand.wristQuat) : null);
    const there = friend();
    const localHead = head();
    const all = entities ? [...entities()] : null;
    const toVec3 = (p: readonly number[]): [number, number, number] => [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
    const localZone = all ? describePlayerAudioZone(toVec3(localHead.pos), all) : undefined;
    const remoteZone = all && there ? describePlayerAudioZone(toVec3(there.head.position), all) : undefined;
    return {
      local: {
        peer_id: session.localPeerId,
        name: session.localName,
        head: localHead,
        hands: { left: own(hands.left), right: own(hands.right) },
        ...(localZone ? { audio_zone: localZone } : {}),
      },
      remote: there && {
        peer_id: session.remotePeerId,
        name: session.friendName,
        head: agentPose(there.head.position, there.head.quaternion),
        hands: { left: theirs(there.hands.left), right: theirs(there.hands.right) },
        ...(remoteZone ? { audio_zone: remoteZone } : {}),
      },
      // Whether the friend is in the room, on their way in or not there, and the last few things that happened to the connection.
      connection: connection(),
      // The puppets of both players: where their eyes are and where they look. `agent`: it is an agent's body.
      puppets: puppets(),
    };
  }

  return { seatToRoom, head, describe };
}
