import * as THREE from 'three';
import { EMPTY_VIEW } from '../diag/diagnostics.ts';
import { paintPanel } from '../ui/paint.ts';
import { PALETTE } from '../ui/theme.ts';
import type { HandPose, Handedness } from './hands.ts';
import type { Aim, Grip } from '../ui/flatPanel.ts';
import { Face, WristAnchor } from './wrist.ts';
import { MENU_H, MENU_W } from './menu/cells.ts';
import { fetchBook, openBook } from './menu/book.ts';
import { INITIAL_UI, ROSTER_UI, viewRect, widgetAt, type MenuUi } from './menu/menuUi.ts';
import { valueAt } from './menu/slider.ts';
import type { MenuPage, MenuState, MenuTarget, MenuView } from './menu/types.ts';
import { paintWidgets, radiusOf, widgetKey, type Painters, type Widget } from './menu/widgets.ts';

export { viewRect };
export { backOfHand, backTurnedToFace } from './wrist.ts';
export type { MenuState, MenuTarget, MenuView } from './menu/types.ts';

const EMPTY_STATE: MenuState = {
  mic: { muted: false, paused: false },
  friend: { connected: false, name: 'Friend' },
  quick: [],
  talkLabel: 'Talk',
  talkStatus: '',
  talking: false,
  pictureLabel: 'Share what I see',
  pictureStatus: '',
  pictures: [],
  agent: { on: false, paired: false, link: 'off', count: 0 },
  clipboard: { target: null, note: '', items: [] },
  diagnostics: EMPTY_VIEW,
};

/** A widget's key without the numbers on a chip, which change by themselves. */
const steadyKey = (w: Widget): string => widgetKey(w.kind === 'chip' ? { ...w, detail: '' } : w);

/**
 * The lobby menu worn on the player's left wrist. Turning the back of that hand to the face
 * opens it above the hand, wherever the player is looking, and it stays until the hand turns
 * away again; the other hand points at something on it and pulls the trigger (or pinches).
 * The right wrist has the quick actions (quickMenu.ts).
 *
 * It shows one page at a time (menu/pages.ts, which come as menu/book.ts). The same class draws the copies that stand in the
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
  private readonly face: Face<MenuTarget>;
  /** The view that is painted and pointed at: `menu` on the wrist, maybe a single page in the room. */
  private view: MenuView = 'menu';
  private readonly anchor: WristAnchor;
  private readonly ui: MenuUi = { ...INITIAL_UI, roster: { ...ROSTER_UI } };
  private state: MenuState = EMPTY_STATE;
  /** The widgets as last laid out, for the view they were laid out for. */
  private laid: { view: MenuView; widgets: Widget[] } | null = null;
  /** What the canvas was last painted from: `steady` is all of it but the numbers on chips. */
  private painted: { widgets: Widget[]; steady: string } | null = null;

  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpOrigin = new THREE.Vector3();

  constructor(
    onPress: (target: MenuTarget) => void,
    worn = true,
  ) {
    void fetchBook();
    this.worn = worn;
    this.painters = { diag: null };
    this.onPress = onPress;
    this.face = new Face<MenuTarget>({
      size: { w: MENU_W, h: MENU_H },
      at: (x, y) => widgetAt(this.widgets(this.view), x / MENU_W, y / MENU_H)?.target ?? null,
      does: (target) => this.act(target),
      // A panel is pulled off as the trigger goes down, so that the same hold carries it away.
      grabs: (target, at) => {
        if (target.startsWith('slide:')) return this.slide(target, at);
        if (target.startsWith('pull:')) {
          this.face.cancel();
          this.act(target);
        }
        return null;
      },
      worn,
    });
    this.face.group.visible = !worn;
    this.anchor = new WristAnchor('left', this.face.group, this.face.heightM, 0x7dd3fc);
    this.object.add(this.face.group, this.anchor.band);
  }

  /** The hand the menu is open on, or null. */
  get side(): Handedness | null {
    return this.anchor.open ? 'left' : null;
  }

  /** The page the menu is on. It stays on it when closed. */
  get page(): MenuPage {
    return this.ui.page;
  }

  setState(state: MenuState): void {
    // A panel in the room is handed the same snapshot every frame.
    if (state === this.state) return;
    this.state = state;
    this.laid = null;
  }

  /** Where the middle of the open menu is, in the rig's frame; null while it is closed. */
  get position(): THREE.Vector3 | null {
    return this.anchor.open ? this.face.group.position : null;
  }

  /** What `renderView` paints; there is a canvas wherever there is a page. */
  get picture(): HTMLCanvasElement {
    return this.face.canvas!;
  }

  /** Where a target is right now in the rig's frame, for automated tests; null while it cannot be pressed. */
  targetPosition(target: MenuTarget): number[] | null {
    const r = this.widgets('menu').find((w) => w.target === target)?.rect;
    if (!r || !this.anchor.open) return null;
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
    const wasOpen = this.anchor.open;
    if (!this.anchor.update(dtSec, hands.left, headPos, busy.left)) {
      if (wasOpen) this.close();
      return;
    }
    this.face.group.visible = true;
    this.syncHover();
    this.draw('menu');
  }

  close(): void {
    this.anchor.close();
    this.face.cancel();
    this.face.clearAim();
    // It opens again on the same page, but not in the middle of a list.
    this.ui.roster.picked = null;
    this.ui.roster.asked = null;
    this.ui.clipboardView = null;
    this.ui.choosing = null;
    this.ui.armed = null;
    this.laid = null;
    this.face.group.visible = false;
    this.syncHover();
  }

  /** Closes the menu and takes the wrist band off (hands no longer tracked, VR ended). */
  hide(): void {
    this.close();
    this.anchor.hide();
  }

  /**
   * Points `side` at the menu with a ray of the rig's frame; the distance along it when it is on the panel,
   * else null.
   */
  aim(side: Handedness, origin: THREE.Vector3, direction: THREE.Vector3): number | null {
    if (!this.anchor.open || side === 'left') return null;
    this.object.updateWorldMatrix(true, false);
    const world = this.object.matrixWorld;
    const dist = this.face.aim(this.tmpOrigin.copy(origin).applyMatrix4(world), this.tmpDir.copy(direction).transformDirection(world));
    this.syncHover();
    return dist;
  }

  /** The pointing hand lost tracking. */
  clearAim(side: Handedness): void {
    if (side === this.side) return;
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
    if (side === undefined || side !== this.side) this.face.release();
  }

  /** A slider is held: its setting follows the pointer, a step at a time. */
  private slide(target: MenuTarget, from: Aim): Grip<MenuTarget> {
    let dist = from.dist;
    let sent: number | null = null;
    const move = (at: Aim | null): number => {
      const w = at && this.widgets(this.view).find((one) => one.target === target);
      if (!at || w?.kind !== 'slider') return dist;
      dist = at.dist;
      const value = valueAt(at.x, w.rect, w.range);
      if (value !== (sent ?? w.range.value)) {
        sent = value;
        this.onPress(`set:${target.slice('slide:'.length)}=${value}`);
      }
      return dist;
    };
    move(from);
    return { move };
  }

  /** Another page is before the player. */
  private entered(): void {
    const { ui } = this;
    ui.settingsPage = 0;
    ui.choosing = null;
    ui.roster = { ...ROSTER_UI };
    ui.clipboardView = null;
    ui.clipboardPage = 0;
    ui.pictureView = null;
    ui.picturePage = 0;
    // A photo that waits is what the page is opened for.
    if (openBook()?.roomPage(ui, this.state) === 'clipboard' && this.state.pictures.some((p) => p.unseen)) ui.clipboardTab = 'pictures';
    this.loadDiag('menu');
  }

  /** What only changes what the menu shows stays inside it. */
  private act(target: MenuTarget): void {
    // Of the two presses an action takes, the second has to come next.
    const armed = this.ui.armed;
    this.ui.armed = target.startsWith('arm:') ? target.slice('arm:'.length) : null;
    const own = this.navigate(target);
    if (this.ui.armed !== armed) this.laid = null;
    if (target.startsWith('open:')) this.laid = null;
    // A press that is passed on can end a question or the choosing, which shows at once too.
    if (own || target.startsWith('roster:')) this.laid = null;
    const opened = this.state.pictures.find((p) => p.unseen && target === `picture_view:${p.id}`);
    if (opened) this.onPress(`picture_seen:${opened.id}`);
    if (!own) this.onPress(target);
  }

  /** True when `target` was the menu's own business. */
  private navigate(target: MenuTarget): boolean {
    const [kind, value = ''] = target.split(':');
    const ui = this.ui;
    if (kind === 'tab') {
      ui.page = value as MenuPage;
      ui.ownSettings = false;
      this.entered();
    } else if (kind === 'own_tab') {
      ui.page = 'quick';
      ui.ownSettings = false;
      ui.ownTab = Number(value);
      this.entered();
    } else if (kind === 'own_sub') {
      ui.ownSubs = { ...ui.ownSubs, [ui.ownTab]: Number(value) };
      this.entered();
    } else if (kind === 'own_choose') {
      ui.choosing = value === '' ? null : target.slice('own_choose:'.length);
      ui.settingsPage = 0;
    } else if (kind === 'arm') {
      return true;
    } else if (kind === 'open') {
      // Setup is a window of its own.
      if (value === 'setup') return false;
      // Where every setting is in this menu, the page for it shows here.
      ui.page = 'quick';
      ui.ownSettings = Boolean(this.state.settings);
      this.entered();
      return false;
    } else if (target === 'own_settings') {
      ui.page = 'quick';
      ui.ownSettings = true;
      this.entered();
    } else if (kind === 'diag_tab') {
      ui.diagTab = value as MenuUi['diagTab'];
    } else if (kind === 'cfg_page') {
      ui.settingsPage = Math.max(0, ui.settingsPage + (value === 'next' ? 1 : -1));
    } else if (kind === 'cfg' || target === 'config_search') {
      // What it finds shows on the page of all settings, where that is in this menu.
      if (target === 'config_search' && this.state.own) {
        ui.page = 'quick';
        ui.ownSettings = Boolean(this.state.settings);
      }
      // Another page of the settings begins at its top; the press itself is the settings' business.
      if (value !== 'edit' && value !== 'done') ui.settingsPage = 0;
      return false;
    } else {
      const book = openBook();
      return book !== null && (book.navigateRoster(target, ui.roster, this.state) || book.navigateClipboard(target, ui, this.state));
    }
    return true;
  }

  private widgets(view: MenuView): Widget[] {
    const book = openBook();
    if (!book) return [];
    if (this.laid?.view !== view) {
      this.laid = { view, widgets: book.layoutMenu(view, this.ui, this.state, { worn: this.worn, diagReady: this.painters.diag !== null }) };
    }
    return this.laid.widgets;
  }

  /** The status page's drawing is fetched when the page is first shown; until then it has its tabs only. */
  private loadDiag(view: MenuView): void {
    if (this.painters.diag || (view === 'menu' ? openBook()?.roomPage(this.ui, this.state) : view) !== 'status') return;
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
    this.anchor.dispose();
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
    if (last && last.widgets === widgets) return false;
    let steady: string = view;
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
    this.painted = { widgets, steady };
    return painted;
  }
}
