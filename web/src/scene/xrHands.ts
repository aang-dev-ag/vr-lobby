import * as THREE from 'three';
import { applyRigToPoint, applyRigToQuat, type RigPose } from '../avatar/spatialTemplate.ts';
import { HAND_JOINTS_BYTES, HAND_JOINT_COUNT, type QuatTuple } from '../protocol/packets.ts';
import { HandVisual, jointsRelativeToWrist, type HandPose, type Handedness } from '../xr/hands.ts';
import type { SceneGizmos, SceneInteractable } from './types.ts';

const wristMatrixScratch = new THREE.Matrix4();
const wristQuatScratch = new THREE.Quaternion();

/** Extracts the wrist unit quaternion from the first 4x4 column-major transform in `fillPoses` output. */
export function wristQuatFromJointMatrices(matrices: Float32Array, out: QuatTuple): void {
  wristQuatScratch.setFromRotationMatrix(wristMatrixScratch.fromArray(matrices, 0)).normalize();
  out[0] = wristQuatScratch.x;
  out[1] = wristQuatScratch.y;
  out[2] = wristQuatScratch.z;
  out[3] = wristQuatScratch.w;
}

interface XRHandFrame {
  fillPoses?: (spaces: Iterable<XRSpace>, baseSpace: XRSpace, transforms: Float32Array) => boolean;
  getJointPose?: (joint: XRJointSpace, baseSpace: XRSpace) => XRJointPose | undefined;
}

/**
 * Local WebXR hand tracking poses, visuals, and zero-allocation scratch buffers.
 */
export class XRHands {
  readonly local: Record<Handedness, HandPose | null> = { left: null, right: null };
  readonly visuals: Record<Handedness, HandVisual>;
  private readonly jointMatrices = new Float32Array(16 * HAND_JOINT_COUNT);
  private readonly jointPositions = new Float32Array(3 * HAND_JOINT_COUNT);
  private readonly localJointScratch: Record<Handedness, Float32Array> = {
    left: new Float32Array(HAND_JOINTS_BYTES),
    right: new Float32Array(HAND_JOINTS_BYTES),
  };
  private readonly localHandScratch: Record<Handedness, HandPose> = {
    left: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
    right: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
  };
  private readonly tmpHandPos = new THREE.Vector3();
  private readonly tmpHandQuat = new THREE.Quaternion();

  constructor(xrRig: THREE.Group) {
    this.visuals = { left: new HandVisual(0x7dd3fc), right: new HandVisual(0x7dd3fc) };
    xrRig.add(this.visuals.left.object, this.visuals.right.object);
  }

  get modes(): Record<Handedness, 'skeleton' | 'controller' | 'hidden'> {
    return { left: this.visuals.left.mode, right: this.visuals.right.mode };
  }

  /** Reads `handSource` for `side`, updates its rendered visual, and returns the pose (or null). */
  updateSide(
    frame: XRFrame,
    handSource: XRInputSource | null,
    refSpace: XRReferenceSpace,
    side: Handedness,
  ): HandPose | null {
    const hand = handSource ? this.readHand(frame, handSource, refSpace, side) : null;
    this.local[side] = hand;
    if (hand) this.visuals[side].setPose(hand);
    else this.visuals[side].hide();
    return hand;
  }

  /** Where the hand is, for what can be taken or touched. */
  placeHand(
    side: Handedness,
    hand: HandPose | null,
    bare: boolean,
    xrRig: THREE.Group,
    gizmos: SceneGizmos | null,
    interactable: SceneInteractable | null,
  ): void {
    if (!hand) {
      interactable?.setLocalHand(side, null, null);
      gizmos?.setLocalHand(side, null, bare, null);
      return;
    }
    const at = this.tmpHandPos
      .set(hand.wristPos[0], hand.wristPos[1], hand.wristPos[2])
      .applyMatrix4(xrRig.matrixWorld);
    const turn = this.tmpHandQuat
      .set(hand.wristQuat[0], hand.wristQuat[1], hand.wristQuat[2], hand.wristQuat[3])
      .premultiply(xrRig.quaternion);
    gizmos?.setLocalHand(side, at, bare, turn);
    interactable?.setLocalHand(side, at, turn);
  }

  /** Tracked hands relative to the local seat anchor (null when not tracked / not in VR). */
  getSeatLocal(rigPose: RigPose): Record<Handedness, HandPose | null> {
    const convert = (hand: HandPose | null): HandPose | null =>
      hand && {
        wristPos: applyRigToPoint(rigPose, hand.wristPos),
        wristQuat: applyRigToQuat(rigPose, hand.wristQuat),
        joints: hand.joints,
      };
    return { left: convert(this.local.left), right: convert(this.local.right) };
  }

  clear(side: Handedness): void {
    this.local[side] = null;
    this.visuals[side].hide();
  }

  dispose(): void {
    this.visuals.left.dispose();
    this.visuals.right.dispose();
  }

  private readHand(
    frame: XRFrame,
    source: XRInputSource,
    refSpace: XRReferenceSpace,
    side: Handedness,
  ): HandPose | null {
    const out = this.localHandScratch[side];
    const handFrame = frame as unknown as XRHandFrame;
    if (source.hand) {
      const fromFill = Boolean(
        handFrame.fillPoses && source.hand.size === HAND_JOINT_COUNT && source.hand.keys().next().value === 'wrist',
      );
      const wristSpace = fromFill || !handFrame.getJointPose ? undefined : source.hand.get('wrist');
      const wrist = wristSpace ? handFrame.getJointPose?.(wristSpace, refSpace) : undefined;
      if ((fromFill || wrist) && this.readJointPositions(handFrame, source.hand, refSpace)) {
        out.wristPos[0] = this.jointPositions[0];
        out.wristPos[1] = this.jointPositions[1];
        out.wristPos[2] = this.jointPositions[2];
        if (fromFill) wristQuatFromJointMatrices(this.jointMatrices, out.wristQuat);
        else {
          const o = wrist!.transform.orientation;
          out.wristQuat[0] = o.x;
          out.wristQuat[1] = o.y;
          out.wristQuat[2] = o.z;
          out.wristQuat[3] = o.w;
        }
        out.joints = jointsRelativeToWrist(this.jointPositions, out.wristQuat, this.localJointScratch[side]);
        return out;
      }
    }
    // Controller (or a hand whose skeleton is momentarily untracked): grip pose only.
    const space = source.gripSpace ?? (source.hand ? undefined : source.targetRaySpace);
    const pose = space ? frame.getPose(space, refSpace) : undefined;
    if (!pose) return null;
    const p = pose.transform.position;
    const o = pose.transform.orientation;
    out.wristPos[0] = p.x;
    out.wristPos[1] = p.y;
    out.wristPos[2] = p.z;
    out.wristQuat[0] = o.x;
    out.wristQuat[1] = o.y;
    out.wristQuat[2] = o.z;
    out.wristQuat[3] = o.w;
    out.joints = null;
    return out;
  }

  private readJointPositions(frame: XRHandFrame, hand: XRHand, refSpace: XRReferenceSpace): boolean {
    if (hand.size !== HAND_JOINT_COUNT) return false;
    if (frame.fillPoses) {
      if (!frame.fillPoses(hand.values(), refSpace, this.jointMatrices)) return false;
      for (let j = 0; j < HAND_JOINT_COUNT; j++) {
        this.jointPositions[j * 3] = this.jointMatrices[j * 16 + 12];
        this.jointPositions[j * 3 + 1] = this.jointMatrices[j * 16 + 13];
        this.jointPositions[j * 3 + 2] = this.jointMatrices[j * 16 + 14];
      }
      return true;
    }
    let j = 0;
    for (const space of hand.values()) {
      const pose = frame.getJointPose?.(space, refSpace);
      if (!pose) return false;
      this.jointPositions[j * 3] = pose.transform.position.x;
      this.jointPositions[j * 3 + 1] = pose.transform.position.y;
      this.jointPositions[j * 3 + 2] = pose.transform.position.z;
      j++;
    }
    return true;
  }
}
