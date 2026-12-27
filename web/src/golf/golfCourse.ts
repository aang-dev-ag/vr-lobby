import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  BALL_RADIUS,
  BOLA_FLOATS,
  BOLA_PARTICLES,
  BOLA_SEGMENTS,
  LADDER_TOP,
  POST_RADIUS,
  ROPE_LENGTH,
  ROPE_RADIUS,
  RUNG_HALF_WIDTH,
  RUNG_HEIGHTS,
  RUNG_RADIUS,
  SIM_STEP_SEC,
  bolaFromWire,
  bolaSettled,
  bolaToWire,
  createBola,
  drapeBola,
  hangingRung,
  layBolaOnGround,
  layOutBola,
  stepBola,
  type Bola,
} from './bolaSim.ts';
import { BOLAS_PER_PLAYER, canThrow, describeGolf, newGame, rungIndex, type GolfState, type Seat } from './rules.ts';

export type Hand = 'left' | 'right';
export type GolfSource = Hand | 'flat';

export interface GolfCourseCallbacks {
  /** The local player picked one of their bolas up (`hand`), or put it back (`null`). */
  onHold: (bola: number, hand: Hand | null) => void;
  /** The local player threw a bola; `p` and `v` are what the friend needs to see the same flight. */
  onThrow: (bola: number, p: number[], v: number[]) => void;
  /** A bola the local player threw came to rest: 0 = missed, 1..3 = hanging from that rung. */
  onResult: (bola: number, rung: number) => void;
  onNewGame: () => void;
}

// The course is behind the seats: the players turn round, walk to the line and throw away from the screens.
const COURSE_Z = 6.8;
/** Everything below is in the course's own frame: the ladder at the origin, the players at negative z. */
const TOSS_LINE_Z = -3.0;
const RACK_Z = -3.25;
const RACK_X = 0.75;
const RACK_BAR_Y = 1.05;
const RACK_BAR_RADIUS = 0.012;
const RACK_PITCH = 0.16;

// Big enough to read from the throwing line in a headset: the score digits are about 30 cm tall.
const BOARD_W = 1.95;
const BOARD_H = 1.2;
const BOARD_POS = new THREE.Vector3(0, 2.2, 0.8);
const BOARD_CANVAS_W = 832;
const BOARD_CANVAS_H = 512;
const BUTTON_RECT = { x: 596, y: 414, w: 212, h: 74 };
const BUTTON_AIM_RADIUS = 0.2;

const BOLA_AIM_RADIUS = 0.09;
const NEAR_GRAB_RADIUS = 0.16;
/** A bola let go slower than this goes back on the rack instead of flying. */
const MIN_THROW_SPEED = 1.0;
/** Hands in VR throw short (no weight to swing); the release speed is scaled up by this. */
const THROW_BOOST = 1.25;
const MAX_THROW_SPEED = 9;
/** The hand's speed at release is measured over about this long. */
const VELOCITY_WINDOW_SEC = 0.07;
const HAND_HISTORY = 16;
/** How long thrown bolas stay where they landed after the round ends. */
const LINGER_SEC = 1.8;
const FLAT_FLIGHT_SEC = 0.85;
const FLAT_SCATTER = 0.14;
const FLAT_SPIN = 1.0;

const COLOR_LOCAL = 0x38bdf8;
const COLOR_REMOTE = 0xa78bfa;

type Mode = 'rack' | 'held' | 'flying' | 'landed';

interface Item {
  seat: Seat;
  index: number;
  body: Bola;
  mode: Mode;
  holder: { local: boolean; hand: Hand } | null;
  /** Result the thrower reported while our copy of the flight was still in the air. */
  reported: number | null;
  /** Simulation time owed, in seconds. */
  owed: number;
  /** How long a landed bola has been waiting to go back to its rack. */
  linger: number;
  /** Where the held ball was at the end of the last frame. */
  pin: THREE.Vector3;
  hover: number;
}

interface HandState {
  tracked: boolean;
  /** Where a held ball sits, in the course frame. */
  hold: THREE.Vector3;
}

interface Aim {
  item: Item | null;
  button: boolean;
  origin: THREE.Vector3;
  dir: THREE.Vector3;
}

function colored(geometry: THREE.BufferGeometry, color: number, matrix: THREE.Matrix4): THREE.BufferGeometry {
  geometry.applyMatrix4(matrix);
  const c = new THREE.Color(color);
  const count = geometry.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) colors.set([c.r, c.g, c.b], i * 3);
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/**
 * Redneck Golf (ladder toss) in the room: a ladder with three rungs, a rack of three bolas for
 * each player, a throwing line and a scoreboard. This class draws them, lets the local player
 * pick up and throw their bolas, and replays the friend's throws. The score lives in rules.ts
 * and telling the other player lives in main.ts.
 *
 * Four draw calls: the furniture, the balls, the ropes and the scoreboard.
 */
export class GolfCourse {
  readonly group = new THREE.Group();

  private readonly callbacks: GolfCourseCallbacks;
  private readonly items: Item[] = [];
  private readonly aims = new Map<GolfSource, Aim>();
  private readonly localHands: Record<Hand, HandState> = {
    left: { tracked: false, hold: new THREE.Vector3() },
    right: { tracked: false, hold: new THREE.Vector3() },
  };
  private readonly remoteHands: Record<Hand, HandState> = {
    left: { tracked: false, hold: new THREE.Vector3() },
    right: { tracked: false, hold: new THREE.Vector3() },
  };
  /** Recent hold points of each local hand: [time, x, y, z] per sample, newest last. */
  private readonly history: Record<Hand, number[][]> = { left: [], right: [] };
  private clock = 0;
  private state: GolfState = newGame(1, [true, false]);
  private localSeat: Seat = 0;
  private names: [string, string] = ['Player', 'Friend'];

  private readonly balls: THREE.InstancedMesh;
  private readonly ropes: THREE.InstancedMesh;
  private readonly boardCanvas = document.createElement('canvas');
  private readonly boardTexture: THREE.CanvasTexture;
  private boardKey = '';
  private readonly buttonCenter = new THREE.Vector3();
  private readonly disposables: Array<{ dispose: () => void }> = [];

  private readonly scratch = createBola();
  private readonly tmpA = new THREE.Vector3();
  private readonly tmpB = new THREE.Vector3();
  private readonly tmpC = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpColor = new THREE.Color();

  constructor(callbacks: GolfCourseCallbacks) {
    this.callbacks = callbacks;
    this.group.name = 'golf-course';
    this.group.position.set(0, 0, COURSE_Z);

    this.buildFurniture();

    const ballMaterial = this.track(new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45 }));
    this.balls = new THREE.InstancedMesh(
      this.track(new THREE.SphereGeometry(BALL_RADIUS, 14, 10)),
      ballMaterial,
      2 * BOLAS_PER_PLAYER * 2,
    );
    const ropeMaterial = this.track(new THREE.MeshStandardMaterial({ color: 0xd8c9a3, roughness: 0.9 }));
    this.ropes = new THREE.InstancedMesh(
      this.track(new THREE.CylinderGeometry(ROPE_RADIUS, ROPE_RADIUS, 1, 5, 1, true)),
      ropeMaterial,
      2 * BOLAS_PER_PLAYER * BOLA_SEGMENTS,
    );
    // The bolas move every frame; a bounding sphere from their first positions would cull them.
    this.balls.frustumCulled = false;
    this.ropes.frustumCulled = false;
    this.group.add(this.balls, this.ropes);

    this.boardCanvas.width = BOARD_CANVAS_W;
    this.boardCanvas.height = BOARD_CANVAS_H;
    this.boardTexture = this.track(new THREE.CanvasTexture(this.boardCanvas));
    this.boardTexture.colorSpace = THREE.SRGBColorSpace;
    this.boardTexture.anisotropy = 4;
    const board = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(BOARD_W, BOARD_H)),
      this.track(new THREE.MeshBasicMaterial({ map: this.boardTexture, toneMapped: false })),
    );
    board.position.copy(BOARD_POS);
    // Faces the players, who look along +Z at the ladder.
    board.rotation.y = Math.PI;
    this.group.add(board);
    this.buttonCenter.set(
      BOARD_POS.x - ((BUTTON_RECT.x + BUTTON_RECT.w / 2) / BOARD_CANVAS_W - 0.5) * BOARD_W,
      BOARD_POS.y + (0.5 - (BUTTON_RECT.y + BUTTON_RECT.h / 2) / BOARD_CANVAS_H) * BOARD_H,
      BOARD_POS.z,
    );

    for (const seat of [0, 1] as const) {
      for (let index = 0; index < BOLAS_PER_PLAYER; index++) {
        const item: Item = {
          seat,
          index,
          body: createBola(),
          mode: 'rack',
          holder: null,
          reported: null,
          owed: 0,
          linger: 0,
          pin: new THREE.Vector3(),
          hover: 0,
        };
        this.rackPose(item, item.body);
        this.items.push(item);
      }
    }
    this.paintBalls();
    this.drawBolas();
    this.drawBoard();
  }

  private track<T extends { dispose: () => void }>(item: T): T {
    this.disposables.push(item);
    return item;
  }

  private buildFurniture(): void {
    const parts: THREE.BufferGeometry[] = [];
    const m = new THREE.Matrix4();
    const alongX = new THREE.Matrix4().makeRotationZ(Math.PI / 2);
    const white = 0xe8edf2;
    const dark = 0x1c2b3c;

    for (const side of [-1, 1]) {
      parts.push(
        colored(
          new THREE.CylinderGeometry(POST_RADIUS, POST_RADIUS, LADDER_TOP, 12),
          white,
          m.makeTranslation(side * RUNG_HALF_WIDTH, LADDER_TOP / 2, 0),
        ),
        colored(new THREE.BoxGeometry(0.05, 0.03, 0.62), white, m.makeTranslation(side * RUNG_HALF_WIDTH, 0.015, 0)),
      );
    }
    // Top rung gold (3 points), middle pale (2), bottom copper (1).
    const rungColors = [0xd97706, 0xcbd5e1, 0xfbbf24];
    RUNG_HEIGHTS.forEach((y, i) => {
      parts.push(
        colored(
          new THREE.CylinderGeometry(RUNG_RADIUS, RUNG_RADIUS, RUNG_HALF_WIDTH * 2, 12),
          rungColors[i],
          m.makeTranslation(0, y, 0).multiply(alongX),
        ),
      );
    });
    for (const seat of [0, 1] as const) {
      const x = this.rackX(seat);
      parts.push(
        colored(new THREE.CylinderGeometry(0.14, 0.14, 0.02, 20), dark, m.makeTranslation(x, 0.01, RACK_Z + 0.12)),
        colored(
          new THREE.CylinderGeometry(0.015, 0.015, RACK_BAR_Y, 10),
          dark,
          m.makeTranslation(x, RACK_BAR_Y / 2, RACK_Z + 0.12),
        ),
        colored(new THREE.BoxGeometry(0.02, 0.02, 0.13), dark, m.makeTranslation(x, RACK_BAR_Y - 0.02, RACK_Z + 0.06)),
        colored(
          new THREE.CylinderGeometry(RACK_BAR_RADIUS, RACK_BAR_RADIUS, RACK_PITCH * 3.2, 10),
          dark,
          m.makeTranslation(x, RACK_BAR_Y, RACK_Z).multiply(alongX),
        ),
      );
    }
    parts.push(colored(new THREE.BoxGeometry(2.6, 0.004, 0.05), 0x7dd3fc, m.makeTranslation(0, 0.003, TOSS_LINE_Z)));

    const merged = this.track(mergeGeometries(parts));
    parts.forEach((part) => part.dispose());
    const material = this.track(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.05 }));
    this.group.add(new THREE.Mesh(merged, material));
  }

  /** Seat 0 (the host) sits on the left facing the screens, so its rack is on that side too. */
  private rackX(seat: Seat): number {
    return seat === 0 ? -RACK_X : RACK_X;
  }

  private rackPose(item: Item, out: Bola): void {
    drapeBola(out, this.rackX(item.seat) + (item.index - 1) * RACK_PITCH, RACK_BAR_Y, RACK_Z, RACK_BAR_RADIUS);
  }

  /** A tidy place for a bola whose flight we did not see (or saw differently from its thrower). */
  private restPose(item: Item, rung: number): void {
    const side = item.seat === 0 ? -1 : 1;
    if (rung >= 1 && rung <= RUNG_HEIGHTS.length) {
      drapeBola(item.body, side * (0.08 + item.index * 0.09), RUNG_HEIGHTS[rung - 1], 0, RUNG_RADIUS);
    } else {
      layBolaOnGround(item.body, side * (0.3 + item.index * 0.08), 0.45 + item.index * 0.14);
    }
  }

  private paintBalls(): void {
    this.items.forEach((item, i) => {
      this.tmpColor.setHex(item.seat === this.localSeat ? COLOR_LOCAL : COLOR_REMOTE);
      this.balls.setColorAt(i * 2, this.tmpColor);
      this.balls.setColorAt(i * 2 + 1, this.tmpColor);
    });
    if (this.balls.instanceColor) this.balls.instanceColor.needsUpdate = true;
  }

  // --- What the app tells the course ---

  /** Which seat the local player is in, and both players' names by seat. */
  setPlayers(localSeat: Seat, names: readonly [string, string]): void {
    if (this.localSeat !== localSeat) {
      // Nothing the old seat was doing carries over.
      this.reset();
      this.localSeat = localSeat;
    }
    this.names = [names[0], names[1]];
    this.paintBalls();
  }

  /**
   * The score changed. Bolas the state says are back on the racks go back (after a moment, so
   * the last throw of a round can be seen), and ones it says have landed are put there.
   */
  setState(state: Readonly<GolfState>): void {
    const newGameStarted = state.game !== this.state.game;
    this.state = { ...state, rungs: [...state.rungs] };
    if (newGameStarted) this.reset();
    for (const item of this.items) {
      const rung = state.rungs[rungIndex(item.seat, item.index)];
      // Bolas the state has back on the racks follow by themselves (see update).
      if (rung !== -1 && (item.mode === 'rack' || (item.mode === 'landed' && item.linger > 0))) {
        this.restPose(item, rung);
        item.mode = 'landed';
        item.linger = 0;
      }
    }
  }

  /** Every bola back on its rack at once: a new game, or the course was switched off. */
  reset(): void {
    for (const item of this.items) {
      item.mode = 'rack';
      item.holder = null;
      item.reported = null;
      item.linger = 0;
      item.owed = 0;
    }
  }

  /** The friend picked a bola up (`hand`) or put it back (`null`). */
  applyRemoteHold(bola: number, hand: Hand | null): void {
    const item = this.find(this.remoteSeat, bola);
    if (!item || item.mode === 'flying' || item.mode === 'landed') return;
    if (hand) {
      item.mode = 'held';
      item.holder = { local: false, hand };
      this.hangFromHand(item);
    } else {
      item.mode = 'rack';
      item.holder = null;
    }
  }

  /** The friend threw a bola: fly it from the same numbers they did. */
  applyRemoteThrow(bola: number, p: readonly number[], v: readonly number[]): void {
    const item = this.find(this.remoteSeat, bola);
    if (!item || item.mode === 'landed') return;
    bolaFromWire(item.body, p, v);
    item.mode = 'flying';
    item.holder = null;
    item.reported = null;
    item.owed = 0;
  }

  /** The friend's bola came to rest for them. Ours follows when its own flight ends. */
  applyRemoteResult(bola: number, rung: number): void {
    const item = this.find(this.remoteSeat, bola);
    if (!item) return;
    if (item.mode === 'flying') {
      item.reported = rung;
    } else {
      this.restPose(item, rung);
      item.mode = 'landed';
      item.holder = null;
      item.linger = 0;
    }
  }

  /** The friend left: anything they were holding or had in the air goes back. */
  dropRemote(): void {
    for (const item of this.items) {
      if (item.seat !== this.remoteSeat) continue;
      if (item.mode === 'held' || item.mode === 'flying') {
        item.mode = 'rack';
        item.holder = null;
      }
    }
  }

  private get remoteSeat(): Seat {
    return this.localSeat === 0 ? 1 : 0;
  }

  private find(seat: Seat, bola: number): Item | null {
    return this.items.find((item) => item.seat === seat && item.index === bola) ?? null;
  }

  // --- Pointing, grabbing and throwing (the scene calls these; positions are in the room's frame) ---

  setLocalHand(hand: Hand, pos: THREE.Vector3 | null, quat: THREE.Quaternion | null): void {
    this.setHand(this.localHands[hand], pos, quat);
  }

  setRemoteHand(hand: Hand, pos: THREE.Vector3 | null, quat: THREE.Quaternion | null): void {
    this.setHand(this.remoteHands[hand], pos, quat);
  }

  private setHand(target: HandState, pos: THREE.Vector3 | null, quat: THREE.Quaternion | null): void {
    target.tracked = pos !== null && quat !== null;
    if (!pos || !quat) return;
    // In the palm, a little ahead of the wrist or the controller's grip.
    target.hold.set(0, -0.02, -0.06).applyQuaternion(quat).add(pos).sub(this.group.position);
  }

  private heldBy(source: GolfSource): Item | null {
    if (source === 'flat') return null;
    return this.items.find((item) => item.mode === 'held' && item.holder?.local === true && item.holder.hand === source) ?? null;
  }

  private grabbable(item: Item): boolean {
    return item.seat === this.localSeat && item.mode === 'rack' && canThrow(this.state, item.seat, item.index);
  }

  /** Where a bola on its rack can be grabbed: the top of its loop over the bar. */
  private grabPoint(item: Item, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.rackX(item.seat) + (item.index - 1) * RACK_PITCH, RACK_BAR_Y - 0.06, RACK_Z);
  }

  private raySphere(origin: THREE.Vector3, dir: THREE.Vector3, center: THREE.Vector3, radius: number): number | null {
    const oc = this.tmpC.subVectors(center, origin);
    const along = oc.dot(dir);
    if (along <= 0) return null;
    const missSq = oc.lengthSq() - along * along;
    if (missSq > radius * radius) return null;
    return along - Math.sqrt(radius * radius - missSq);
  }

  /** Records what `source` points at (one of the player's bolas, or New game); the distance to it, or null. */
  aim(source: GolfSource, origin: THREE.Vector3, dir: THREE.Vector3): number | null {
    let aim = this.aims.get(source);
    if (!aim) {
      aim = { item: null, button: false, origin: new THREE.Vector3(), dir: new THREE.Vector3() };
      this.aims.set(source, aim);
    }
    aim.item = null;
    aim.button = false;
    aim.origin.copy(origin).sub(this.group.position);
    aim.dir.copy(dir);
    if (this.heldBy(source)) return null;
    let best: number | null = null;
    for (const item of this.items) {
      if (!this.grabbable(item)) continue;
      const d = this.raySphere(aim.origin, dir, this.grabPoint(item, this.tmpA), BOLA_AIM_RADIUS);
      if (d !== null && (best === null || d < best)) {
        best = d;
        aim.item = item;
      }
    }
    const d = this.raySphere(aim.origin, dir, this.buttonCenter, BUTTON_AIM_RADIUS);
    if (d !== null && (best === null || d < best)) {
      best = d;
      aim.item = null;
      aim.button = true;
    }
    return best;
  }

  clearAim(source: GolfSource): void {
    this.aims.delete(source);
  }

  private nearBola(hand: Hand): Item | null {
    const state = this.localHands[hand];
    if (!state.tracked) return null;
    let best: Item | null = null;
    let bestDist = NEAR_GRAB_RADIUS;
    for (const item of this.items) {
      if (!this.grabbable(item)) continue;
      const d = this.grabPoint(item, this.tmpA).distanceTo(state.hold);
      if (d < bestDist) {
        bestDist = d;
        best = item;
      }
    }
    return best;
  }

  /**
   * A trigger, grip, pinch or mouse button went down; true when the course used it. A VR hand
   * picks a bola up, to be thrown by letting go mid-swing. The mouse cannot swing, so a click
   * on a bola lobs it at the ladder, at a height left to chance.
   */
  press(source: GolfSource): boolean {
    const aim = this.aims.get(source);
    if (aim?.button) {
      this.callbacks.onNewGame();
      return true;
    }
    if (source === 'flat') {
      if (!aim?.item) return false;
      this.throwFlat(aim.item, aim);
      return true;
    }
    if (this.heldBy(source)) return true;
    const item = this.nearBola(source) ?? aim?.item ?? null;
    if (!item) return false;
    item.mode = 'held';
    item.holder = { local: true, hand: source };
    this.history[source].length = 0;
    this.hangFromHand(item);
    this.callbacks.onHold(item.index, source);
    return true;
  }

  /** The button that picked a bola up was let go: a moving hand throws it, a still one puts it back. */
  release(source: GolfSource): void {
    const item = this.heldBy(source);
    if (!item || source === 'flat') return;
    const v = this.handVelocity(source, this.tmpA);
    const speed = v.length();
    if (speed < MIN_THROW_SPEED) {
      item.mode = 'rack';
      item.holder = null;
      this.callbacks.onHold(item.index, null);
      return;
    }
    const scale = Math.min(THROW_BOOST, MAX_THROW_SPEED / speed);
    const { v: bv } = item.body;
    bv[0] = v.x;
    bv[1] = v.y;
    bv[2] = v.z;
    for (let i = 0; i < BOLA_FLOATS; i++) bv[i] *= scale;
    this.launch(item);
  }

  /** Puts back anything the local player is holding (VR ended, tracking lost, course switched off). */
  releaseAll(): void {
    for (const item of this.items) {
      if (item.mode !== 'held' || !item.holder?.local) continue;
      item.mode = 'rack';
      item.holder = null;
      this.callbacks.onHold(item.index, null);
    }
  }

  /** True while the local player has a bola in a hand or in the air. */
  get busy(): boolean {
    return this.items.some((item) => item.seat === this.localSeat && (item.mode === 'held' || item.mode === 'flying'));
  }

  /** Where the ball in the holder's hand is. A friend whose hand we cannot see holds it up over their rack. */
  private pinFor(item: Item, out: THREE.Vector3): THREE.Vector3 {
    const hand = item.holder ? (item.holder.local ? this.localHands : this.remoteHands)[item.holder.hand] : null;
    return hand?.tracked ? out.copy(hand.hold) : this.grabPoint(item, out).setY(RACK_BAR_Y + 0.25);
  }

  private hangFromHand(item: Item): void {
    const from = this.pinFor(item, item.pin);
    layOutBola(item.body, [from.x, from.y, from.z], [from.x, from.y - ROPE_LENGTH, from.z]);
    item.owed = 0;
  }

  /** Speed of a local hand over the last few frames, in metres per second. */
  private handVelocity(hand: Hand, out: THREE.Vector3): THREE.Vector3 {
    const samples = this.history[hand];
    out.set(0, 0, 0);
    if (samples.length < 2) return out;
    const last = samples[samples.length - 1];
    let first = samples[samples.length - 2];
    for (let i = samples.length - 2; i >= 0; i--) {
      first = samples[i];
      if (last[0] - first[0] >= VELOCITY_WINDOW_SEC) break;
    }
    const dt = last[0] - first[0];
    if (dt < 1e-4) return out;
    return out.set((last[1] - first[1]) / dt, (last[2] - first[2]) / dt, (last[3] - first[3]) / dt);
  }

  /** Starts the flight from the numbers that also go to the friend, so both see the same one. */
  private launch(item: Item): void {
    const wire = bolaToWire(item.body);
    bolaFromWire(item.body, wire.p, wire.v);
    item.mode = 'flying';
    item.holder = null;
    item.reported = null;
    item.owed = 0;
    this.callbacks.onThrow(item.index, wire.p, wire.v);
  }

  /** The flatscreen throw: lobbed from in front of the camera at the ladder, give or take. */
  private throwFlat(item: Item, aim: Aim): void {
    const start = this.tmpA.copy(aim.origin).addScaledVector(aim.dir, 0.35);
    start.y -= 0.25;
    const target = this.tmpB.set(
      (Math.random() * 2 - 1) * (RUNG_HALF_WIDTH * 0.5),
      RUNG_HEIGHTS[0] - FLAT_SCATTER + Math.random() * (RUNG_HEIGHTS[2] - RUNG_HEIGHTS[0] + 2 * FLAT_SCATTER),
      0,
    );
    const vx = (target.x - start.x) / FLAT_FLIGHT_SEC;
    const vy = (target.y - start.y) / FLAT_FLIGHT_SEC + 0.5 * 9.81 * FLAT_FLIGHT_SEC;
    const vz = (target.z - start.z) / FLAT_FLIGHT_SEC;
    layOutBola(item.body, [start.x - ROPE_LENGTH / 2, start.y, start.z], [start.x + ROPE_LENGTH / 2, start.y, start.z]);
    const mid = (BOLA_PARTICLES - 1) / 2;
    for (let i = 0; i < BOLA_PARTICLES; i++) {
      // Thrown flat and spinning, like a real one.
      item.body.v[i * 3] = vx;
      item.body.v[i * 3 + 1] = vy;
      item.body.v[i * 3 + 2] = vz + ((i - mid) / mid) * FLAT_SPIN;
    }
    this.callbacks.onHold(item.index, null);
    this.launch(item);
  }

  // --- Per frame ---

  update(dtSec: number): void {
    const dt = Math.min(dtSec, 0.1);
    this.clock += dt;
    for (const hand of ['left', 'right'] as const) {
      const state = this.localHands[hand];
      if (!state.tracked) continue;
      const samples = this.history[hand];
      samples.push([this.clock, state.hold.x, state.hold.y, state.hold.z]);
      if (samples.length > HAND_HISTORY) samples.shift();
    }

    for (const item of this.items) {
      if (item.mode === 'held' && item.holder) {
        // The hand moves once a frame and the rope many times: carry the ball there smoothly.
        const to = this.pinFor(item, this.tmpB);
        item.owed += dt;
        const steps = Math.floor(item.owed / SIM_STEP_SEC);
        item.owed -= steps * SIM_STEP_SEC;
        for (let k = 1; k <= steps; k++) {
          const pin = this.tmpA.lerpVectors(item.pin, to, k / steps);
          stepBola(item.body, [pin.x, pin.y, pin.z]);
        }
        if (steps > 0) item.pin.copy(to);
      } else if (item.mode === 'flying') {
        item.owed += dt;
        while (item.owed >= SIM_STEP_SEC && item.mode === 'flying') {
          item.owed -= SIM_STEP_SEC;
          stepBola(item.body);
          if (bolaSettled(item.body)) this.land(item);
        }
      } else if (item.mode === 'landed') {
        // Once the round is over the bolas stay a moment where they landed, then go back.
        const backOnRack = this.state.rungs[rungIndex(item.seat, item.index)] === -1;
        item.linger = backOnRack ? item.linger + dt : 0;
        if (item.linger >= LINGER_SEC) {
          item.mode = 'rack';
          item.linger = 0;
        }
      } else if (item.mode === 'rack') {
        // Ease back onto the rack from wherever it was.
        this.rackPose(item, this.scratch);
        const k = 1 - Math.exp(-9 * dt);
        for (let i = 0; i < BOLA_FLOATS; i++) item.body.p[i] += (this.scratch.p[i] - item.body.p[i]) * k;
      }
      const aimed = [...this.aims.values()].some((aim) => aim.item === item);
      const near = (['left', 'right'] as const).some((hand) => !this.heldBy(hand) && this.nearBola(hand) === item);
      item.hover += ((aimed || near ? 1 : 0) - item.hover) * (1 - Math.exp(-18 * dt));
    }

    this.drawBolas();
    this.drawBoard();
  }

  private land(item: Item): void {
    const rung = hangingRung(item.body);
    item.mode = 'landed';
    item.linger = 0;
    if (item.seat === this.localSeat) {
      this.callbacks.onResult(item.index, rung);
    } else if (item.reported !== null && item.reported !== rung) {
      // Our copy of the flight ended differently: the thrower's result stands.
      this.restPose(item, item.reported);
    }
    item.reported = null;
  }

  private drawBolas(): void {
    const up = this.tmpC.set(0, 1, 0);
    this.items.forEach((item, n) => {
      const { p } = item.body;
      const ballScale = 1 + 0.35 * item.hover;
      for (let end = 0; end < 2; end++) {
        const o = end === 0 ? 0 : BOLA_FLOATS - 3;
        this.tmpMat.makeScale(ballScale, ballScale, ballScale).setPosition(p[o], p[o + 1], p[o + 2]);
        this.balls.setMatrixAt(n * 2 + end, this.tmpMat);
      }
      for (let i = 0; i < BOLA_SEGMENTS; i++) {
        const a = this.tmpA.set(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
        const b = this.tmpB.set(p[i * 3 + 3], p[i * 3 + 4], p[i * 3 + 5]);
        const len = a.distanceTo(b);
        b.sub(a);
        if (len > 1e-6) this.tmpQuat.setFromUnitVectors(up, b.multiplyScalar(1 / len));
        else this.tmpQuat.identity();
        a.addScaledVector(b, len / 2);
        this.tmpMat.compose(a, this.tmpQuat, this.tmpScale.set(1, Math.max(len, 1e-4), 1));
        this.ropes.setMatrixAt(n * BOLA_SEGMENTS + i, this.tmpMat);
      }
    });
    this.balls.instanceMatrix.needsUpdate = true;
    this.ropes.instanceMatrix.needsUpdate = true;
  }

  private drawBoard(): void {
    const s = this.state;
    const hoverButton = [...this.aims.values()].some((aim) => aim.button);
    const line = describeGolf(s, this.names, this.localSeat);
    const key = [s.scores, s.roundPoints, s.thrown, s.turn, s.winner, s.overtime, this.names, this.localSeat, hoverButton, line].join('|');
    if (key === this.boardKey) return;
    this.boardKey = key;
    const ctx = this.boardCanvas.getContext('2d');
    if (!ctx) return;
    const w = BOARD_CANVAS_W;
    const h = BOARD_CANVAS_H;
    const font = '"Segoe UI", system-ui, -apple-system, Roboto, sans-serif';

    ctx.fillStyle = '#0b1626';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(125, 211, 252, 0.6)';
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, w - 6, h - 6);

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#eaf3fc';
    ctx.font = `700 44px ${font}`;
    ctx.fillText('REDNECK GOLF', w / 2, 46);
    ctx.fillStyle = 'rgba(186, 212, 238, 0.9)';
    ctx.font = `26px ${font}`;
    ctx.fillText('top rung 3 · middle 2 · bottom 1 · first to exactly 21', w / 2, 92);

    // The seat whose rack is on the left as the players face the ladder is on the left here too.
    ([1, 0] as const).forEach((seat, column) => {
      const cx = w * (column === 0 ? 0.27 : 0.73);
      const mine = seat === this.localSeat;
      const active = s.winner === null ? s.turn === seat : s.winner === seat;
      if (active) {
        ctx.fillStyle = s.winner === null ? 'rgba(52, 211, 153, 0.16)' : 'rgba(251, 191, 36, 0.22)';
        ctx.beginPath();
        ctx.roundRect(cx - 170, 122, 340, 262, 20);
        ctx.fill();
      }
      ctx.fillStyle = mine ? '#38bdf8' : '#a78bfa';
      ctx.font = `600 34px ${font}`;
      ctx.fillText((mine ? 'You' : this.names[seat]).slice(0, 16), cx, 156, 320);
      ctx.fillStyle = '#ffffff';
      ctx.font = `700 132px ${font}`;
      ctx.fillText(String(s.scores[seat]), cx, 256);
      ctx.fillStyle = 'rgba(206, 226, 246, 0.95)';
      ctx.font = `30px ${font}`;
      const over = !s.overtime && s.scores[seat] + s.roundPoints[seat] > 21;
      ctx.fillText(over ? `+${s.roundPoints[seat]} this round · over 21` : `+${s.roundPoints[seat]} this round`, cx, 352, 320);
    });

    ctx.textAlign = 'left';
    ctx.fillStyle = s.winner !== null ? '#fbbf24' : '#34d399';
    ctx.font = `600 34px ${font}`;
    ctx.fillText(line, 28, BUTTON_RECT.y + BUTTON_RECT.h / 2, BUTTON_RECT.x - 48);

    ctx.beginPath();
    ctx.roundRect(BUTTON_RECT.x, BUTTON_RECT.y, BUTTON_RECT.w, BUTTON_RECT.h, 16);
    ctx.fillStyle = hoverButton ? '#24405c' : '#0c4a6e';
    ctx.fill();
    if (hoverButton) {
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 6;
      ctx.stroke();
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#eaf3fc';
    ctx.font = `600 34px ${font}`;
    ctx.fillText('New game', BUTTON_RECT.x + BUTTON_RECT.w / 2, BUTTON_RECT.y + BUTTON_RECT.h / 2);

    this.boardTexture.needsUpdate = true;
  }

  /** Summary for diagnostics and tests. */
  get snapshot(): { bolas: Array<{ seat: number; index: number; mode: Mode; ball: number[] }>; board: string } {
    return {
      bolas: this.items.map((item) => ({
        seat: item.seat,
        index: item.index,
        mode: item.mode,
        ball: [item.body.p[0], item.body.p[1], item.body.p[2] + COURSE_Z],
      })),
      board: describeGolf(this.state, this.names, this.localSeat),
    };
  }

  /** Where a bola can be picked from its rack, in the room's frame (for automated tests). */
  grabPosition(seat: Seat, bola: number): number[] | null {
    const item = this.find(seat, bola);
    return item ? this.grabPoint(item, new THREE.Vector3()).add(this.group.position).toArray() : null;
  }

  /** The New game button on the scoreboard, in the room's frame (for automated tests). */
  get newGamePosition(): number[] {
    return this.buttonCenter.clone().add(this.group.position).toArray();
  }

  dispose(): void {
    this.balls.dispose();
    this.ropes.dispose();
    this.disposables.forEach((d) => d.dispose());
    this.disposables.length = 0;
  }
}
