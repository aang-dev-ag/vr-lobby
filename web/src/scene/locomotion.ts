/**
 * Getting around in VR by the sticks, as the player's comfort settings have it: snap or smooth turning,
 * walking or teleporting, and the vignette and blink that go with them.
 */
import * as THREE from 'three';
import { moveRig, turnRigAround, applyRigToPoint, yawFromQuat, type RigPose } from '../avatar/spatialTemplate.ts';
import { DEFAULT_COMFORT, MOVE_SPEED_MPS, TURN_SPEED_RAD_PER_SEC, VIGNETTE_STRENGTH, type ComfortSettings } from '../xr/comfort.ts';
import type { ComfortFx } from './comfortFx.ts';

const SNAP_TURN_ARM = 0.6;
const SNAP_TURN_REARM = 0.3;
/** With teleport: the stick pushed this far forward aims, and let back below the other goes there. */
const TELEPORT_AIM = 0.6;
const TELEPORT_GO = 0.3;

export interface LocomotionInput {
  rig: RigPose;
  /** The head, in the rig's frame. */
  headPos: THREE.Vector3;
  headQuat: THREE.Quaternion;
  /** The rig in the world, and which way the player's seat faces. */
  rigMatrix: THREE.Matrix4;
  seatYaw: number;
  /** The walking stick, and the other one's sideways push. */
  moveX: number;
  moveY: number;
  turnX: number;
  /**
   * The hand of the walking stick: its ray in the world, its heading in the rig's frame, and whether it
   * is free to point with. Null while it has no ray.
   */
  hand: { origin: THREE.Vector3; direction: THREE.Vector3; yaw: number; free: boolean } | null;
  dtSec: number;
}

export class Locomotion {
  /** The vignette and blink go in here, around the head (the rig's frame). */
  readonly veil = new THREE.Group();
  /** The teleport arc goes in here, in world space. */
  readonly aim = new THREE.Group();
  private current: ComfortSettings = { ...DEFAULT_COMFORT };
  /** What draws them; only fetched once a setting that shows something is chosen. */
  private fx: ComfortFx | null = null;
  private loading = false;
  private disposed = false;
  private snapArmed = true;
  private aiming = false;
  private target: THREE.Vector3 | null = null;
  private readonly head = new THREE.Vector3();

  get settings(): ComfortSettings {
    return this.current;
  }

  set settings(next: ComfortSettings) {
    this.current = next;
    const shows = next.vignette !== 'off' || next.blink === 'on' || next.move === 'teleport';
    if (!shows || this.fx || this.loading) return;
    this.loading = true;
    void import('./comfortFx.ts')
      .then(({ ComfortFx: Fx }) => {
        if (this.disposed) return;
        this.fx = new Fx();
        this.veil.add(this.fx.veil);
        this.aim.add(this.fx.aim);
      })
      .catch((err: unknown) => console.warn('[vr-lobby] Could not load the comfort graphics:', err))
      .finally(() => (this.loading = false));
  }

  /** Where the rig goes this frame; null when it stays. */
  update(input: LocomotionInput): RigPose | null {
    const jumped = this.teleport(input);
    const walked = this.walk({ ...input, rig: jumped ?? input.rig });
    this.veil.position.copy(input.headPos);
    this.veil.quaternion.copy(input.headQuat);
    this.fx?.update(input.dtSec, walked.smooth ? VIGNETTE_STRENGTH[this.settings.vignette] : 0);
    return walked.rig ?? jumped;
  }

  /** Drops an aim and whatever is on the eyes (VR ended). */
  reset(): void {
    this.aiming = false;
    this.target = null;
    this.fx?.clear();
  }

  /** Aims while the walking stick is pushed forward, and goes there when it is let back. */
  private teleport({ rig, headPos, rigMatrix, seatYaw, moveY, hand }: LocomotionInput): RigPose | null {
    const free = this.settings.move === 'teleport' && hand?.free === true;
    if (hand && free && (-moveY > TELEPORT_AIM || (this.aiming && -moveY > TELEPORT_GO))) {
      this.aiming = true;
      this.target = this.fx?.showAim(hand.origin, hand.direction) ?? null;
      return null;
    }
    const target = free ? this.target : null;
    this.aiming = false;
    this.target = null;
    this.fx?.hideAim();
    if (!target) return null;
    // The head, not the play space's origin, ends up over the spot.
    const head = this.head.copy(headPos).applyMatrix4(rigMatrix);
    const dx = target.x - head.x;
    const dz = target.z - head.z;
    if (this.settings.blink === 'on') this.fx?.blinkNow();
    return moveRig(rig, [Math.cos(seatYaw) * dx - Math.sin(seatYaw) * dz, 0, Math.sin(seatYaw) * dx + Math.cos(seatYaw) * dz]);
  }

  /** Turns and walks; `smooth` while the player is carried along, not jumped. */
  private walk({ rig, headPos, headQuat, moveX, moveY, turnX, hand, dtSec }: LocomotionInput): { rig: RigPose | null; smooth: boolean } {
    let next = rig;
    let smooth = false;
    const { turn, move, direction, snapDeg, turnSpeed, moveSpeed, blink } = this.settings;
    const turnBy = (angleRad: number): void => {
      next = turnRigAround(next, applyRigToPoint(next, [headPos.x, headPos.y, headPos.z]), angleRad);
    };

    // Pushing the stick right turns the player right (clockwise seen from above = negative yaw).
    if (Math.abs(turnX) > SNAP_TURN_ARM && this.snapArmed) {
      this.snapArmed = false;
      if (turn === 'snap') {
        turnBy((-Math.sign(turnX) * Number(snapDeg) * Math.PI) / 180);
        if (blink === 'on') this.fx?.blinkNow();
      }
    } else if (Math.abs(turnX) < SNAP_TURN_REARM) {
      this.snapArmed = true;
    }
    if (turn === 'smooth' && turnX !== 0) {
      turnBy(-turnX * TURN_SPEED_RAD_PER_SEC[turnSpeed] * dtSec);
      smooth = true;
    }

    if (move === 'smooth' && (moveX !== 0 || moveY !== 0)) {
      const pointing = direction === 'hand' && hand ? hand.yaw : null;
      const yaw = next.yawRad + (pointing ?? yawFromQuat([headQuat.x, headQuat.y, headQuat.z, headQuat.w]));
      const step = MOVE_SPEED_MPS[moveSpeed] * dtSec;
      // Stick forward is -Y; move along where the head or hand points, projected onto the floor.
      const fwd = -Math.max(-1, Math.min(1, moveY)) * step;
      const strafe = Math.max(-1, Math.min(1, moveX)) * step;
      next = moveRig(next, [
        -Math.sin(yaw) * fwd + Math.cos(yaw) * strafe,
        0,
        -Math.cos(yaw) * fwd - Math.sin(yaw) * strafe,
      ]);
      smooth = true;
    }

    return { rig: next === rig ? null : next, smooth };
  }

  dispose(): void {
    this.disposed = true;
    this.fx?.dispose();
  }
}
