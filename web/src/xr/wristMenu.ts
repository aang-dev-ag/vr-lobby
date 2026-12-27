import * as THREE from 'three';
import { BACKDROPS } from '../scene/backdrops.ts';
import type { HandPose, Handedness } from './hands.ts';

const PANEL_W = 0.3;
const PANEL_H = 0.2;
const CANVAS_W = 960;
const CANVAS_H = 640;

const COLUMNS = 4;
const ROWS = 2;
const HEADER_PX = 92;
const MARGIN_PX = 24;
const GAP_PX = 16;
const TILE_W = (CANVAS_W - 2 * MARGIN_PX - (COLUMNS - 1) * GAP_PX) / COLUMNS;
const TILE_H = (CANVAS_H - HEADER_PX - MARGIN_PX - (ROWS - 1) * GAP_PX) / ROWS;
const LABEL_PX = 74;

/**
 * Cosine between "out of the back of the hand" and "towards the face" at which the menu opens /
 * closes. A hand held flat, palm down, to point at something scores about 0.65 and must not open it.
 */
const OPEN_FACING = 0.8;
const CLOSE_FACING = 0.65;
/** Cosine between the view direction and the direction to the hand and its menu. */
const OPEN_LOOK = 0.9;
const CLOSE_LOOK = 0.8;
/** The menu floats this far above the hand; looking at either counts as looking at the hand. */
const PANEL_RISE = 0.17;
const OPEN_DWELL_SEC = 0.18;
const FOLLOW_RATE = 14;

/** Pixel rectangle of a tile on the menu's canvas. */
export function tileRect(index: number): { x: number; y: number; w: number; h: number } {
  const col = index % COLUMNS;
  const row = Math.floor(index / COLUMNS);
  return {
    x: MARGIN_PX + col * (TILE_W + GAP_PX),
    y: HEADER_PX + row * (TILE_H + GAP_PX),
    w: TILE_W,
    h: TILE_H,
  };
}

/** Which of `count` tiles is at `u`,`v` (0..1 from the panel's top left), or -1. */
export function tileAt(u: number, v: number, count: number): number {
  const px = u * CANVAS_W;
  const py = v * CANVAS_H;
  for (let i = 0; i < Math.min(count, COLUMNS * ROWS); i++) {
    const r = tileRect(i);
    if (px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h) return i;
  }
  return -1;
}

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

/** How squarely the back of the hand faces the head, and how directly the head looks at it (cosines). */
export function wristGaze(
  side: Handedness,
  hand: Readonly<HandPose>,
  headPos: THREE.Vector3,
  headQuat: THREE.Quaternion,
): { facing: number; look: number } {
  const toHead = new THREE.Vector3(
    headPos.x - hand.wristPos[0],
    headPos.y - hand.wristPos[1],
    headPos.z - hand.wristPos[2],
  ).normalize();
  const back = backOfHand(side, hand.joints !== null, new THREE.Vector3()).applyQuaternion(
    new THREE.Quaternion(hand.wristQuat[0], hand.wristQuat[1], hand.wristQuat[2], hand.wristQuat[3]),
  );
  const view = new THREE.Vector3(0, 0, -1).applyQuaternion(headQuat);
  // Aim point for "looking at it": halfway between the hand and the menu above it.
  const toHand = new THREE.Vector3(
    hand.wristPos[0] - headPos.x,
    hand.wristPos[1] + PANEL_RISE / 2 - headPos.y,
    hand.wristPos[2] - headPos.z,
  ).normalize();
  return { facing: back.dot(toHead), look: view.dot(toHand) };
}

/**
 * The lobby menu worn on the player's wrists. Looking at the back of either hand (like
 * checking a watch) opens it above that hand, and it closes as soon as you look away or turn the
 * hand over; the other hand points at a picture and pulls the trigger (or pinches).
 *
 * Everything here is in the play-space rig's frame (the raw WebXR tracking frame), so walking
 * and snap-turning carry the menu along.
 */
export class WristMenu {
  readonly object = new THREE.Group();

  private readonly pick: (backdropId: string) => void;
  private readonly thumbnails: ReadonlyMap<string, HTMLCanvasElement>;
  private readonly panel: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private readonly canvas = document.createElement('canvas');
  private readonly texture: THREE.CanvasTexture;
  private readonly bands: Record<Handedness, THREE.Mesh>;
  private readonly bandMaterial = new THREE.MeshBasicMaterial({ color: 0x7dd3fc, toneMapped: false });
  private readonly dwell: Record<Handedness, number> = { left: 0, right: 0 };
  private openSide: Handedness | null = null;
  private hovered = -1;
  private selectedId: string;
  private drawnKey = '';

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();

  constructor(
    selectedId: string,
    thumbnails: ReadonlyMap<string, HTMLCanvasElement>,
    pick: (backdropId: string) => void,
  ) {
    this.selectedId = selectedId;
    this.thumbnails = thumbnails;
    this.pick = pick;
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.panel = new THREE.Mesh(
      new THREE.PlaneGeometry(PANEL_W, PANEL_H),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, toneMapped: false }),
    );
    this.panel.renderOrder = 6;
    this.panel.visible = false;

    const bandGeo = new THREE.TorusGeometry(0.031, 0.0035, 8, 32);
    this.bands = { left: new THREE.Mesh(bandGeo, this.bandMaterial), right: new THREE.Mesh(bandGeo, this.bandMaterial) };
    this.bands.left.visible = false;
    this.bands.right.visible = false;
    this.object.add(this.panel, this.bands.left, this.bands.right);
  }

  /** The hand the menu is open on, or null. */
  get side(): Handedness | null {
    return this.openSide;
  }

  setSelected(backdropId: string): void {
    this.selectedId = backdropId;
  }

  /** `busy` hands (holding a cartridge, dragging on a screen) never open the menu. */
  update(
    dtSec: number,
    hands: Readonly<Record<Handedness, HandPose | null>>,
    headPos: THREE.Vector3,
    headQuat: THREE.Quaternion,
    busy: Readonly<Record<Handedness, boolean>>,
  ): void {
    for (const side of ['left', 'right'] as const) {
      const hand = hands[side];
      this.placeBand(side, hand);
      const gaze = hand && !busy[side] ? wristGaze(side, hand, headPos, headQuat) : null;
      if (this.openSide === side) {
        if (!gaze || gaze.facing < CLOSE_FACING || gaze.look < CLOSE_LOOK) this.close();
      } else if (!this.openSide && gaze && gaze.facing > OPEN_FACING && gaze.look > OPEN_LOOK) {
        this.dwell[side] += dtSec;
        if (this.dwell[side] >= OPEN_DWELL_SEC) {
          this.openSide = side;
          this.dwell.left = this.dwell.right = 0;
          this.follow(hand!, headPos, 1);
        }
      } else {
        this.dwell[side] = 0;
      }
    }

    const hand = this.openSide ? hands[this.openSide] : null;
    this.panel.visible = hand !== null;
    if (!hand) return;
    this.follow(hand, headPos, 1 - Math.exp(-FOLLOW_RATE * dtSec));
    this.draw();
  }

  close(): void {
    this.openSide = null;
    this.hovered = -1;
    this.panel.visible = false;
    this.dwell.left = this.dwell.right = 0;
  }

  /** Closes the menu and takes the wrist bands off (hands no longer tracked, VR ended). */
  hide(): void {
    this.close();
    this.bands.left.visible = false;
    this.bands.right.visible = false;
  }

  /** Points `side` at the menu; the distance along the ray when it is on the panel, else null. */
  aim(side: Handedness, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.openSide || side === this.openSide) return null;
    this.hovered = -1;
    this.panel.updateMatrix();
    this.tmpMat.copy(this.panel.matrix).invert();
    const o = this.tmpPos.copy(origin).applyMatrix4(this.tmpMat);
    const d = this.tmpDir.copy(direction).transformDirection(this.tmpMat);
    if (d.z > -1e-4 || o.z <= 0) return null;
    const dist = -o.z / d.z;
    const u = (o.x + d.x * dist) / PANEL_W + 0.5;
    const v = 0.5 - (o.y + d.y * dist) / PANEL_H;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    this.hovered = tileAt(u, v, BACKDROPS.length);
    return dist;
  }

  /** The pointing hand lost tracking. */
  clearAim(side: Handedness): void {
    if (side !== this.openSide) this.hovered = -1;
  }

  /** Picks the picture being pointed at. */
  press(): void {
    const def = BACKDROPS[this.hovered];
    if (def) this.pick(def.id);
  }

  dispose(): void {
    this.panel.geometry.dispose();
    this.panel.material.dispose();
    this.texture.dispose();
    this.bands.left.geometry.dispose();
    this.bandMaterial.dispose();
  }

  private placeBand(side: Handedness, hand: HandPose | null): void {
    const band = this.bands[side];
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
    this.tmpPos.set(hand.wristPos[0], hand.wristPos[1] + PANEL_RISE, hand.wristPos[2]);
    this.panel.position.lerp(this.tmpPos, t);
    // Object3D.lookAt works in world space; this frame is the rig's, so build the turn by hand.
    this.tmpMat.lookAt(headPos, this.panel.position, this.panel.up);
    this.panel.quaternion.setFromRotationMatrix(this.tmpMat);
  }

  private draw(): void {
    const key = `${this.hovered}|${this.selectedId}|${this.thumbnails.size}`;
    if (key === this.drawnKey) return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    this.drawnKey = key;

    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.fillStyle = 'rgba(10, 18, 30, 0.94)';
    ctx.beginPath();
    ctx.roundRect(2, 2, CANVAS_W - 4, CANVAS_H - 4, 36);
    ctx.fill();
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.55)';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#eaf3fc';
    ctx.font = '600 40px "Segoe UI", system-ui, sans-serif';
    ctx.fillText('Background', MARGIN_PX + 8, HEADER_PX / 2 + 2);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
    ctx.font = '28px "Segoe UI", system-ui, sans-serif';
    ctx.fillText('changes for everyone', CANVAS_W - MARGIN_PX - 8, HEADER_PX / 2 + 2);

    BACKDROPS.forEach((def, i) => {
      const r = tileRect(i);
      const selected = def.id === this.selectedId;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, 18);
      ctx.clip();
      ctx.fillStyle = selected ? '#0c4a6e' : i === this.hovered ? '#24405c' : '#152438';
      ctx.fillRect(r.x, r.y, r.w, r.h);
      const picH = r.h - LABEL_PX;
      const thumb = this.thumbnails.get(def.id);
      if (thumb) {
        // Fill the tile without stretching the picture.
        const sw = Math.min(thumb.width, (thumb.height * r.w) / picH);
        ctx.drawImage(thumb, (thumb.width - sw) / 2, 0, sw, thumb.height, r.x, r.y, r.w, picH);
      } else {
        const g = ctx.createLinearGradient(0, r.y, 0, r.y + picH);
        def.swatch.forEach((c, s) => g.addColorStop(s / 2, c));
        ctx.fillStyle = g;
        ctx.fillRect(r.x, r.y, r.w, picH);
      }
      ctx.restore();

      ctx.fillStyle = '#eaf3fc';
      ctx.textAlign = 'center';
      ctx.font = '600 26px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(def.name, r.x + r.w / 2, r.y + r.h - LABEL_PX / 2, r.w - 12);

      if (selected || i === this.hovered) {
        ctx.strokeStyle = i === this.hovered ? '#ffffff' : '#34d399';
        ctx.lineWidth = 7;
        ctx.beginPath();
        ctx.roundRect(r.x, r.y, r.w, r.h, 18);
        ctx.stroke();
      }
    });
    this.texture.needsUpdate = true;
  }
}
