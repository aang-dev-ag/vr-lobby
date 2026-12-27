import * as THREE from 'three';
import { BACKDROPS } from '../scene/backdrops.ts';
import type { HandPose, Handedness } from './hands.ts';

/** Width of the menu itself in metres; a drawer adds to it on the right. */
const PANEL_W = 0.3;
const MAIN_W_PX = 960;
const MARGIN_PX = 24;
const GAP_PX = 16;
/** A drawer slides out of the menu's right edge, this wide, as high as the menu. */
const DRAWER_GAP_PX = 16;
const DRAWER_W_PX = 720;
const CANVAS_W = MAIN_W_PX + DRAWER_GAP_PX + DRAWER_W_PX;

const CONTROL_TOP_PX = 24;
const CONTROL_H_PX = 168;
const HELPER_H_PX = 96;
const TALK_H_PX = 96;
const AGENT_H_PX = 96;
const TABLE_W_PX = 330;
const DRAWER_BUTTON_H_PX = 104;
const CANVAS_H = CONTROL_TOP_PX + CONTROL_H_PX + HELPER_H_PX + TALK_H_PX + AGENT_H_PX + DRAWER_BUTTON_H_PX + 4 * GAP_PX + MARGIN_PX;
const METRES_PER_PX = PANEL_W / MAIN_W_PX;
const TOTAL_W = CANVAS_W * METRES_PER_PX;
const PANEL_H = CANVAS_H * METRES_PER_PX;

/** Inside a drawer: a title, then its buttons. */
const DRAWER_X_PX = MAIN_W_PX + DRAWER_GAP_PX;
const DRAWER_TITLE_PX = 76;
const DRAWER_INNER_W = DRAWER_W_PX - 2 * MARGIN_PX;
const DRAWER_INNER_H = CANVAS_H - DRAWER_TITLE_PX - MARGIN_PX;

const COLUMNS = 4;
const ROWS = 2;
const TILE_W = (DRAWER_INNER_W - (COLUMNS - 1) * GAP_PX) / COLUMNS;
const TILE_H = (DRAWER_INNER_H - (ROWS - 1) * GAP_PX) / ROWS;
const LABEL_PX = 64;

/** The saved games: this many buttons, in rows. */
export const GAME_SLOTS = 6;
const GAME_COLUMNS = 2;
const GAME_ROWS = GAME_SLOTS / GAME_COLUMNS;
const GAME_W = (DRAWER_INNER_W - (GAME_COLUMNS - 1) * GAP_PX) / GAME_COLUMNS;
const GAME_H = (DRAWER_INNER_H - (GAME_ROWS - 1) * GAP_PX) / GAME_ROWS;

/**
 * Cosine between "out of the back of the hand" and "towards the face" at which the menu opens /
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
/** The menu's lower edge floats this far above the hand. */
const PANEL_CLEARANCE = 0.07;
const PANEL_RISE = PANEL_CLEARANCE + PANEL_H / 2;
const OPEN_DWELL_SEC = 0.18;
const FOLLOW_RATE = 14;
/** A drawer takes this long to slide out or in. */
const DRAWER_SLIDE_SEC = 0.16;

/** The drawers of the menu: one at most is out. */
export type MenuDrawer = 'games' | 'backgrounds';

/** Something on the menu that can be pressed. The `drawer:` buttons open and close a drawer and stay inside the menu. */
export type MenuTarget =
  | 'game_table'
  | 'load_games'
  | 'update_helper'
  | 'talk_to_agent'
  | 'agent_target'
  | 'agent_chat'
  | 'agent_panel'
  | `drawer:${MenuDrawer}`
  | `saved_game:${number}`
  | `background:${string}`;

/** What the menu shows besides the backgrounds; the app keeps it up to date. */
export interface MenuState {
  gameTable: boolean;
  gamesLabel: string;
  gamesStatus: string;
  helperLabel: string;
  helperStatus: string;
  talkLabel: string;
  talkStatus: string;
  /** Which agent the player talks to; pressing it moves on to the next. */
  agentTarget: string;
  /** Opens and closes the conversation in the room. */
  chatLabel: string;
  /** Opens and closes the panel the hosted agent wrote; null, and then without a button, while there is no such agent. */
  panelLabel: string | null;
  /** The panel changed while it was closed: a dot on its button. */
  panelUnread: boolean;
  /** Games the player's agent saved in this browser, in the order of their buttons; at most `GAME_SLOTS` are shown. */
  savedGames: ReadonlyArray<{ title: string; running: boolean }>;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Pixel rectangle of a background picture in its drawer, on the menu's canvas. */
export function tileRect(index: number): Rect {
  return {
    x: DRAWER_X_PX + MARGIN_PX + (index % COLUMNS) * (TILE_W + GAP_PX),
    y: DRAWER_TITLE_PX + Math.floor(index / COLUMNS) * (TILE_H + GAP_PX),
    w: TILE_W,
    h: TILE_H,
  };
}

/** Pixel rectangle of a saved game's button in its drawer, on the menu's canvas. */
export function gameRect(index: number): Rect {
  return {
    x: DRAWER_X_PX + MARGIN_PX + (index % GAME_COLUMNS) * (GAME_W + GAP_PX),
    y: DRAWER_TITLE_PX + Math.floor(index / GAME_COLUMNS) * (GAME_H + GAP_PX),
    w: GAME_W,
    h: GAME_H,
  };
}

const MAIN_INNER_W = MAIN_W_PX - 2 * MARGIN_PX;
const TABLE_RECT: Rect = { x: MARGIN_PX, y: CONTROL_TOP_PX, w: TABLE_W_PX, h: CONTROL_H_PX };
const LOAD_RECT: Rect = { x: MARGIN_PX + TABLE_W_PX + GAP_PX, y: CONTROL_TOP_PX, w: MAIN_INNER_W - TABLE_W_PX - GAP_PX, h: CONTROL_H_PX };
const HELPER_RECT: Rect = { x: MARGIN_PX, y: CONTROL_TOP_PX + CONTROL_H_PX + GAP_PX, w: MAIN_INNER_W, h: HELPER_H_PX };
const TALK_RECT: Rect = { x: MARGIN_PX, y: HELPER_RECT.y + HELPER_H_PX + GAP_PX, w: MAIN_INNER_W, h: TALK_H_PX };
const DRAWER_BUTTON_W = (MAIN_INNER_W - GAP_PX) / 2;
const AGENT_W_PX = (MAIN_INNER_W - GAP_PX) * 0.6;
const AGENT_RECT: Rect = { x: MARGIN_PX, y: TALK_RECT.y + TALK_H_PX + GAP_PX, w: AGENT_W_PX, h: AGENT_H_PX };
const CHAT_RECT: Rect = { ...AGENT_RECT, x: MARGIN_PX + AGENT_W_PX + GAP_PX, w: MAIN_INNER_W - AGENT_W_PX - GAP_PX };
/** With a hosted agent its row makes room for a third button. */
const NARROW_W_PX = (MAIN_INNER_W - 2 * GAP_PX) * 0.3;
const NARROW_AGENT_RECT: Rect = { ...AGENT_RECT, w: MAIN_INNER_W - 2 * (NARROW_W_PX + GAP_PX) };
const NARROW_CHAT_RECT: Rect = { ...AGENT_RECT, x: NARROW_AGENT_RECT.x + NARROW_AGENT_RECT.w + GAP_PX, w: NARROW_W_PX };
const PANEL_RECT: Rect = { ...NARROW_CHAT_RECT, x: NARROW_CHAT_RECT.x + NARROW_W_PX + GAP_PX };
const DRAWER_BUTTON_Y = AGENT_RECT.y + AGENT_H_PX + GAP_PX;
const GAMES_BUTTON_RECT: Rect = { x: MARGIN_PX, y: DRAWER_BUTTON_Y, w: DRAWER_BUTTON_W, h: DRAWER_BUTTON_H_PX };
const BACKGROUNDS_BUTTON_RECT: Rect = { ...GAMES_BUTTON_RECT, x: MARGIN_PX + DRAWER_BUTTON_W + GAP_PX };

type Target = { target: MenuTarget; rect: Rect };
const MAIN_TARGETS: readonly Target[] = [
  { target: 'game_table', rect: TABLE_RECT },
  { target: 'load_games', rect: LOAD_RECT },
  { target: 'update_helper', rect: HELPER_RECT },
  { target: 'talk_to_agent', rect: TALK_RECT },
  { target: 'agent_target', rect: AGENT_RECT },
  { target: 'agent_chat', rect: CHAT_RECT },
  { target: 'drawer:games', rect: GAMES_BUTTON_RECT },
  { target: 'drawer:backgrounds', rect: BACKGROUNDS_BUTTON_RECT },
];
const PANEL_MAIN_TARGETS: readonly Target[] = [
  ...MAIN_TARGETS.map((t) =>
    t.target === 'agent_target' ? { ...t, rect: NARROW_AGENT_RECT } : t.target === 'agent_chat' ? { ...t, rect: NARROW_CHAT_RECT } : t,
  ),
  { target: 'agent_panel', rect: PANEL_RECT },
];
const DRAWER_TARGETS: Readonly<Record<MenuDrawer, readonly Target[]>> = {
  games: Array.from({ length: GAME_SLOTS }, (_, i) => ({ target: `saved_game:${i}` as const, rect: gameRect(i) })),
  backgrounds: BACKDROPS.map((b, i) => ({ target: `background:${b.id}` as const, rect: tileRect(i) })),
};

/** What can be pressed while `drawer` is out (or none is), and while there is an agent's panel to open (or not). */
function targets(drawer: MenuDrawer | null, withPanel: boolean): readonly Target[] {
  const main = withPanel ? PANEL_MAIN_TARGETS : MAIN_TARGETS;
  return drawer ? [...main, ...DRAWER_TARGETS[drawer]] : main;
}

/** Where the menu itself ends, as `u`: right of it is the drawer. */
export const MENU_EDGE_U = MAIN_W_PX / CANVAS_W;

/** What is at `u`,`v` (0..1 from the top left of the menu with its drawer's space), or null. */
export function targetAt(u: number, v: number, drawer: MenuDrawer | null = null, withPanel = false): MenuTarget | null {
  const px = u * CANVAS_W;
  const py = v * CANVAS_H;
  const hit = targets(drawer, withPanel).find(({ rect: r }) => px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h);
  return hit?.target ?? null;
}

/** Centre of a target as `u`,`v`; null for one that is in a drawer other than `drawer`, or not there. */
export function targetCenter(target: MenuTarget, drawer: MenuDrawer | null = null, withPanel = false): { u: number; v: number } | null {
  const r = targets(drawer, withPanel).find((t) => t.target === target)?.rect;
  return r ? { u: (r.x + r.w / 2) / CANVAS_W, v: (r.y + r.h / 2) / CANVAS_H } : null;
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
  const toHead = new THREE.Vector3(
    headPos.x - hand.wristPos[0],
    headPos.y - hand.wristPos[1],
    headPos.z - hand.wristPos[2],
  ).normalize();
  const back = backOfHand(side, hand.joints !== null, new THREE.Vector3()).applyQuaternion(
    new THREE.Quaternion(hand.wristQuat[0], hand.wristQuat[1], hand.wristQuat[2], hand.wristQuat[3]),
  );
  return (
    back.dot(toHead) > (menuOpen ? CLOSE_FACING : OPEN_FACING) && back.y < (menuOpen ? CLOSE_MAX_UP : OPEN_MAX_UP)
  );
}

/**
 * The lobby menu worn on the player's wrists. Turning the back of either hand to the face
 * opens it above that hand, wherever the player is looking, and it stays until the hand turns
 * away again; the other hand points at something on it and pulls the trigger (or pinches).
 *
 * The menu is small: the saved games and the backgrounds are in drawers that slide out of its
 * right edge when their button is pressed, one at a time, and close with the menu.
 *
 * Everything here is in the play-space rig's frame (the raw WebXR tracking frame), so walking
 * and snap-turning carry the menu along.
 */
export class WristMenu {
  readonly object = new THREE.Group();

  private readonly onPress: (target: MenuTarget) => void;
  private readonly thumbnails: ReadonlyMap<string, HTMLCanvasElement>;
  private readonly panel: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private readonly canvas = document.createElement('canvas');
  private readonly texture: THREE.CanvasTexture;
  private readonly bands: Record<Handedness, THREE.Mesh>;
  private readonly bandMaterial = new THREE.MeshBasicMaterial({ color: 0x7dd3fc, toneMapped: false });
  private readonly dwell: Record<Handedness, number> = { left: 0, right: 0 };
  private openSide: Handedness | null = null;
  private hovered: MenuTarget | null = null;
  /** The drawer that is out, or sliding in or out. */
  private drawer: MenuDrawer | null = null;
  /** Whether it is wanted out; `drawerOut` follows, 0 (in) to 1 (out). */
  private drawerWanted = false;
  private drawerOut = 0;
  private state: MenuState = {
    gameTable: true,
    gamesLabel: 'Load my games',
    gamesStatus: '',
    helperLabel: 'Update helper',
    helperStatus: '',
    talkLabel: 'Talk to agent',
    talkStatus: '',
    agentTarget: 'To: any agent',
    chatLabel: 'Conversation',
    panelLabel: null,
    panelUnread: false,
    savedGames: [],
  };
  private selectedId: string;
  private drawnKey = '';

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();

  constructor(
    selectedId: string,
    thumbnails: ReadonlyMap<string, HTMLCanvasElement>,
    onPress: (target: MenuTarget) => void,
  ) {
    this.selectedId = selectedId;
    this.thumbnails = thumbnails;
    this.onPress = onPress;
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    // The menu itself is centred on the panel's origin; the drawer's space lies to its right.
    const geometry = new THREE.PlaneGeometry(TOTAL_W, PANEL_H);
    geometry.translate((TOTAL_W - PANEL_W) / 2, 0, 0);
    this.panel = new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, toneMapped: false }),
    );
    // After the agent's panels and captions (18 to 21), which are drawn through everything: the menu is
    // nearer to the eye and has to stay readable in front of them.
    this.panel.renderOrder = 22;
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

  setState(state: MenuState): void {
    this.state = state;
  }

  /** The drawer that is out, or null. */
  get openDrawer(): MenuDrawer | null {
    return this.drawerWanted ? this.drawer : null;
  }

  /** Where a target is right now in the rig's frame, for automated tests; null while it cannot be pressed. */
  targetPosition(target: MenuTarget): number[] | null {
    const c = targetCenter(target, this.openDrawer, this.state.panelLabel !== null);
    if (!c || !this.openSide) return null;
    this.panel.updateMatrix();
    return new THREE.Vector3(c.u * TOTAL_W - PANEL_W / 2, (0.5 - c.v) * PANEL_H, 0).applyMatrix4(this.panel.matrix).toArray();
  }

  /** `busy` hands (holding a cartridge, dragging on a screen) never open the menu. */
  update(
    dtSec: number,
    hands: Readonly<Record<Handedness, HandPose | null>>,
    headPos: THREE.Vector3,
    busy: Readonly<Record<Handedness, boolean>>,
  ): void {
    for (const side of ['left', 'right'] as const) {
      const hand = hands[side];
      this.placeBand(side, hand);
      const turned = hand !== null && !busy[side] && backTurnedToFace(side, hand, headPos, this.openSide === side);
      if (this.openSide === side) {
        if (!turned) this.close();
      } else if (!this.openSide && turned) {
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
    const slide = dtSec / DRAWER_SLIDE_SEC;
    this.drawerOut = Math.min(1, Math.max(0, this.drawerOut + (this.drawerWanted ? slide : -slide)));
    if (this.drawerOut === 0 && !this.drawerWanted) this.drawer = null;
    this.draw();
  }

  close(): void {
    this.openSide = null;
    this.hovered = null;
    this.drawer = null;
    this.drawerWanted = false;
    this.drawerOut = 0;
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
    this.hovered = null;
    this.panel.updateMatrix();
    this.tmpMat.copy(this.panel.matrix).invert();
    const o = this.tmpPos.copy(origin).applyMatrix4(this.tmpMat);
    const d = this.tmpDir.copy(direction).transformDirection(this.tmpMat);
    if (d.z > -1e-4 || o.z <= 0) return null;
    const dist = -o.z / d.z;
    const u = (o.x + d.x * dist + PANEL_W / 2) / TOTAL_W;
    const v = 0.5 - (o.y + d.y * dist) / PANEL_H;
    // Right of the menu there is nothing to point at unless a drawer is out.
    if (u < 0 || u > (this.openDrawer ? 1 : MENU_EDGE_U) || v < 0 || v > 1) return null;
    this.hovered = targetAt(u, v, this.openDrawer, this.state.panelLabel !== null);
    return dist;
  }

  /** The pointing hand lost tracking. */
  clearAim(side: Handedness): void {
    if (side !== this.openSide) this.hovered = null;
  }

  /** Presses whatever is being pointed at. A drawer's button slides it out, or back in. */
  press(): void {
    const target = this.hovered;
    if (!target) return;
    if (!target.startsWith('drawer:')) return this.onPress(target);
    const drawer = target.slice('drawer:'.length) as MenuDrawer;
    if (this.openDrawer === drawer) {
      this.drawerWanted = false;
    } else {
      // Another drawer that is out is swapped at once; only an opening from nothing slides.
      if (this.drawer !== drawer && this.drawer === null) this.drawerOut = 0;
      this.drawer = drawer;
      this.drawerWanted = true;
    }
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
    const out = Math.round(this.drawerOut * 24) / 24;
    const key = [this.hovered, this.selectedId, this.thumbnails.size, this.drawer, this.drawerWanted, out, JSON.stringify(this.state)].join('|');
    if (key === this.drawnKey) return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    this.drawnKey = key;

    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.textBaseline = 'middle';
    // The drawer first: it comes out from behind the menu's right edge.
    if (this.drawer && out > 0) {
      const eased = 1 - (1 - out) * (1 - out);
      ctx.save();
      ctx.beginPath();
      ctx.rect(MAIN_W_PX - 2, 0, DRAWER_GAP_PX + DRAWER_W_PX + 2, CANVAS_H);
      ctx.clip();
      ctx.translate(-(1 - eased) * (DRAWER_W_PX + DRAWER_GAP_PX), 0);
      ctx.globalAlpha = eased;
      this.panelBackground(ctx, DRAWER_X_PX, DRAWER_W_PX);
      if (this.drawer === 'games') this.drawSavedGames(ctx);
      else this.drawBackgrounds(ctx);
      ctx.restore();
    }
    this.panelBackground(ctx, 0, MAIN_W_PX);
    this.drawControls(ctx);
    this.texture.needsUpdate = true;
  }

  private panelBackground(ctx: CanvasRenderingContext2D, x: number, w: number): void {
    ctx.fillStyle = 'rgba(10, 18, 30, 0.94)';
    ctx.beginPath();
    ctx.roundRect(x + 2, 2, w - 4, CANVAS_H - 4, 36);
    ctx.fill();
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.55)';
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  private drawerTitle(ctx: CanvasRenderingContext2D, title: string, hint: string): void {
    const y = DRAWER_TITLE_PX / 2 + 4;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#eaf3fc';
    ctx.font = '600 34px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(title, DRAWER_X_PX + MARGIN_PX + 8, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
    ctx.font = '26px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(hint, DRAWER_X_PX + DRAWER_W_PX - MARGIN_PX - 8, y);
  }

  /** The drawer of backgrounds: a picture each, the one in use outlined. */
  private drawBackgrounds(ctx: CanvasRenderingContext2D): void {
    this.drawerTitle(ctx, 'Background', 'changes for everyone');
    BACKDROPS.forEach((def, i) => {
      const r = tileRect(i);
      const selected = def.id === this.selectedId;
      const hovered = this.hovered === `background:${def.id}`;
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, 18);
      ctx.clip();
      ctx.fillStyle = selected ? '#0c4a6e' : hovered ? '#24405c' : '#152438';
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
      ctx.font = '600 24px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(def.name, r.x + r.w / 2, r.y + r.h - LABEL_PX / 2, r.w - 12);

      if (selected || hovered) {
        ctx.strokeStyle = hovered ? '#ffffff' : '#34d399';
        ctx.lineWidth = 7;
        ctx.beginPath();
        ctx.roundRect(r.x, r.y, r.w, r.h, 18);
        ctx.stroke();
      }
    });
  }

  /** The drawer of games the agent saved: a button each, lit while its game is out. Pressing one starts or stops it. */
  private drawSavedGames(ctx: CanvasRenderingContext2D): void {
    const games = this.state.savedGames.slice(0, GAME_SLOTS);
    this.drawerTitle(ctx, 'Custom games', games.length ? 'press to start or stop' : '');
    if (games.length === 0) {
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
      ctx.font = '30px "Segoe UI", system-ui, sans-serif';
      ctx.fillText('None yet: ask your agent to save a game', DRAWER_X_PX + DRAWER_W_PX / 2, CANVAS_H / 2, DRAWER_INNER_W);
      return;
    }
    games.forEach((game, i) => {
      const r = gameRect(i);
      const hovered = this.hovered === `saved_game:${i}`;
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, 18);
      ctx.fillStyle = hovered ? '#24405c' : game.running ? '#14532d' : '#152438';
      ctx.fill();
      if (hovered || game.running) {
        ctx.strokeStyle = hovered ? '#ffffff' : '#34d399';
        ctx.lineWidth = hovered ? 7 : 4;
        ctx.stroke();
      }
      ctx.textAlign = 'center';
      ctx.fillStyle = '#eaf3fc';
      ctx.font = '600 30px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(game.title, r.x + r.w / 2, r.y + r.h / 2 - (game.running ? 16 : 0), r.w - 24);
      if (game.running) {
        ctx.fillStyle = '#86efac';
        ctx.font = '24px "Segoe UI", system-ui, sans-serif';
        ctx.fillText('running', r.x + r.w / 2, r.y + r.h / 2 + 22);
      }
    });
  }

  /** The game table switch, the button that loads this player's games onto it, the helper's, the agent's, and the two that open the drawers. */
  private drawControls(ctx: CanvasRenderingContext2D): void {
    const { gameTable, gamesLabel, gamesStatus, helperLabel, helperStatus, talkLabel, talkStatus, agentTarget, chatLabel, panelLabel, panelUnread, savedGames } = this.state;
    const box = (r: Rect, target: MenuTarget, fill: string): void => {
      const hovered = this.hovered === target;
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, 18);
      ctx.fillStyle = hovered ? '#24405c' : fill;
      ctx.fill();
      if (!hovered) return;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 7;
      ctx.stroke();
    };
    const text = (value: string, r: Rect, y: number, font: string, color: string): void => {
      ctx.font = `${font} "Segoe UI", system-ui, sans-serif`;
      ctx.fillStyle = color;
      ctx.fillText(value, r.x + 24, r.y + y, r.w - 48);
    };
    ctx.textAlign = 'left';

    box(TABLE_RECT, 'game_table', '#152438');
    text('Game table', TABLE_RECT, 50, '600 34px', '#eaf3fc');
    const pillY = TABLE_RECT.y + 92;
    ctx.beginPath();
    ctx.roundRect(TABLE_RECT.x + 24, pillY, 96, 48, 24);
    ctx.fillStyle = gameTable ? '#34d399' : '#475569';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(TABLE_RECT.x + 24 + (gameTable ? 72 : 24), pillY + 24, 19, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.font = '600 28px "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = 'rgba(186, 212, 238, 0.95)';
    ctx.fillText(gameTable ? 'On' : 'Off', TABLE_RECT.x + 138, pillY + 25);

    box(LOAD_RECT, 'load_games', '#0c4a6e');
    text(gamesLabel, LOAD_RECT, 50, '600 34px', '#eaf3fc');
    text(gamesStatus, LOAD_RECT, 116, '27px', 'rgba(206, 226, 246, 0.95)');

    box(HELPER_RECT, 'update_helper', '#152438');
    const half = HELPER_RECT.w * 0.36;
    text(helperLabel, { ...HELPER_RECT, w: half }, 50, '600 32px', '#eaf3fc');
    const rest = { ...HELPER_RECT, x: HELPER_RECT.x + half, w: HELPER_RECT.w - half };
    text(helperStatus, rest, 50, '27px', 'rgba(206, 226, 246, 0.95)');

    box(TALK_RECT, 'talk_to_agent', '#152438');
    text(talkLabel, { ...TALK_RECT, w: half }, 50, '600 32px', '#eaf3fc');
    text(talkStatus, { ...rest, y: TALK_RECT.y }, 50, '27px', 'rgba(206, 226, 246, 0.95)');

    const agentRect = panelLabel === null ? AGENT_RECT : NARROW_AGENT_RECT;
    const chatRect = panelLabel === null ? CHAT_RECT : NARROW_CHAT_RECT;
    box(agentRect, 'agent_target', '#152438');
    text(agentTarget, agentRect, 50, '600 32px', '#eaf3fc');
    box(chatRect, 'agent_chat', '#0c4a6e');
    text(chatLabel, chatRect, 50, '600 32px', '#eaf3fc');
    if (panelLabel !== null) {
      box(PANEL_RECT, 'agent_panel', '#0c4a6e');
      text(panelLabel, PANEL_RECT, 50, '600 32px', '#eaf3fc');
      if (panelUnread) {
        ctx.beginPath();
        ctx.arc(PANEL_RECT.x + PANEL_RECT.w - 24, PANEL_RECT.y + 24, 11, 0, Math.PI * 2);
        ctx.fillStyle = '#fbbf24';
        ctx.fill();
      }
    }

    const running = savedGames.filter((g) => g.running).length;
    const drawerButton = (r: Rect, drawer: MenuDrawer, label: string, status: string): void => {
      const isOut = this.openDrawer === drawer;
      box(r, `drawer:${drawer}`, isOut ? '#0c4a6e' : '#152438');
      const words = { ...r, w: r.w - 56 };
      text(label, words, 36, '600 32px', '#eaf3fc');
      text(status, words, 74, '24px', 'rgba(206, 226, 246, 0.95)');
      // An arrow towards the drawer: out when it is closed, back in when it is open.
      const cx = r.x + r.w - 44;
      const cy = r.y + r.h / 2;
      const dir = isOut ? -1 : 1;
      ctx.beginPath();
      ctx.moveTo(cx - 9 * dir, cy - 18);
      ctx.lineTo(cx + 9 * dir, cy);
      ctx.lineTo(cx - 9 * dir, cy + 18);
      ctx.strokeStyle = '#7dd3fc';
      ctx.lineWidth = 6;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
    };
    drawerButton(
      GAMES_BUTTON_RECT,
      'games',
      'Custom games',
      savedGames.length === 0 ? 'none saved' : running ? `${running} running` : `${savedGames.length} saved`,
    );
    drawerButton(BACKGROUNDS_BUTTON_RECT, 'backgrounds', 'Background', BACKDROPS.find((b) => b.id === this.selectedId)?.name ?? '');
  }
}
