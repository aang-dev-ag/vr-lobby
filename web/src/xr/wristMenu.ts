import * as THREE from 'three';
import { EMPTY_VIEW } from '../diag/diagnostics.ts';
import { FlatPanel, type Grip } from '../ui/flatPanel.ts';
import { LAYERS } from '../ui/layers.ts';
import { paintPanel } from '../ui/paint.ts';
import { PALETTE } from '../ui/theme.ts';
import { DEFAULT_COMFORT } from './comfort.ts';
import type { HandPose, Handedness } from './hands.ts';
import { navigateBridge } from './menu/bridgePage.ts';
import { MENU_H, MENU_W, pageCount } from './menu/cells.ts';
import { navigateClipboard } from './menu/clipboardPage.ts';
import { INITIAL_UI,  SCREENS_PER_PAGE, layoutMenu, viewRect, widgetAt, type MenuUi } from './menu/pages.ts';
import { navigateRoster, ROSTER_UI } from './menu/rosterPage.ts';
import type { MenuPage, MenuState, MenuTarget, MenuView, SettingsTab } from './menu/types.ts';
import { paintWidgets, radiusOf, widgetKey, type Painters, type Widget } from './menu/widgets.ts';

export { viewRect };
export type { MenuState, MenuTarget, MenuView, ScreenMenu } from './menu/types.ts';

/** Width of the menu in the room, in metres. */
const PANEL_W = 0.3;
const PANEL_H = (PANEL_W * MENU_H) / MENU_W;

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

const EMPTY_STATE: MenuState = {
  mic: { muted: false, paused: false },
  friend: { connected: false, name: 'Friend' },
  layout: 'co-watch',
  gameTable: true,
  gamesLabel: 'Load my games',
  gamesStatus: '',
  helperLabel: 'Update helper',
  helperStatus: '',
  bridge: { note: '', config: null },
  talkLabel: 'Talk',
  talkStatus: '',
  talking: false,
  pictureLabel: 'Share what I see',
  pictureStatus: '',
  pictures: [],
  agent: { on: false, paired: false, link: 'off', count: 0 },
  voices: false,
  savedGames: [],
  clipboard: { target: null, note: '', items: [] },
  screen: { status: '', sources: [], mouse: true, mouseStatus: '' },
  diagnostics: EMPTY_VIEW,
  settings: DEFAULT_COMFORT,
};

/** What a ray or a mouse does to the menu's canvas: the one pointer behaviour of flat panels. */
class Face extends FlatPanel<MenuTarget> {
  constructor(
    private readonly at: (x: number, y: number) => MenuTarget | null,
    private readonly does: (target: MenuTarget) => void,
    worn: boolean,
  ) {
    // Over the captions and notices, which are drawn through everything: the menu is nearer to the eye and has
    // to stay readable in front of them. Only the worn one is lit by the GPU.
    super({ layer: LAYERS.menu, alphaTest: 0, ...(worn ? { hoverCanvasSize: [MENU_W, MENU_H] } : {}) });
    this.surface.resize(PANEL_W, PANEL_H);
  }

  get mesh(): THREE.Mesh {
    return this.surface.mesh;
  }

  get target(): MenuTarget | null {
    return this.over;
  }

  /** Lets go without doing anything. */
  cancel(): void {
    this.dropPress();
    this.release();
  }

  paint(key: string, draw: (ctx: CanvasRenderingContext2D) => void): boolean {
    return this.surface.paint(key, MENU_W, MENU_H, draw);
  }

  patch(key: string, rect: Widget['rect'], draw: (ctx: CanvasRenderingContext2D) => void): boolean {
    return this.surface.patch(key, rect, draw);
  }

  light(rect: Widget['rect'] | null, radius?: number): void {
    this.surface.light(rect, radius, 6);
  }

  protected canvasSize(): { w: number; h: number } {
    return { w: MENU_W, h: MENU_H };
  }

  protected partAt(x: number, y: number): MenuTarget | null {
    return this.at(x, y);
  }

  protected activate(target: MenuTarget): void {
    this.does(target);
  }

  /** A panel is pulled off as the trigger goes down, so that the same hold carries it away. */
  protected override grab(target: MenuTarget): Grip<MenuTarget> | null {
    if (target.startsWith('pull:')) {
      this.dropPress();
      this.does(target);
    }
    return null;
  }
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

const toHead = new THREE.Vector3();
const back = new THREE.Vector3();
const wrist = new THREE.Quaternion();

/** A widget's key without the numbers on a chip, which change by themselves. */
const steadyKey = (w: Widget): string => widgetKey(w.kind === 'chip' ? { ...w, detail: '' } : w);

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

/**
 * The lobby menu worn on the player's wrists. Turning the back of either hand to the face
 * opens it above that hand, wherever the player is looking, and it stays until the hand turns
 * away again; the other hand points at something on it and pulls the trigger (or pinches).
 *
 * It shows one page at a time (menu/pages.ts). The same class draws the copies that stand in the
 * room: the whole menu, or one page of it, pulled off by its grip.
 *
 * Everything here is in the play-space rig's frame (the raw WebXR tracking frame), so walking
 * and snap-turning carry the menu along.
 */
export class WristMenu {
  readonly object = new THREE.Group();

  private readonly onPress: (target: MenuTarget) => void;
  /** False for the copy that draws a panel standing in the room. */
  private readonly worn: boolean;
  private readonly painters: Painters;
  private readonly thumbnails: ReadonlyMap<string, HTMLCanvasElement>;
  private readonly face: Face;
  /** The view that is painted and pointed at: `menu` on the wrist, maybe a single page in the room. */
  private view: MenuView = 'menu';
  private readonly bands: Record<Handedness, THREE.Mesh>;
  private readonly bandMaterial = new THREE.MeshBasicMaterial({ color: 0x7dd3fc, toneMapped: false });
  private readonly dwell: Record<Handedness, number> = { left: 0, right: 0 };
  private openSide: Handedness | null = null;
  private readonly ui: MenuUi = { ...INITIAL_UI, roster: { ...ROSTER_UI } };
  private state: MenuState = EMPTY_STATE;
  private selectedId: string;
  /** The widgets as last laid out, for the view they were laid out for. */
  private laid: { view: MenuView; widgets: Widget[] } | null = null;
  /** What the canvas was last painted from: `steady` is all of it but the numbers on chips. */
  private painted: { widgets: Widget[]; thumbnails: number; steady: string } | null = null;

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpOrigin = new THREE.Vector3();

  constructor(
    selectedId: string,
    thumbnails: ReadonlyMap<string, HTMLCanvasElement>,
    onPress: (target: MenuTarget) => void,
    worn = true,
  ) {
    this.worn = worn;
    this.selectedId = selectedId;
    this.thumbnails = thumbnails;
    this.painters = { thumbnail: (id) => thumbnails.get(id), diag: null };
    this.onPress = onPress;
    this.face = new Face(
      (x, y) => widgetAt(this.widgets(this.view), x / MENU_W, y / MENU_H)?.target ?? null,
      (target) => this.act(target),
      worn,
    );
    this.face.group.visible = !worn;

    const bandGeo = new THREE.TorusGeometry(0.031, 0.0035, 8, 32);
    this.bands = { left: new THREE.Mesh(bandGeo, this.bandMaterial), right: new THREE.Mesh(bandGeo, this.bandMaterial) };
    this.bands.left.visible = false;
    this.bands.right.visible = false;
    this.object.add(this.face.group, this.bands.left, this.bands.right);
  }

  /** The hand the menu is open on, or null. */
  get side(): Handedness | null {
    return this.openSide;
  }

  /** The page the menu is on. It stays on it when closed. */
  get page(): MenuPage {
    return this.ui.page;
  }

  setSelected(backdropId: string): void {
    if (backdropId === this.selectedId) return;
    this.selectedId = backdropId;
    this.laid = null;
  }

  setState(state: MenuState): void {
    // A panel in the room is handed the same snapshot every frame.
    if (state === this.state) return;
    this.state = state;
    this.laid = null;
  }

  /** Where the middle of the open menu is, in the rig's frame; null while it is closed. */
  get position(): THREE.Vector3 | null {
    return this.openSide ? this.face.group.position : null;
  }

  /** What `renderView` paints; there is a canvas wherever there is a page. */
  get picture(): HTMLCanvasElement {
    return this.face.canvas!;
  }

  /** Where a target is right now in the rig's frame, for automated tests; null while it cannot be pressed. */
  targetPosition(target: MenuTarget): number[] | null {
    const r = this.widgets('menu').find((w) => w.target === target)?.rect;
    if (!r || !this.openSide) return null;
    const { group, mesh } = this.face;
    group.updateMatrix();
    mesh.updateMatrix();
    const u = (r.x + r.w / 2) / MENU_W;
    const v = (r.y + r.h / 2) / MENU_H;
    // The plane is one unit across, scaled to its size.
    return new THREE.Vector3(u - 0.5, 0.5 - v, 0).applyMatrix4(mesh.matrix).applyMatrix4(group.matrix).toArray();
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
    this.face.group.visible = hand !== null;
    if (!hand) return;
    this.follow(hand, headPos, 1 - Math.exp(-FOLLOW_RATE * dtSec));
    this.syncHover();
    this.draw('menu');
  }

  close(): void {
    this.openSide = null;
    this.face.cancel();
    this.face.clearAim();
    // It opens again on the same page, but not in the middle of a list.
    this.ui.roster.picked = null;
    this.ui.roster.asked = null;
    this.ui.bridgePick = null;
    this.ui.clipboardView = null;
    this.laid = null;
    this.face.group.visible = false;
    this.dwell.left = this.dwell.right = 0;
    this.syncHover();
  }

  /** Closes the menu and takes the wrist bands off (hands no longer tracked, VR ended). */
  hide(): void {
    this.close();
    this.bands.left.visible = false;
    this.bands.right.visible = false;
  }

  /**
   * Points `side` at the menu with a ray of the rig's frame; the distance along it when it is on the panel,
   * else null.
   */
  aim(side: Handedness, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.openSide || side === this.openSide) return null;
    this.object.updateWorldMatrix(true, false);
    const world = this.object.matrixWorld;
    const dist = this.face.aim(this.tmpOrigin.copy(origin).applyMatrix4(world), this.tmpDir.copy(direction).transformDirection(world));
    this.syncHover();
    return dist;
  }

  /** The pointing hand lost tracking. */
  clearAim(side: Handedness): void {
    if (side === this.openSide) return;
    this.face.clearAim();
    this.syncHover();
  }

  /** For a menu that is not worn: draws `view` as it is now. True when the picture changed. */
  renderView(view: MenuView): boolean {
    this.view = view;
    this.loadDiag(view);
    return this.draw(view);
  }

  /** Points at `u`,`v` (0..1 from the top left) of a view that stands on its own; null: off it. */
  pointAtView(view: MenuView, at: { u: number; v: number } | null): void {
    this.view = view;
    const r = viewRect(view);
    this.face.pointAt(at && { x: r.x + at.u * r.w, y: r.y + at.v * r.h });
  }

  /** The trigger goes down on what is pointed at. */
  press(): void {
    this.face.cancel();
    this.face.press();
  }

  /** The trigger is let go: what is pointed at is pressed, if it is still what it went down on. `side`: of that trigger. */
  release(side?: Handedness): void {
    if (side === undefined || side !== this.openSide) this.face.release();
  }

  /** What only changes what the menu shows stays inside it. */
  private act(target: MenuTarget): void {
    const own = this.navigate(target);
    // A press that is passed on can end a question or the choosing, which shows at once too.
    if (own || target.startsWith('roster:')) this.laid = null;
    if (!own) this.onPress(target);
  }

  /** True when `target` was the menu's own business. */
  private navigate(target: MenuTarget): boolean {
    const [kind, value = ''] = target.split(':');
    const ui = this.ui;
    if (kind === 'tab') {
      ui.page = value as MenuPage;
      ui.roster = { ...ROSTER_UI };
      ui.bridgePick = null;
      ui.bridgePage = 0;
      ui.clipboardView = null;
      ui.clipboardPage = 0;
      ui.pictureView = null;
      ui.picturePage = 0;
      this.loadDiag('menu');
    } else if (kind === 'settings_tab') {
      ui.settingsTab = value as SettingsTab;
    } else if (kind === 'diag_tab') {
      ui.diagTab = value as MenuUi['diagTab'];
    } else if (kind === 'screen_page') {
      const last = pageCount(this.state.screen.sources.length, SCREENS_PER_PAGE) - 1;
      ui.screenPage = Math.min(last, Math.max(0, ui.screenPage + (value === 'next' ? 1 : -1)));
    } else {
      return navigateRoster(target, ui.roster, this.state) || navigateBridge(target, ui, this.state) || navigateClipboard(target, ui, this.state);
    }
    return true;
  }

  private widgets(view: MenuView): Widget[] {
    if (this.laid?.view !== view) {
      this.laid = { view, widgets: layoutMenu(view, this.ui, this.state, this.selectedId, { worn: this.worn, diagReady: this.painters.diag !== null }) };
    }
    return this.laid.widgets;
  }

  /** The status page's drawing is fetched when the page is first shown; until then it has its tabs only. */
  private loadDiag(view: MenuView): void {
    if (this.painters.diag || (view === 'menu' ? this.ui.page : view) !== 'status') return;
    void import('./diagDraw.ts').then(
      (module) => {
        this.painters.diag = module.drawDiagnosticsBody;
        this.laid = null;
      },
      (err: unknown) => console.warn('[vr-lobby] Could not load the status page:', err),
    );
  }

  dispose(): void {
    this.face.dispose();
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
    const panel = this.face.group;
    panel.position.lerp(this.tmpPos, t);
    // Object3D.lookAt works in world space; this frame is the rig's, so build the turn by hand.
    this.tmpMat.lookAt(headPos, panel.position, panel.up);
    panel.quaternion.setFromRotationMatrix(this.tmpMat);
  }

  /** What is pointed at, for the GPU to light, so that pointing never repaints the canvas. */
  get lit(): { rect: Widget['rect']; radius: number } | null {
    const target = this.face.target;
    const at = target ? this.widgets(this.view).find((w) => w.target === target) : undefined;
    return at ? { rect: at.rect, radius: radiusOf(at) } : null;
  }

  /** A panel in the room is lit by the screen that shows it (screen/virtualScreen.ts). */
  private syncHover(): void {
    if (!this.worn) return;
    const lit = this.lit;
    this.face.light(lit?.rect ?? null, lit?.radius);
  }

  /** True when it painted. */
  private draw(view: MenuView): boolean {
    const widgets = this.widgets(view);
    const last = this.painted;
    if (last && last.widgets === widgets && last.thumbnails === this.thumbnails.size) return false;
    let steady = `${view}|${this.thumbnails.size}`;
    let numbers = '';
    for (const w of widgets) {
      steady += `|${steadyKey(w)}`;
      if (w.kind === 'chip') numbers += `|${w.detail}`;
    }
    const key = steady + numbers;
    const at = { hover: null, pressed: null };
    const { x, y, w, h } = viewRect(view);
    const paint = (ctx: CanvasRenderingContext2D, shown: readonly Widget[]): void => {
      paintPanel(ctx, w, h, { x, y, edge: PALETTE.edge });
      paintWidgets(ctx, shown, this.painters, at);
    };
    const chips = last?.steady === steady ? widgets.filter((widget) => widget.kind === 'chip') : [];
    const painted =
      chips.length === 1 ? this.face.patch(key, chips[0]!.rect, (ctx) => paint(ctx, chips)) : this.face.paint(key, (ctx) => paint(ctx, widgets));
    this.painted = { widgets, thumbnails: this.thumbnails.size, steady };
    return painted;
  }
}
