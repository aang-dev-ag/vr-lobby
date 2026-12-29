import * as THREE from 'three';
import {
  RACK_PAGE_SIZE,
  cartKey,
  layoutShelf,
  type CartState,
  type ConsoleCart,
  type GameEntry,
  type TvState,
  type TvTone,
} from './library.ts';

export type Hand = 'left' | 'right';
/** Who is pointing or grabbing: a VR hand, or the mouse in the flatscreen view. */
export type PointerSourceId = Hand | 'flat';

export interface GameDeskCallbacks {
  /** The local player picked a cartridge up, put it back, or pushed it into the console. */
  onCartridge: (cart: ConsoleCart, state: CartState, hand: Hand | undefined) => void;
}

interface Cart {
  key: string;
  owner: number;
  appId: number;
  name: string;
  shared: boolean;
  slot: number;
  state: CartState;
  /** Set while `state === 'held'`. */
  holder: { local: boolean; hand: Hand } | null;
  group: THREE.Group;
  body: THREE.MeshStandardMaterial;
  labelCanvas: HTMLCanvasElement;
  labelTexture: THREE.CanvasTexture;
  labelMaterial: THREE.MeshBasicMaterial;
  hover: number;
  placed: boolean;
}

interface HandPose {
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  tracked: boolean;
}

/** An arrow in front of a rack that has more cartridges than fit on it. */
interface Pager {
  side: number;
  delta: number;
  mesh: THREE.Mesh;
  hover: number;
}

interface Aim {
  cart: Cart | null;
  console: boolean;
  pager: Pager | null;
}

// The desk stands between the two seats and the big screens, low enough not to hide them.
const DESK_TOP_Y = 0.92;
const DESK_CENTER_Z = 1.2;
const DESK_WIDTH = 2.3;
const DESK_DEPTH = 0.72;
/** The floor the game table covers. World objects pass through it, so what is put into the room keeps clear. */
export const DESK_FOOTPRINT = { halfWidth: DESK_WIDTH / 2, minZ: DESK_CENTER_Z - DESK_DEPTH / 2, maxZ: DESK_CENTER_Z + DESK_DEPTH / 2 } as const;

/** The point the whole table stands on, and its bounds around it: what it is moved by. */
export const DESK_PIVOT: Readonly<[number, number, number]> = [0, 0, DESK_CENTER_Z];
/**
 * `height`: what a ray has to meet to point at the table, its top with the cartridges. `handle`: over the
 * TV, where its handle stands; a box up to there would catch rays that pass above the table.
 */
export const DESK_BOUNDS: Readonly<{ width: number; height: number; depth: number; handle: number }> = { width: DESK_WIDTH, height: 1.02, depth: DESK_DEPTH, handle: 1.22 };

const CART_W = 0.07;
const CART_H = 0.105;
const CART_D = 0.012;
const LABEL_W = 128;
const LABEL_H = 192;

const RACK_COLUMNS = 9;
const RACK_TIERS = RACK_PAGE_SIZE / RACK_COLUMNS;
const RACK_PITCH_X = 0.085;
const RACK_CENTER_X = 0.63;
const RACK_FRONT_Z = 1.44;
const RACK_TIER_DEPTH = 0.13;
const RACK_TIER_RISE = 0.075;
const RACK_TILT_RAD = -0.45;

const CONSOLE_POS = new THREE.Vector3(0, DESK_TOP_Y + 0.035, 1.32);
const CONSOLE_SLOT = new THREE.Vector3(0, DESK_TOP_Y + 0.07 + 0.032, 1.32);
const CONSOLE_AIM_RADIUS = 0.17;
const CONSOLE_DROP_RADIUS = 0.2;
const CART_AIM_RADIUS = 0.05;
const NEAR_GRAB_RADIUS = 0.11;
const PAGER_OFFSET_X = 0.3;
const PAGER_AIM_RADIUS = 0.04;

const TV_W = 0.48;
const TV_H = 0.27;
const TV_CANVAS_W = 640;
const TV_CANVAS_H = 360;

const COLOR_LOCAL = 0x2a7fa8;
const COLOR_REMOTE = 0x6d56b8;
const COLOR_SHARED = 0x34d399;
const TONE_COLORS: Record<TvTone, string> = { idle: '#7dd3fc', info: '#7dd3fc', warn: '#fbbf24', go: '#34d399' };

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = `${lines[maxLines - 1].replace(/.{0,2}$/, '')}…`;
  }
  return lines;
}

/**
 * A cartridge box in three draw calls instead of six: its four plain sides (one material) are
 * joined, then come the label (+Z) and the back (-Z). With full racks that halves the scene's draws.
 */
export function makeCartGeometry(): THREE.BoxGeometry {
  const geometry = new THREE.BoxGeometry(CART_W, CART_H, CART_D);
  // BoxGeometry lists its faces +x, -x, +y, -y, +z, -z with six indices each.
  geometry.clearGroups();
  geometry.addGroup(0, 24, 0);
  geometry.addGroup(24, 6, 1);
  geometry.addGroup(30, 6, 2);
  return geometry;
}

/**
 * A desk with a game console, a small TV and two racks of game cartridges (one per player,
 * each player's rack in front of their own seat). Cartridges can be picked up and dropped on
 * the console. This class only renders and tracks where each cartridge is; deciding whether a
 * game launches lives in library.ts, and telling the other player lives in main.ts.
 */
export class GameDesk {
  readonly group = new THREE.Group();

  private readonly callbacks: GameDeskCallbacks;
  private readonly carts = new Map<string, Cart>();
  private readonly art = new Map<number, HTMLImageElement>();
  private readonly aims = new Map<PointerSourceId, Aim>();
  private readonly localHands: Record<Hand, HandPose> = {
    left: { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), tracked: false },
    right: { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), tracked: false },
  };
  private readonly remoteHands: Record<Hand, HandPose> = {
    left: { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), tracked: false },
    right: { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), tracked: false },
  };
  private readonly localHead = new THREE.Vector3(0, 1.5, 2);
  private readonly remoteHead = new THREE.Vector3(0, 1.5, 2);
  private localPeerId = 0;
  private remotePeerId = 1;
  private localGames: GameEntry[] | null = null;
  private remoteGames: GameEntry[] | null = null;

  private readonly cartGeometry = makeCartGeometry();
  private readonly cartBackMaterial = new THREE.MeshStandardMaterial({ color: 0x151c26, roughness: 0.7 });
  private readonly disposables: Array<{ dispose: () => void }> = [this.cartGeometry, this.cartBackMaterial];

  private readonly tvCanvas: HTMLCanvasElement;
  private readonly tvTexture: THREE.CanvasTexture;
  private readonly led: THREE.MeshBasicMaterial;
  private tv: TvState = { appId: null, headline: '', detail: '', tone: 'idle' };
  private tvKey = '';
  private tvDirty = true;
  private readonly rackSteps: Array<{ side: number; tier: number; mesh: THREE.Mesh }> = [];
  private readonly pagers: Pager[] = [];
  /** Page each rack shows, by side (-1 left, 1 right). Each player turns pages for themselves. */
  private readonly pages = new Map<number, number>([[-1, 0], [1, 0]]);
  private names: [string, string] = ['', ''];
  private readonly plates: Array<{ canvas: HTMLCanvasElement; texture: THREE.CanvasTexture; text: string }> = [];

  private readonly tmpPos = new THREE.Vector3();
  private readonly localOrigin = new THREE.Vector3();
  private readonly localDir = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler();

  constructor(callbacks: GameDeskCallbacks) {
    this.callbacks = callbacks;
    this.group.name = 'game-desk';

    this.tvCanvas = document.createElement('canvas');
    this.tvCanvas.width = TV_CANVAS_W;
    this.tvCanvas.height = TV_CANVAS_H;
    this.tvTexture = new THREE.CanvasTexture(this.tvCanvas);
    this.tvTexture.colorSpace = THREE.SRGBColorSpace;
    this.led = new THREE.MeshBasicMaterial({ color: TONE_COLORS.idle });
    this.disposables.push(this.tvTexture, this.led);

    this.buildFurniture();
  }

  private track<T extends { dispose: () => void }>(item: T): T {
    this.disposables.push(item);
    return item;
  }

  private box(w: number, h: number, d: number, material: THREE.Material, x: number, y: number, z: number): THREE.Mesh {
    const mesh = new THREE.Mesh(this.track(new THREE.BoxGeometry(w, h, d)), material);
    mesh.position.set(x, y, z);
    this.group.add(mesh);
    return mesh;
  }

  private buildFurniture(): void {
    const wood = this.track(new THREE.MeshStandardMaterial({ color: 0x1c2b3c, roughness: 0.8, metalness: 0.05 }));
    const dark = this.track(new THREE.MeshStandardMaterial({ color: 0x0f1822, roughness: 0.9 }));
    const shell = this.track(new THREE.MeshStandardMaterial({ color: 0x3a4658, roughness: 0.55, metalness: 0.15 }));

    // Desk top and legs.
    this.box(DESK_WIDTH, 0.04, DESK_DEPTH, wood, 0, DESK_TOP_Y - 0.02, DESK_CENTER_Z);
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        this.box(
          0.05,
          DESK_TOP_Y - 0.04,
          0.05,
          dark,
          sx * (DESK_WIDTH / 2 - 0.06),
          (DESK_TOP_Y - 0.04) / 2,
          DESK_CENTER_Z + sz * (DESK_DEPTH / 2 - 0.06),
        );
      }
    }

    // One stepped rack per player, so every label is visible from the seats.
    for (const side of [-1, 1]) {
      for (let tier = 0; tier < RACK_TIERS; tier++) {
        const h = 0.02 + tier * RACK_TIER_RISE;
        const step = this.box(
          RACK_COLUMNS * RACK_PITCH_X + 0.04,
          h,
          RACK_TIER_DEPTH,
          dark,
          side * RACK_CENTER_X,
          DESK_TOP_Y + h / 2,
          RACK_FRONT_Z - tier * RACK_TIER_DEPTH,
        );
        step.visible = false;
        this.rackSteps.push({ side, tier, mesh: step });
      }
      // Name plate lying on the desk in front of the rack.
      const canvas = document.createElement('canvas');
      canvas.width = 512;
      canvas.height = 48;
      const texture = this.track(new THREE.CanvasTexture(canvas));
      texture.colorSpace = THREE.SRGBColorSpace;
      const plate = new THREE.Mesh(
        this.track(new THREE.PlaneGeometry(0.5, 0.047)),
        this.track(new THREE.MeshBasicMaterial({ map: texture, transparent: true })),
      );
      plate.rotation.x = -Math.PI / 2;
      plate.position.set(side * RACK_CENTER_X, DESK_TOP_Y + 0.002, RACK_FRONT_Z + RACK_TIER_DEPTH / 2 + 0.03);
      this.group.add(plate);
      this.plates.push({ canvas, texture, text: '' });
      for (const delta of [-1, 1]) this.buildPager(side, delta);
    }

    // Console: a low box with a cartridge slot on top and a status light on the front.
    this.box(0.3, 0.07, 0.22, shell, CONSOLE_POS.x, CONSOLE_POS.y, CONSOLE_POS.z);
    this.box(CART_W + 0.02, 0.012, CART_D + 0.016, dark, CONSOLE_POS.x, DESK_TOP_Y + 0.07, CONSOLE_POS.z);
    this.box(0.05, 0.008, 0.004, this.led, CONSOLE_POS.x - 0.1, CONSOLE_POS.y, CONSOLE_POS.z + 0.111);

    // TV behind the console, leaning back a little towards the players' eyes.
    const tv = new THREE.Group();
    tv.position.set(0, DESK_TOP_Y + 0.03 + TV_H / 2, 0.98);
    tv.rotation.x = -0.1;
    const bezel = new THREE.Mesh(this.track(new THREE.BoxGeometry(TV_W + 0.03, TV_H + 0.03, 0.03)), dark);
    bezel.position.z = -0.016;
    const screen = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(TV_W, TV_H)),
      this.track(new THREE.MeshBasicMaterial({ map: this.tvTexture })),
    );
    tv.add(bezel, screen);
    this.group.add(tv);
    this.box(0.16, 0.03, 0.1, dark, 0, DESK_TOP_Y + 0.015, 0.97);
  }

  private buildPager(side: number, delta: number): void {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#24405c';
      ctx.fillRect(0, 0, 64, 64);
      ctx.fillStyle = '#eaf3fc';
      ctx.beginPath();
      ctx.moveTo(32 + delta * 16, 32);
      ctx.lineTo(32 - delta * 12, 14);
      ctx.lineTo(32 - delta * 12, 50);
      ctx.fill();
    }
    const texture = this.track(new THREE.CanvasTexture(canvas));
    texture.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(
      this.track(new THREE.PlaneGeometry(0.055, 0.055)),
      this.track(new THREE.MeshBasicMaterial({ map: texture })),
    );
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(
      side * RACK_CENTER_X + delta * PAGER_OFFSET_X,
      DESK_TOP_Y + 0.003,
      RACK_FRONT_Z + RACK_TIER_DEPTH / 2 + 0.03,
    );
    mesh.visible = false;
    this.group.add(mesh);
    this.pagers.push({ side, delta, mesh, hover: 0 });
  }

  // --- Libraries -> cartridges ---

  /** Seat 0 (the host) sits on the left, so the host's rack is the left one for both players. */
  private sideOf(owner: number): number {
    return owner === Math.min(this.localPeerId, this.remotePeerId) ? -1 : 1;
  }

  private cartCount(side: number): number {
    let count = 0;
    for (const cart of this.carts.values()) if (this.sideOf(cart.owner) === side) count++;
    return count;
  }

  private pageCount(side: number): number {
    return Math.max(1, Math.ceil(this.cartCount(side) / RACK_PAGE_SIZE));
  }

  /** On its rack, but on a page that is not showing. */
  private offPage(cart: Cart): boolean {
    return cart.state === 'shelf' && Math.floor(cart.slot / RACK_PAGE_SIZE) !== this.pages.get(this.sideOf(cart.owner));
  }

  private turnPage(pager: Pager): void {
    const count = this.pageCount(pager.side);
    this.pages.set(pager.side, ((this.pages.get(pager.side) ?? 0) + pager.delta + count) % count);
    this.refreshPages();
  }

  /** Shows the arrows and page numbers a rack needs, and as many steps as it has rows. */
  private refreshPages(): void {
    for (const side of [-1, 1]) {
      const count = this.pageCount(side);
      const page = Math.min(this.pages.get(side) ?? 0, count - 1);
      this.pages.set(side, page);
      for (const pager of this.pagers) if (pager.side === side) pager.mesh.visible = count > 1;
      // Only as many rack steps as there are rows of cartridges, so a small library is not
      // sitting on an empty grandstand.
      const rows = Math.ceil(Math.min(this.cartCount(side), RACK_PAGE_SIZE) / RACK_COLUMNS);
      for (const step of this.rackSteps) if (step.side === side) step.mesh.visible = step.tier < rows;
    }
    this.drawPlates();
  }

  /** Player names for the plates in front of the racks. */
  setNames(localName: string, remoteName: string): void {
    this.names = [localName, remoteName];
    this.drawPlates();
  }

  private drawPlates(): void {
    const [localName, remoteName] = this.names;
    const texts = [`${localName}'s games`, `${remoteName}'s games`];
    const bySide = this.localPeerId <= this.remotePeerId ? texts : [texts[1], texts[0]];
    const haveGames =
      this.localPeerId <= this.remotePeerId
        ? [this.localGames !== null, this.remoteGames !== null]
        : [this.remoteGames !== null, this.localGames !== null];
    this.plates.forEach((plate, i) => {
      const side = i === 0 ? -1 : 1;
      const pages = this.pageCount(side);
      const suffix = pages > 1 ? `  ${(this.pages.get(side) ?? 0) + 1}/${pages}` : '';
      const text = haveGames[i] ? bySide[i].slice(0, 32) + suffix : '';
      if (plate.text === text) return;
      plate.text = text;
      const ctx = plate.canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, plate.canvas.width, plate.canvas.height);
      ctx.font = '600 30px -apple-system, "Segoe UI", Roboto, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = 'rgba(234, 243, 252, 0.85)';
      ctx.fillText(text, plate.canvas.width / 2, plate.canvas.height / 2);
      plate.texture.needsUpdate = true;
    });
  }

  /** `null` = that player's games are not loaded. Rebuilds the racks, keeping cartridges in use where they are. */
  setLibraries(
    local: ReadonlyArray<GameEntry> | null,
    remote: ReadonlyArray<GameEntry> | null,
    localPeerId: number,
    remotePeerId: number,
  ): void {
    this.localPeerId = localPeerId;
    this.remotePeerId = remotePeerId;
    this.localGames = local ? [...local] : null;
    this.remoteGames = remote ? [...remote] : null;

    const wanted = new Map<string, { owner: number; slot: number; appId: number; name: string; shared: boolean }>();
    const racks: Array<[number, ReadonlyArray<GameEntry> | null, ReadonlyArray<GameEntry> | null]> = [
      [localPeerId, local, remote],
      [remotePeerId, remote, local],
    ];
    for (const [owner, own, other] of racks) {
      if (!own) continue;
      layoutShelf(own, other).forEach((entry, slot) => {
        wanted.set(cartKey(owner, entry.appId), { owner, slot, ...entry });
      });
    }

    for (const [key, cart] of this.carts) {
      if (wanted.has(key)) continue;
      this.group.remove(cart.group);
      cart.body.dispose();
      cart.labelTexture.dispose();
      cart.labelMaterial.dispose();
      this.carts.delete(key);
      for (const aim of this.aims.values()) if (aim.cart === cart) aim.cart = null;
    }
    for (const [key, spec] of wanted) {
      let cart = this.carts.get(key);
      if (!cart) {
        cart = this.createCart(key, spec.owner, spec.appId, spec.name);
        this.carts.set(key, cart);
      }
      const relabel = cart.name !== spec.name || cart.shared !== spec.shared;
      cart.name = spec.name;
      cart.shared = spec.shared;
      cart.slot = spec.slot;
      this.styleCart(cart);
      if (relabel || !cart.placed) this.drawLabel(cart);
    }
    this.refreshPages();
    this.tvDirty = true;
  }

  /** The local player's games that have a cartridge (the ones worth fetching covers for). */
  displayedLocalGames(): GameEntry[] {
    const out: GameEntry[] = [];
    for (const cart of this.carts.values()) {
      if (cart.owner === this.localPeerId) out.push({ appId: cart.appId, name: cart.name });
    }
    return out;
  }

  private createCart(key: string, owner: number, appId: number, name: string): Cart {
    const labelCanvas = document.createElement('canvas');
    labelCanvas.width = LABEL_W;
    labelCanvas.height = LABEL_H;
    const labelTexture = new THREE.CanvasTexture(labelCanvas);
    labelTexture.colorSpace = THREE.SRGBColorSpace;
    const labelMaterial = new THREE.MeshBasicMaterial({ map: labelTexture });
    const body = new THREE.MeshStandardMaterial({ color: COLOR_LOCAL, roughness: 0.5, metalness: 0.1 });
    // Same order as the groups in makeCartGeometry().
    const mesh = new THREE.Mesh(this.cartGeometry, [body, labelMaterial, this.cartBackMaterial]);
    const group = new THREE.Group();
    group.add(mesh);
    this.group.add(group);
    return {
      key,
      owner,
      appId,
      name,
      shared: false,
      slot: 0,
      state: 'shelf',
      holder: null,
      group,
      body,
      labelCanvas,
      labelTexture,
      labelMaterial,
      hover: 0,
      placed: false,
    };
  }

  private styleCart(cart: Cart): void {
    const base = cart.owner === this.localPeerId ? COLOR_LOCAL : COLOR_REMOTE;
    cart.body.color.setHex(cart.shared ? COLOR_SHARED : base);
    cart.body.emissive.setHex(cart.shared ? 0x0f5a40 : 0x000000);
  }

  private drawLabel(cart: Cart): void {
    const ctx = cart.labelCanvas.getContext('2d');
    if (!ctx) return;
    const img = this.art.get(cart.appId);
    // Blue to magenta only: green is reserved for "you both have this".
    const hue = 200 + ((cart.appId * 47) % 140);
    const bg = ctx.createLinearGradient(0, 0, 0, LABEL_H);
    bg.addColorStop(0, `hsl(${hue} 45% 32%)`);
    bg.addColorStop(1, `hsl(${hue + 20} 50% 14%)`);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, LABEL_W, LABEL_H);

    const drawName = (top: number, height: number): void => {
      ctx.font = '700 17px -apple-system, "Segoe UI", Roboto, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f4f8fc';
      const lines = wrapText(ctx, cart.name, LABEL_W - 14, Math.max(1, Math.floor(height / 20)));
      const y0 = top + height / 2 - ((lines.length - 1) * 20) / 2;
      lines.forEach((line, i) => ctx.fillText(line, LABEL_W / 2, y0 + i * 20));
    };

    if (img && img.naturalWidth > 0 && img.naturalHeight >= img.naturalWidth) {
      // Portrait cover: fill the whole label.
      const scale = Math.max(LABEL_W / img.naturalWidth, LABEL_H / img.naturalHeight);
      const w = img.naturalWidth * scale;
      const h = img.naturalHeight * scale;
      ctx.drawImage(img, (LABEL_W - w) / 2, (LABEL_H - h) / 2, w, h);
    } else if (img && img.naturalWidth > 0) {
      // Wide banner: show it whole at the top, with the name underneath.
      const h = (LABEL_W * img.naturalHeight) / img.naturalWidth;
      ctx.drawImage(img, 0, 10, LABEL_W, h);
      drawName(10 + h, LABEL_H - 10 - h);
    } else {
      drawName(10, LABEL_H - 10);
    }
    // Top edge: green when both players have the game.
    ctx.fillStyle = cart.shared ? '#34d399' : cart.owner === this.localPeerId ? '#38bdf8' : '#a78bfa';
    ctx.fillRect(0, 0, LABEL_W, 8);
    cart.labelTexture.needsUpdate = true;
  }

  /** Sets a game's cover picture (a small data: URL image) on its cartridges and the TV. */
  setArt(appId: number, dataUrl: string): void {
    const img = new Image();
    img.onload = () => {
      this.art.set(appId, img);
      for (const cart of this.carts.values()) if (cart.appId === appId) this.drawLabel(cart);
      if (this.tv.appId === appId) this.tvDirty = true;
    };
    img.src = dataUrl;
  }

  // --- Where each cartridge belongs ---

  private slotPose(cart: Cart, outPos: THREE.Vector3, outQuat: THREE.Quaternion): void {
    const side = this.sideOf(cart.owner);
    const slot = cart.slot % RACK_PAGE_SIZE;
    const col = slot % RACK_COLUMNS;
    const tier = Math.floor(slot / RACK_COLUMNS);
    outPos.set(
      side * RACK_CENTER_X + (col - (RACK_COLUMNS - 1) / 2) * RACK_PITCH_X,
      DESK_TOP_Y + 0.02 + tier * RACK_TIER_RISE + CART_H * 0.46,
      RACK_FRONT_Z - tier * RACK_TIER_DEPTH,
    );
    outQuat.setFromEuler(this.tmpEuler.set(RACK_TILT_RAD, 0, 0));
  }

  private targetPose(cart: Cart, outPos: THREE.Vector3, outQuat: THREE.Quaternion): boolean {
    if (cart.state === 'console') {
      outPos.copy(CONSOLE_SLOT);
      outQuat.identity();
      return true;
    }
    if (cart.state === 'held' && cart.holder) {
      const hand = (cart.holder.local ? this.localHands : this.remoteHands)[cart.holder.hand];
      const head = cart.holder.local ? this.localHead : this.remoteHead;
      if (hand.tracked) {
        // Just beyond the fingers, upright, label turned towards whoever is holding it.
        outPos.set(0, 0.03, -0.09).applyQuaternion(hand.quat).add(hand.pos);
        outQuat.setFromEuler(this.tmpEuler.set(0, Math.atan2(head.x - outPos.x, head.z - outPos.z), 0));
        return true;
      }
      if (cart.holder.local) return false;
      // The friend's hand is not visible to us: hover over the rack slot instead.
      this.slotPose(cart, outPos, outQuat);
      outPos.y += 0.14;
      return true;
    }
    this.slotPose(cart, outPos, outQuat);
    return true;
  }

  // --- Pointing and grabbing (called by the scene) ---

  private heldBy(source: PointerSourceId): Cart | null {
    if (source === 'flat') return null;
    for (const cart of this.carts.values()) {
      if (cart.state === 'held' && cart.holder?.local && cart.holder.hand === source) return cart;
    }
    return null;
  }

  private raySphere(origin: THREE.Vector3, dir: THREE.Vector3, center: THREE.Vector3, radius: number): number | null {
    const oc = this.tmpVec.subVectors(center, origin);
    const along = oc.dot(dir);
    if (along <= 0) return null;
    const missSq = oc.lengthSq() - along * along;
    if (missSq > radius * radius) return null;
    return along - Math.sqrt(radius * radius - missSq);
  }

  /**
   * Records what `source` is pointing at and returns the distance along the ray to it, or
   * null. Empty-handed that is a cartridge or a page arrow; while carrying one it is the console.
   */
  aim(source: PointerSourceId, roomOrigin: THREE.Vector3, roomDir: THREE.Vector3): number | null {
    // The table may have been moved: everything on it is in its own frame.
    const origin = this.toLocal(this.localOrigin.copy(roomOrigin));
    const dir = this.localDir.copy(roomDir).applyQuaternion(this.tmpQuat.copy(this.group.quaternion).invert());
    const aim: Aim = { cart: null, console: false, pager: null };
    this.aims.set(source, aim);
    if (this.heldBy(source)) {
      const d = this.raySphere(origin, dir, CONSOLE_SLOT, CONSOLE_AIM_RADIUS);
      aim.console = d !== null;
      return d;
    }
    let best: number | null = null;
    for (const cart of this.carts.values()) {
      if (cart.state === 'held' || this.offPage(cart)) continue;
      const d = this.raySphere(origin, dir, cart.group.position, CART_AIM_RADIUS);
      if (d !== null && (best === null || d < best)) {
        best = d;
        aim.cart = cart;
      }
    }
    for (const pager of this.pagers) {
      if (!pager.mesh.visible) continue;
      const d = this.raySphere(origin, dir, pager.mesh.position, PAGER_AIM_RADIUS);
      if (d !== null && (best === null || d < best)) {
        best = d;
        aim.cart = null;
        aim.pager = pager;
      }
    }
    return best;
  }

  clearAim(source: PointerSourceId): void {
    this.aims.delete(source);
  }

  /** World pose of a local hand (controller grip or wrist), or null when it is not tracked. */
  setLocalHand(hand: Hand, pos: THREE.Vector3 | null, quat: THREE.Quaternion | null): void {
    this.setHand(this.localHands[hand], pos, quat);
  }

  setRemoteHand(hand: Hand, pos: THREE.Vector3 | null, quat: THREE.Quaternion | null): void {
    this.setHand(this.remoteHands[hand], pos, quat);
  }

  private setHand(target: HandPose, pos: THREE.Vector3 | null, quat: THREE.Quaternion | null): void {
    target.tracked = pos !== null && quat !== null;
    if (pos && quat) {
      this.toLocal(target.pos.copy(pos));
      target.quat.copy(this.group.quaternion).invert().multiply(quat);
    }
  }

  /** A point of the room in the table's frame, in place. */
  private toLocal(point: THREE.Vector3): THREE.Vector3 {
    return point.sub(this.group.position).applyQuaternion(this.tmpQuat.copy(this.group.quaternion).invert());
  }

  setHeads(localHead: THREE.Vector3, remoteHead: THREE.Vector3): void {
    this.toLocal(this.localHead.copy(localHead));
    this.toLocal(this.remoteHead.copy(remoteHead));
  }

  private nearCart(hand: Hand): Cart | null {
    const pose = this.localHands[hand];
    if (!pose.tracked) return null;
    let best: Cart | null = null;
    let bestDist = NEAR_GRAB_RADIUS;
    for (const cart of this.carts.values()) {
      if (cart.state === 'held' || this.offPage(cart)) continue;
      const d = cart.group.position.distanceTo(pose.pos);
      if (d < bestDist) {
        bestDist = d;
        best = cart;
      }
    }
    return best;
  }

  /**
   * A trigger, grip, pinch or mouse button went down. Returns true when a cartridge took it
   * (so it must not also click a screen). VR hands pick the cartridge up; the mouse, which
   * cannot carry, moves it straight to the console (or back to its rack).
   */
  press(source: PointerSourceId): boolean {
    const pager = this.aims.get(source)?.pager;
    if (pager) {
      this.turnPage(pager);
      return true;
    }
    if (source === 'flat') {
      const cart = this.aims.get('flat')?.cart;
      if (!cart) return false;
      if (cart.state === 'console') this.place(cart, 'shelf', undefined);
      else this.place(cart, 'console', undefined);
      return true;
    }
    if (this.heldBy(source)) return true;
    const cart = this.nearCart(source) ?? this.aims.get(source)?.cart ?? null;
    if (!cart || cart.state === 'held') return false;
    this.place(cart, 'held', source);
    return true;
  }

  /** The button that picked a cartridge up was let go: drop it on the console, or it goes back. */
  release(source: PointerSourceId): void {
    const cart = this.heldBy(source);
    if (!cart) return;
    const onConsole =
      this.aims.get(source)?.console === true || cart.group.position.distanceTo(CONSOLE_SLOT) < CONSOLE_DROP_RADIUS;
    this.place(cart, onConsole ? 'console' : 'shelf', undefined);
  }

  /** Puts back anything the local player is carrying (VR session ended, tracking lost). */
  releaseAll(): void {
    for (const hand of ['left', 'right'] as const) {
      const cart = this.heldBy(hand);
      if (cart) this.place(cart, 'shelf', undefined);
    }
  }

  private setState(cart: Cart, state: CartState, holder: Cart['holder']): void {
    if (state === 'console') {
      // One slot: whatever was in it goes back to its rack.
      for (const other of this.carts.values()) {
        if (other !== cart && other.state === 'console') {
          other.state = 'shelf';
          other.holder = null;
        }
      }
    }
    cart.state = state;
    cart.holder = state === 'held' ? holder : null;
  }

  private place(cart: Cart, state: CartState, hand: Hand | undefined): void {
    this.setState(cart, state, hand ? { local: true, hand } : null);
    this.callbacks.onCartridge({ owner: cart.owner, appId: cart.appId, name: cart.name }, state, hand);
  }

  /**
   * The friend moved a cartridge. Returns the cartridge when the change was applied, or null
   * when it was ignored (unknown cartridge, or we are holding it and win the tie).
   */
  applyRemote(owner: number, appId: number, state: CartState, hand: Hand | undefined): ConsoleCart | null {
    const cart = this.carts.get(cartKey(owner, appId));
    if (!cart) return null;
    if (cart.state === 'held' && cart.holder?.local) {
      // Both grabbed it at once: the lower peer id keeps it, and the other side sees the same.
      if (state !== 'held' || this.localPeerId < this.remotePeerId) return null;
    }
    this.setState(cart, state, state === 'held' ? { local: false, hand: hand ?? 'right' } : null);
    return { owner, appId, name: cart.name };
  }

  /** The friend left: anything they were carrying goes back to its rack. */
  dropRemoteHolds(): void {
    for (const cart of this.carts.values()) {
      if (cart.state === 'held' && cart.holder && !cart.holder.local) this.setState(cart, 'shelf', null);
    }
  }

  get tvState(): TvState {
    return this.tv;
  }

  /** The cartridge sitting in the console, if any. */
  get consoleCart(): ConsoleCart | null {
    for (const cart of this.carts.values()) {
      if (cart.state === 'console') return { owner: cart.owner, appId: cart.appId, name: cart.name };
    }
    return null;
  }

  hasCart(owner: number, appId: number): boolean {
    return this.carts.has(cartKey(owner, appId));
  }

  /** The cartridge the local player is carrying or pointing at (carrying wins). */
  get focus(): (GameEntry & { owner: number; held: boolean }) | null {
    let aimed: Cart | null = null;
    for (const cart of this.carts.values()) {
      if (cart.state === 'held' && cart.holder?.local) {
        return { appId: cart.appId, name: cart.name, owner: cart.owner, held: true };
      }
    }
    for (const aim of this.aims.values()) aimed = aimed ?? aim.cart;
    for (const hand of ['left', 'right'] as const) aimed = aimed ?? this.nearCart(hand);
    return aimed ? { appId: aimed.appId, name: aimed.name, owner: aimed.owner, held: false } : null;
  }

  /** Summary for diagnostics and tests. */
  get snapshot(): Array<{ key: string; name: string; state: CartState; shared: boolean; slot: number; showing: boolean; position: number[] }> {
    return [...this.carts.values()].map((c) => ({
      key: c.key,
      name: c.name,
      state: c.state,
      shared: c.shared,
      slot: c.slot,
      showing: !this.offPage(c),
      position: c.group.position.toArray(),
    }));
  }

  // --- Per frame ---

  setTv(state: TvState): void {
    const key = `${state.appId}|${state.tone}|${state.headline}|${state.detail}`;
    if (key === this.tvKey) return;
    this.tvKey = key;
    this.tv = state;
    this.tvDirty = true;
  }

  private drawTv(): void {
    const ctx = this.tvCanvas.getContext('2d');
    if (!ctx) return;
    const w = TV_CANVAS_W;
    const h = TV_CANVAS_H;
    const accent = TONE_COLORS[this.tv.tone];
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#0b1626');
    bg.addColorStop(1, '#122a40');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = accent;
    ctx.fillRect(0, h - 10, w, 10);

    let textLeft = 36;
    const img = this.tv.appId !== null ? this.art.get(this.tv.appId) : undefined;
    if (img && img.naturalWidth > 0) {
      const maxW = 190;
      const maxH = h - 70;
      const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
      const iw = img.naturalWidth * scale;
      const ih = img.naturalHeight * scale;
      ctx.drawImage(img, 30, (h - 10 - ih) / 2, iw, ih);
      textLeft = 30 + iw + 26;
    }
    const textWidth = w - textLeft - 30;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = accent;
    ctx.font = '700 40px -apple-system, "Segoe UI", Roboto, sans-serif';
    const head = wrapText(ctx, this.tv.headline, textWidth, 3);
    head.forEach((line, i) => ctx.fillText(line, textLeft, 40 + i * 46));
    ctx.fillStyle = '#eaf3fc';
    ctx.font = '500 27px -apple-system, "Segoe UI", Roboto, sans-serif';
    const top = 40 + head.length * 46 + 16;
    const maxLines = Math.max(1, Math.floor((h - 24 - top) / 34));
    wrapText(ctx, this.tv.detail, textWidth, maxLines).forEach((line, i) => ctx.fillText(line, textLeft, top + i * 34));

    this.tvTexture.needsUpdate = true;
    this.led.color.set(this.tv.tone === 'idle' ? '#3b4a5c' : accent);
  }

  update(dtSec: number): void {
    if (!this.group.visible) return;
    const highlighted = new Set<Cart>();
    for (const aim of this.aims.values()) if (aim.cart) highlighted.add(aim.cart);
    for (const hand of ['left', 'right'] as const) {
      if (this.heldBy(hand)) continue;
      const near = this.nearCart(hand);
      if (near) highlighted.add(near);
    }

    for (const pager of this.pagers) {
      const want = [...this.aims.values()].some((aim) => aim.pager === pager) ? 1 : 0;
      pager.hover += (want - pager.hover) * (1 - Math.exp(-18 * dtSec));
      pager.mesh.scale.setScalar(1 + 0.22 * pager.hover);
    }

    for (const cart of this.carts.values()) {
      cart.group.visible = !this.offPage(cart);
      if (this.targetPose(cart, this.tmpPos, this.tmpQuat)) {
        if (!cart.placed) {
          cart.group.position.copy(this.tmpPos);
          cart.group.quaternion.copy(this.tmpQuat);
          cart.placed = true;
        } else {
          const k = 1 - Math.exp(-(cart.state === 'held' ? 30 : 12) * dtSec);
          cart.group.position.lerp(this.tmpPos, k);
          cart.group.quaternion.slerp(this.tmpQuat, k);
        }
      }
      const want = highlighted.has(cart) && cart.state !== 'held' ? 1 : 0;
      cart.hover += (want - cart.hover) * (1 - Math.exp(-18 * dtSec));
      cart.group.scale.setScalar(1 + 0.22 * cart.hover);
    }

    if (this.tvDirty) {
      this.tvDirty = false;
      this.drawTv();
    }
  }

  dispose(): void {
    for (const cart of this.carts.values()) {
      cart.body.dispose();
      cart.labelTexture.dispose();
      cart.labelMaterial.dispose();
    }
    this.carts.clear();
    this.disposables.forEach((d) => d.dispose());
    this.disposables.length = 0;
  }
}

/**
 * Shrinks a cover picture to a small JPEG that fits in one control message, so the friend can
 * see labels for games they do not have. Returns base64 (no data: prefix), or null on failure.
 */
export async function makeCoverThumbnail(dataUrl: string, maxB64Length: number): Promise<string | null> {
  const img = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('not an image'));
      img.src = dataUrl;
    });
  } catch {
    return null;
  }
  if (img.naturalWidth === 0 || img.naturalHeight === 0) return null;
  const scale = Math.min(1, LABEL_H / Math.max(img.naturalWidth, img.naturalHeight), LABEL_W / Math.min(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.74, 0.5, 0.3]) {
    const b64 = canvas.toDataURL('image/jpeg', quality).split(',')[1] ?? '';
    if (b64 && b64.length <= maxB64Length) return b64;
  }
  return null;
}
