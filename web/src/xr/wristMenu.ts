import * as THREE from 'three';
import { BACKDROPS } from '../scene/backdrops.ts';
import type { HandPose, Handedness } from './hands.ts';

const PANEL_W = 0.3;
const CANVAS_W = 960;
const CANVAS_H = 1416;
const PANEL_H = (PANEL_W * CANVAS_H) / CANVAS_W;

const COLUMNS = 4;
const ROWS = 2;
/** Top of the background pictures; the controls, the saved games and the section titles sit above. */
const TILES_TOP_PX = 856;
/** The saved games: a title, then this many buttons in rows. */
export const GAME_SLOTS = 6;
const GAME_COLUMNS = 3;
const GAMES_TOP_PX = 592;
const GAME_H_PX = 84;
const CONTROL_TOP_PX = 24;
const CONTROL_H_PX = 168;
const HELPER_H_PX = 96;
const TALK_H_PX = 96;
const AGENT_H_PX = 96;
const TABLE_W_PX = 330;
const MARGIN_PX = 24;
const GAP_PX = 16;
const TILE_W = (CANVAS_W - 2 * MARGIN_PX - (COLUMNS - 1) * GAP_PX) / COLUMNS;
const TILE_H = (CANVAS_H - TILES_TOP_PX - MARGIN_PX - (ROWS - 1) * GAP_PX) / ROWS;
const LABEL_PX = 74;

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
/** The menu floats this far above the hand. */
const PANEL_RISE = 0.292;
const OPEN_DWELL_SEC = 0.18;
const FOLLOW_RATE = 14;

/** Something on the menu that can be pressed. */
export type MenuTarget =
  | 'game_table'
  | 'load_games'
  | 'update_helper'
  | 'talk_to_agent'
  | 'agent_target'
  | 'agent_chat'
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
  /** Games the player's agent saved in this browser, in the order of their buttons; at most `GAME_SLOTS` are shown. */
  savedGames: ReadonlyArray<{ title: string; running: boolean }>;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Pixel rectangle of a background picture on the menu's canvas. */
export function tileRect(index: number): Rect {
  const col = index % COLUMNS;
  const row = Math.floor(index / COLUMNS);
  return {
    x: MARGIN_PX + col * (TILE_W + GAP_PX),
    y: TILES_TOP_PX + row * (TILE_H + GAP_PX),
    w: TILE_W,
    h: TILE_H,
  };
}

const TABLE_RECT: Rect = { x: MARGIN_PX, y: CONTROL_TOP_PX, w: TABLE_W_PX, h: CONTROL_H_PX };
const LOAD_RECT: Rect = {
  x: MARGIN_PX + TABLE_W_PX + GAP_PX,
  y: CONTROL_TOP_PX,
  w: CANVAS_W - 2 * MARGIN_PX - TABLE_W_PX - GAP_PX,
  h: CONTROL_H_PX,
};

const HELPER_RECT: Rect = {
  x: MARGIN_PX,
  y: CONTROL_TOP_PX + CONTROL_H_PX + GAP_PX,
  w: CANVAS_W - 2 * MARGIN_PX,
  h: HELPER_H_PX,
};

const TALK_RECT: Rect = {
  x: MARGIN_PX,
  y: HELPER_RECT.y + HELPER_H_PX + GAP_PX,
  w: CANVAS_W - 2 * MARGIN_PX,
  h: TALK_H_PX,
};

const AGENT_W_PX = (CANVAS_W - 2 * MARGIN_PX - GAP_PX) * 0.6;
const AGENT_RECT: Rect = { x: MARGIN_PX, y: TALK_RECT.y + TALK_H_PX + GAP_PX, w: AGENT_W_PX, h: AGENT_H_PX };
const CHAT_RECT: Rect = {
  x: MARGIN_PX + AGENT_W_PX + GAP_PX,
  y: AGENT_RECT.y,
  w: CANVAS_W - 2 * MARGIN_PX - AGENT_W_PX - GAP_PX,
  h: AGENT_H_PX,
};
/** Pixel rectangle of a saved game's button on the menu's canvas. */
export function gameRect(index: number): Rect {
  const w = (CANVAS_W - 2 * MARGIN_PX - (GAME_COLUMNS - 1) * GAP_PX) / GAME_COLUMNS;
  return {
    x: MARGIN_PX + (index % GAME_COLUMNS) * (w + GAP_PX),
    y: GAMES_TOP_PX + Math.floor(index / GAME_COLUMNS) * (GAME_H_PX + GAP_PX),
    w,
    h: GAME_H_PX,
  };
}

const TARGETS: ReadonlyArray<{ target: MenuTarget; rect: Rect }> = [
  { target: 'game_table', rect: TABLE_RECT },
  { target: 'load_games', rect: LOAD_RECT },
  { target: 'update_helper', rect: HELPER_RECT },
  { target: 'talk_to_agent', rect: TALK_RECT },
  { target: 'agent_target', rect: AGENT_RECT },
  { target: 'agent_chat', rect: CHAT_RECT },
  ...Array.from({ length: GAME_SLOTS }, (_, i) => ({ target: `saved_game:${i}` as const, rect: gameRect(i) })),
  ...BACKDROPS.map((b, i) => ({ target: `background:${b.id}` as const, rect: tileRect(i) })),
];

/** What is at `u`,`v` (0..1 from the panel's top left), or null. */
export function targetAt(u: number, v: number): MenuTarget | null {
  const px = u * CANVAS_W;
  const py = v * CANVAS_H;
  const hit = TARGETS.find(({ rect: r }) => px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h);
  return hit?.target ?? null;
}

/** Centre of a target as `u`,`v`. */
export function targetCenter(target: MenuTarget): { u: number; v: number } | null {
  const r = TARGETS.find((t) => t.target === target)?.rect;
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

  setState(state: MenuState): void {
    this.state = state;
  }

  /** Where a target is right now in the rig's frame, for automated tests. */
  targetPosition(target: MenuTarget): number[] | null {
    const c = targetCenter(target);
    if (!c || !this.openSide) return null;
    this.panel.updateMatrix();
    return new THREE.Vector3((c.u - 0.5) * PANEL_W, (0.5 - c.v) * PANEL_H, 0).applyMatrix4(this.panel.matrix).toArray();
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
    this.draw();
  }

  close(): void {
    this.openSide = null;
    this.hovered = null;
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
    const u = (o.x + d.x * dist) / PANEL_W + 0.5;
    const v = 0.5 - (o.y + d.y * dist) / PANEL_H;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    this.hovered = targetAt(u, v);
    return dist;
  }

  /** The pointing hand lost tracking. */
  clearAim(side: Handedness): void {
    if (side !== this.openSide) this.hovered = null;
  }

  /** Presses whatever is being pointed at. */
  press(): void {
    if (this.hovered) this.onPress(this.hovered);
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
    const key = [this.hovered, this.selectedId, this.thumbnails.size, JSON.stringify(this.state)].join('|');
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
    this.drawControls(ctx);
    this.drawSavedGames(ctx);
    const titleY = (gameRect(GAME_SLOTS - 1).y + GAME_H_PX + TILES_TOP_PX) / 2 + 2;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#eaf3fc';
    ctx.font = '600 34px "Segoe UI", system-ui, sans-serif';
    ctx.fillText('Background', MARGIN_PX + 8, titleY);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
    ctx.font = '26px "Segoe UI", system-ui, sans-serif';
    ctx.fillText('changes for everyone', CANVAS_W - MARGIN_PX - 8, titleY);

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
      ctx.font = '600 26px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(def.name, r.x + r.w / 2, r.y + r.h - LABEL_PX / 2, r.w - 12);

      if (selected || hovered) {
        ctx.strokeStyle = hovered ? '#ffffff' : '#34d399';
        ctx.lineWidth = 7;
        ctx.beginPath();
        ctx.roundRect(r.x, r.y, r.w, r.h, 18);
        ctx.stroke();
      }
    });
    this.texture.needsUpdate = true;
  }

  /** The games the agent saved: a button each, lit while its game is out. Pressing one starts or stops it. */
  private drawSavedGames(ctx: CanvasRenderingContext2D): void {
    const games = this.state.savedGames.slice(0, GAME_SLOTS);
    const titleY = (AGENT_RECT.y + AGENT_RECT.h + GAMES_TOP_PX) / 2 + 2;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#eaf3fc';
    ctx.font = '600 34px "Segoe UI", system-ui, sans-serif';
    ctx.fillText('Custom games', MARGIN_PX + 8, titleY);
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
    ctx.font = '26px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(games.length ? 'press to start or stop' : 'ask your agent to save one', CANVAS_W - MARGIN_PX - 8, titleY);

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
      ctx.font = '600 28px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(game.title, r.x + r.w / 2, r.y + r.h / 2 + 1, r.w - 24);
    });
  }

  /** The game table switch, the button that loads this player's games onto it, the helper's and the agent's. */
  private drawControls(ctx: CanvasRenderingContext2D): void {
    const { gameTable, gamesLabel, gamesStatus, helperLabel, helperStatus, talkLabel, talkStatus, agentTarget, chatLabel } = this.state;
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

    box(AGENT_RECT, 'agent_target', '#152438');
    text(agentTarget, AGENT_RECT, 50, '600 32px', '#eaf3fc');
    box(CHAT_RECT, 'agent_chat', '#0c4a6e');
    text(chatLabel, CHAT_RECT, 50, '600 32px', '#eaf3fc');
  }
}
