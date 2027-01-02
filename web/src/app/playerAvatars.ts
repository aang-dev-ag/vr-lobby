/**
 * The two players as heads and hands: this player's pose and face go to the friend thirty times a second, and the
 * friend's are drawn where they are. One of the page's features, in the shape of feature.ts as far as it has the
 * parts.
 */
import { Quaternion, Vector3, type Scene } from 'three';
import type { Session } from './feature.ts';
import type { WebRTCPeer } from '../net/webrtcPeer.ts';
import {
  AVATAR_FLAG_HAS_EYE_GAZE,
  AVATAR_FLAG_HAS_FACE,
  AVATAR_FLAG_HAS_HANDS,
  AVATAR_FLAG_SPEAKING,
  encodeEyeGazeDeg,
  packBlinkFlags,
  type WireHands,
} from '../protocol/packets.ts';
import { element } from '../ui/dom.ts';
import { PERSONAL_SPACE_M } from '../xr/comfort.ts';
import { handPoseToWire, type HandPose, type Handedness } from '../xr/hands.ts';
import { PoseJitterBuffer, avatarRegistry, createNeutralFaceFrame, remoteFace, type SpatialTemplate } from '../avatar/index.ts';

/** 30 Hz. */
const SEND_EVERY_MS = 33;
/** Hands freeze briefly on packet loss like the head does, and disappear once the peer is silent for this long. */
const HANDS_STAY_MS = 1000;
const FRIEND_COLOR = 0xa78bfa;

interface Hands {
  left: HandPose | null;
  right: HandPose | null;
}

export interface PlayerAvatarsDeps {
  session: Session;
  peer: () => WebRTCPeer | null;
  template: SpatialTemplate;
  /** The scene is made after this: it is asked for once the page runs. */
  stage: () => {
    readonly inVR: boolean;
    getSeatLocalHead(): { position: [number, number, number]; quaternion: [number, number, number, number] };
    getSeatLocalHands(): Hands;
  };
  voice: () => { readonly on: boolean; readonly friendMuted: boolean; readonly friendId: string; readonly engine: Parameters<typeof remoteFace.from>[1] };
  /** The player wants the friend not to be drawn where they stand in each other. */
  keepsSpace: () => boolean;
  /** A hand of the friend's, in the room; null while it is not there. */
  friendHand: (side: Handedness, pos: Vector3 | null, rot: Quaternion | null) => void;
}

export type PlayerAvatars = ReturnType<typeof createPlayerAvatars>;

/** `handedSeq`: the number of the next packet, from the build before this one. */
export function createPlayerAvatars(deps: PlayerAvatarsDeps, handedSeq = 0) {
  const { session, template } = deps;
  const levelMeter = element<HTMLDivElement>('rms-meter');
  const driverLabel = element<HTMLSpanElement>('driver-label');
  let shownLevel = -1;
  let shownDriver = '';

  const faceDriver = avatarRegistry.createFaceDriver();
  const friend = avatarRegistry.createRenderer(undefined, { displayName: session.friendName, accentColor: FRIEND_COLOR, isLocal: false });
  // Shown from the friend's first pose, and only while they can be reached.
  friend.object.visible = false;
  const buffer = new PoseJitterBuffer({ playoutDelayMs: 60, maxExtrapolateMs: 120 });

  let seq = handedSeq;
  let sentMs = 0;
  let receivedMs = 0;
  let face = createNeutralFaceFrame(0);
  let friendFace = createNeutralFaceFrame(0);
  /** Where the friend's head is drawn (room frame); null while they are not in the room. */
  let friendHead: ReturnType<SpatialTemplate['toWorldPose']> | null = null;
  const friendHands: Hands = { left: null, right: null };
  const handScratch: Record<Handedness, HandPose> = {
    left: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
    right: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
  };
  const scratchPos = new Vector3();
  const scratchRot = new Quaternion();
  const mouth = new Vector3();

  /** What the page shows of the player's own voice and face. */
  function showMeters(): void {
    const level = Math.round(face.rms * 100);
    if (level !== shownLevel) {
      shownLevel = level;
      levelMeter.style.width = `${level}%`;
    }
    if (faceDriver.mode !== shownDriver) {
      shownDriver = faceDriver.mode;
      driverLabel.textContent = `driver: ${faceDriver.mode}`;
    }
  }

  function placeFriendHand(side: Handedness, hand: HandPose | null, seat: number): void {
    if (!hand) {
      friendHands[side] = null;
      deps.friendHand(side, null, null);
      return;
    }
    const at = template.toWorldPose(seat, hand.wristPos, hand.wristQuat);
    const placed = handScratch[side];
    placed.wristPos[0] = at.position[0];
    placed.wristPos[1] = at.position[1];
    placed.wristPos[2] = at.position[2];
    placed.wristQuat[0] = at.quaternion[0];
    placed.wristQuat[1] = at.quaternion[1];
    placed.wristQuat[2] = at.quaternion[2];
    placed.wristQuat[3] = at.quaternion[3];
    placed.joints = hand.joints;
    friendHands[side] = placed;
    deps.friendHand(side, scratchPos.fromArray(at.position), scratchRot.fromArray(at.quaternion));
  }

  return {
    friend,
    /** The player's own voice, which their face is moved by. */
    follow: (stream: MediaStream, context: AudioContext) => faceDriver.attachAudioStream(stream, context),
    addTo: (scene: Scene): void => void scene.add(friend.object),
    receive(packet: Parameters<PoseJitterBuffer['pushPacket']>[0], atMs: number): void {
      receivedMs = atMs;
      buffer.pushPacket(packet, atMs);
    },

    /** The player's own face now. */
    watchFace(dtSec: number, nowMs: number): { readonly speaking: boolean } {
      face = faceDriver.update(dtSec * 1000, nowMs);
      if (!deps.stage().inVR) showMeters();
      return face;
    },

    /** The head and hands are sent relative to our seat, in exactly the frame the local view is rendered from. */
    send(nowMs: number): void {
      const peer = deps.peer();
      if (!peer || nowMs - sentMs < SEND_EVERY_MS) return;
      sentMs = nowMs;
      const head = deps.stage().getSeatLocalHead();
      const hands = deps.stage().getSeatLocalHands();
      const wireHands: WireHands = {};
      if (hands.left) wireHands.left = handPoseToWire(hands.left);
      if (hands.right) wireHands.right = handPoseToWire(hands.right);
      const hasHands = wireHands.left !== undefined || wireHands.right !== undefined;
      const flags =
        (face.hasFace ? AVATAR_FLAG_HAS_FACE : 0) |
        (face.hasEyeGaze ? AVATAR_FLAG_HAS_EYE_GAZE : 0) |
        (face.speaking && deps.voice().on ? AVATAR_FLAG_SPEAKING : 0) |
        (hasHands ? AVATAR_FLAG_HAS_HANDS : 0);
      peer.sendAvatarPacket({
        peerId: session.localPeerId,
        flags,
        seq: seq++ & 0xffff,
        mediaTsMs: Math.floor(nowMs) >>> 0,
        deltaPosMm: [
          Math.round(head.position[0] * 1000),
          Math.round(head.position[1] * 1000),
          Math.round(head.position[2] * 1000),
        ],
        deltaRotQuat: head.quaternion,
        eyeGaze: [encodeEyeGazeDeg(face.eyeGazeDeg[0]), encodeEyeGazeDeg(face.eyeGazeDeg[1])],
        blinkFlags: packBlinkFlags(face.leftBlink, face.rightBlink, face.openness),
        ...(face.hasFace ? { arkit52: face.arkit52 } : {}),
        ...(hasHands ? { hands: wireHands } : {}),
      });
    },

    /** Moves the friend to where they are by now. `linked`: one who is not in the room is not shown in it. */
    updateFriend(dtSec: number, linked: boolean): void {
      const seat = session.isHost ? 1 : 0;
      const voice = deps.voice();
      const sampled = linked ? buffer.sample(performance.now()) : null;
      // A friend whose page sends no face still has a mouth that moves, from their voice.
      if (sampled) friendFace = remoteFace.from(sampled.face, voice.engine, voice.friendId, dtSec);
      const hands = sampled !== null && performance.now() - receivedMs < HANDS_STAY_MS ? sampled.hands : null;
      placeFriendHand('left', hands?.left ?? null, seat);
      placeFriendHand('right', hands?.right ?? null, seat);
      const pose = template.toWorldPose(seat, sampled?.posMeters ?? [0, 0, 0], sampled?.rotQuat ?? [0, 0, 0, 1]);
      friendHead = sampled ? pose : null;
      friend.update(
        {
          pose,
          face: friendFace,
          displayName: session.friendName,
          muted: voice.friendMuted,
          isLocal: false,
          accentColor: FRIEND_COLOR,
          hands: friendHands,
        },
        dtSec,
      );
    },
    /** Drawn while they are in the room, and not where the player stands in them. */
    showFriend(from: { x: number; z: number }): void {
      const tooClose =
        friendHead !== null && Math.hypot(friendHead.position[0] - from.x, friendHead.position[2] - from.z) < PERSONAL_SPACE_M;
      friend.object.visible = friendHead !== null && !(tooClose && deps.keepsSpace());
    },
    /** Where the friend's voice comes from. */
    friendMouth(): Vector3 {
      friend.getMouthWorldPosition(mouth);
      return mouth;
    },
    get friendHead() {
      return friendHead;
    },
    friendHands,
    peerLeft: (): void => buffer.reset(),
    /** The page is looked at again: its meters are written anew. */
    redraw(): void {
      shownLevel = -1;
      shownDriver = '';
    },
    handOver: (): number => seq,
    dispose(): void {
      faceDriver.dispose();
      friend.dispose();
    },
  };
}
