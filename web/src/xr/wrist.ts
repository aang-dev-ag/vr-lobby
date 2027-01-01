/**
 * What the menus worn on the wrists have in common: the face a ray presses (ui/flatPanel.ts), and opening
 * above a hand when its back is turned to the face. Everything is in the play-space rig's frame (the raw
 * WebXR tracking frame), so walking and snap-turning carry the menus along.
 */
import * as THREE from 'three';
import { FlatPanel, type Aim, type Grip } from '../ui/flatPanel.ts';
import { LAYERS } from '../ui/layers.ts';
import type { HandPose, Handedness } from './hands.ts';

/** Width of a wrist menu in the room, in metres. */
export const PANEL_W = 0.3;

/**
 * Cosine between "out of the back of the hand" and "towards the face" at which a menu opens /
 * closes. Where the player looks plays no part.
 */
const OPEN_FACING = 0.8;
const CLOSE_FACING = 0.65;
/**
 * How straight up (cosine) the back of the hand may point. Seen from above, a hand lying palm down on
 * a lap or pointing ahead also has its back to the face, but nobody turned it there.
 */
const OPEN_MAX_UP = 0.9;
const CLOSE_MAX_UP = 0.97;
/** A menu's lower edge floats this far above the hand. */
const PANEL_CLEARANCE = 0.07;
const OPEN_DWELL_SEC = 0.18;
const FOLLOW_RATE = 14;

/**
 * Direction the back of the hand faces, in the hand's own frame. A tracked wrist joint has +Y out of the
 * back of the hand; a controller grip has +X out of the left palm and into the right one.
 */
export function backOfHand(side: Handedness, hasJoints: boolean, out: THREE.Vector3): THREE.Vector3 {
  return hasJoints ? out.set(0, 1, 0) : out.set(side === 'left' ? -1 : 1, 0, 0);
}

/** Forearm direction (hand towards elbow) in the hand's own frame. */
function forearm(hasJoints: boolean, out: THREE.Vector3): THREE.Vector3 {
  return hasJoints ? out.set(0, 0, 1) : out.set(0, 0.82, 0.57);
}

const toHead = new THREE.Vector3();
const back = new THREE.Vector3();
const wrist = new THREE.Quaternion();

/**
 * Whether the back of the hand is turned to the face, wherever the player is looking. An open menu
 * tolerates more, so it does not flicker at the edge. Poses are in the tracking frame (+Y up).
 */
export function backTurnedToFace(
  side: Handedness,
  hand: Readonly<HandPose>,
  headPos: Readonly<THREE.Vector3>,
  menuOpen = false,
): boolean {
  toHead.set(headPos.x - hand.wristPos[0], headPos.y - hand.wristPos[1], headPos.z - hand.wristPos[2]).normalize();
  wrist.set(hand.wristQuat[0], hand.wristQuat[1], hand.wristQuat[2], hand.wristQuat[3]);
  backOfHand(side, hand.joints !== null, back).applyQuaternion(wrist);
  return (
    back.dot(toHead) > (menuOpen ? CLOSE_FACING : OPEN_FACING) && back.y < (menuOpen ? CLOSE_MAX_UP : OPEN_MAX_UP)
  );
}

export interface FaceOptions<Part extends string> {
  /** The canvas in pixels. */
  size: { w: number; h: number };
  at: (x: number, y: number) => Part | null;
  does: (part: Part) => void;
  /** What a press on `part` is instead of a button: it acts as the trigger goes down. */
  grabs?: (part: Part, at: Aim) => Grip<Part> | null;
  /** Lit by the GPU: the one worn on a wrist. */
  worn: boolean;
}

/** What a ray or a mouse does to a wrist menu's canvas: the one pointer behaviour of flat panels. */
export class Face<Part extends string> extends FlatPanel<Part> {
  constructor(private readonly options: FaceOptions<Part>) {
    // Over the captions and notices, which are drawn through everything: the menu is nearer to the eye and has
    // to stay readable in front of them. Only the worn one is lit by the GPU.
    const { w, h } = options.size;
    super({ layer: LAYERS.menu, alphaTest: 0, ...(options.worn ? { hoverCanvasSize: [w, h] } : {}) });
    this.surface.resize(PANEL_W, (PANEL_W * h) / w);
  }

  get mesh(): THREE.Mesh {
    return this.surface.mesh;
  }

  get target(): Part | null {
    return this.over;
  }

  /** Lets go without doing anything. */
  cancel(): void {
    this.dropPress();
    this.release();
  }

  paint(key: string, draw: (ctx: CanvasRenderingContext2D) => void): boolean {
    return this.surface.paint(key, this.options.size.w, this.options.size.h, draw);
  }

  patch(key: string, rect: { x: number; y: number; w: number; h: number }, draw: (ctx: CanvasRenderingContext2D) => void): boolean {
    return this.surface.patch(key, rect, draw);
  }

  light(rect: { x: number; y: number; w: number; h: number } | null, radius?: number): void {
    this.surface.light(rect, radius, 6);
  }

  protected canvasSize(): { w: number; h: number } {
    return this.options.size;
  }

  protected partAt(x: number, y: number): Part | null {
    return this.options.at(x, y);
  }

  protected activate(part: Part): void {
    this.options.does(part);
  }

  protected override grab(part: Part, at: Aim): Grip<Part> | null {
    const grip = this.options.grabs?.(part, at) ?? null;
    if (grip) this.dropPress();
    return grip;
  }
}

/** Opens `panel` above one hand and keeps it there; the ring on that wrist shows where it opens. */
export class WristAnchor {
  readonly band: THREE.Mesh;
  private dwell = 0;
  private isOpen = false;
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly rise: number;

  constructor(
    readonly side: Handedness,
    private readonly panel: THREE.Object3D,
    heightM: number,
    color: number,
  ) {
    this.rise = PANEL_CLEARANCE + heightM / 2;
    this.band = new THREE.Mesh(new THREE.TorusGeometry(0.031, 0.0035, 8, 32), new THREE.MeshBasicMaterial({ color, toneMapped: false }));
    this.band.visible = false;
  }

  get open(): boolean {
    return this.isOpen;
  }

  /** `busy` hands (holding a cartridge, dragging on a screen) never open a menu. True while it is open. */
  update(dtSec: number, hand: HandPose | null, headPos: THREE.Vector3, busy: boolean): boolean {
    this.placeBand(hand);
    const turned = hand !== null && !busy && backTurnedToFace(this.side, hand, headPos, this.isOpen);
    if (!turned) {
      this.close();
      return false;
    }
    if (!this.isOpen) {
      this.dwell += dtSec;
      if (this.dwell < OPEN_DWELL_SEC) return false;
      this.isOpen = true;
      this.dwell = 0;
      this.follow(hand, headPos, 1);
    }
    this.follow(hand, headPos, 1 - Math.exp(-FOLLOW_RATE * dtSec));
    return true;
  }

  close(): void {
    this.isOpen = false;
    this.dwell = 0;
  }

  /** Closes and takes the ring off (hands no longer tracked, VR ended). */
  hide(): void {
    this.close();
    this.band.visible = false;
  }

  dispose(): void {
    this.band.geometry.dispose();
    (this.band.material as THREE.Material).dispose();
  }

  private placeBand(hand: HandPose | null): void {
    const band = this.band;
    band.visible = hand !== null;
    if (!hand) return;
    const skeleton = hand.joints !== null;
    this.tmpQuat.set(hand.wristQuat[0], hand.wristQuat[1], hand.wristQuat[2], hand.wristQuat[3]);
    forearm(skeleton, this.tmpDir).normalize().applyQuaternion(this.tmpQuat);
    // The torus lies in its own XY plane, so its axis (+Z) goes along the forearm.
    band.quaternion.setFromUnitVectors(this.tmpPos.set(0, 0, 1), this.tmpDir);
    band.position
      .set(hand.wristPos[0], hand.wristPos[1], hand.wristPos[2])
      .addScaledVector(this.tmpDir, skeleton ? 0.02 : 0.075);
  }

  /** Floats the panel above the hand, turned to the head; `t` = 1 snaps, less eases. */
  private follow(hand: HandPose, headPos: THREE.Vector3, t: number): void {
    this.tmpPos.set(hand.wristPos[0], hand.wristPos[1] + this.rise, hand.wristPos[2]);
    const panel = this.panel;
    panel.position.lerp(this.tmpPos, t);
    // Object3D.lookAt works in world space; this frame is the rig's, so build the turn by hand.
    this.tmpMat.lookAt(headPos, panel.position, panel.up);
    panel.quaternion.setFromRotationMatrix(this.tmpMat);
  }
}
