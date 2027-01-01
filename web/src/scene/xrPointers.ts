import * as THREE from 'three';
import { yawFromQuat } from '../avatar/spatialTemplate.ts';
import type { ScreenHolds, ScreenRoom, ScreenTarget } from '../screen/screenRoom.ts';
import { ScrollLock } from '../xr/gamepad.ts';
import type { Handedness } from '../xr/hands.ts';
import { nextTalkButton } from '../xr/talkButton.ts';
import type { WristMenus } from '../xr/wristMenus.ts';
import { panelInSight } from './panelStack.ts';
import { makeLaser } from './pointerMeshes.ts';
import { rayHoldsAnchor, steadyAim } from './rayHold.ts';
import type { LobbySceneCallbacks, SceneGizmos, SceneInteractable, ScenePanel, ScreenButton, ScreenHit } from './types.ts';
import { otherHand, resolveHandedness } from './xrInputs.ts';

const SCROLL_NOTCHES_PER_SEC = 12;
/** Of the panel's pixels, 1024 across, with the stick pushed all the way. */
const PANEL_SCROLL_PX_PER_SEC = 1100;

interface PointerSource {
  hit: ScreenHit | null;
  /** The corner of one of our screens that the ray is on. */
  control: ScreenTarget | null;
  hitPoint: THREE.Vector3;
  rayOrigin: THREE.Vector3;
  tracked?: boolean; // Its ray's start is where the controller is now.
  rayDir: THREE.Vector3;
  /** World-space orientation of the pointer ray (`-Z` along `rayDir`). */
  rayQuat: THREE.Quaternion;
  /** Pointing at the wrist menu, which then takes this hand's buttons. */
  onMenu: boolean;
  /** Pointing at the agent's panel, which then takes them. */
  onPanel: boolean;
  /**
   * Where a button of this hand went down on a screen, while the ray has not yet left
   * CLICK_HOLD_RAD around it: the pointer is held there so the release lands on the same spot.
   */
  anchor: { hit: ScreenHit; point: THREE.Vector3 } | null;
  /** Where the ray last pointed among the screens; it stays there while the hand only shakes. */
  steady: THREE.Vector3;
}

export interface XRPointersHost {
  readonly scene: THREE.Scene;
  readonly xrRig: THREE.Group;
  readonly screens: ScreenRoom;
  readonly holds: ScreenHolds;
  readonly wristMenu: WristMenus;
  readonly callbacks: LobbySceneCallbacks;
  interactable(): SceneInteractable | null;
  gizmos(): SceneGizmos | null;
  agentPanel(): ScenePanel | null;
  readonly pressed: Map<string, ScreenHit>;
  getMoveHandSide(): Handedness;
  getPanelHeld(): Handedness | 'flat' | null;
  setPanelHeld(holder: Handedness | 'flat' | null): void;
  emitPointer(hit: ScreenHit | null): void;
  pulsePointer(): void;
}

/** Dual-hand WebXR ray pointers, lasers, triggers, talk buttons, screen/panel/gizmo/object presses, and stick scroll. */
export class XRPointers {
  readonly lasers: Record<Handedness, THREE.Line>;
  readonly sources: Record<Handedness, PointerSource> = {
    left: { hit: null, control: null, hitPoint: new THREE.Vector3(), rayOrigin: new THREE.Vector3(), rayDir: new THREE.Vector3(), rayQuat: new THREE.Quaternion(), onMenu: false, onPanel: false, anchor: null, steady: new THREE.Vector3() },
    right: { hit: null, control: null, hitPoint: new THREE.Vector3(), rayOrigin: new THREE.Vector3(), rayDir: new THREE.Vector3(), rayQuat: new THREE.Quaternion(), onMenu: false, onPanel: false, anchor: null, steady: new THREE.Vector3() },
  };
  /** Buttons currently held on a grabbable object rather than on a screen (`side:button`). */
  readonly grabs = new Set<string>();
  /** Which way the walking hand points, in the rig's frame; null while it has no ray. */
  moveHandYaw: number | null = null;
  /** Per hand: analog trigger state (see nextTriggerState) and whether WebXR reports a select. */
  readonly leftInput: Record<Handedness, { pulled: boolean | null; selected: boolean }> = {
    left: { pulled: null, selected: false },
    right: { pulled: null, selected: false },
  };
  private readonly talkButton: Record<Handedness, boolean | null> = { left: null, right: null };
  private readonly scrollLock = new ScrollLock();
  private scrollAccum = 0;
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpAim = new THREE.Vector3();

  constructor(private readonly host: XRPointersHost) {
    this.lasers = { left: makeLaser(), right: makeLaser() };
    host.scene.add(this.lasers.left, this.lasers.right);
  }

  /** Holding a cartridge or a button down on a screen or on the agent's panel. */
  handBusy(side: Handedness): boolean {
    if (this.host.getPanelHeld() === side) return true;
    if (this.host.pressed.has(`xr:${side}:left`) || this.host.pressed.has(`xr:${side}:right`)) return true;
    return (
      this.host.holds.has(side) ||
      this.host.gizmos()?.isHolding(side) === true ||
      this.grabs.has(`${side}:left`) ||
      this.grabs.has(`${side}:right`)
    );
  }

  trackedOrigin(side: Handedness): THREE.Vector3 | null {
    return this.sources[side].tracked ? this.sources[side].rayOrigin : null;
  }

  updateSource(
    frame: XRFrame,
    source: XRInputSource,
    refSpace: XRReferenceSpace,
    side: Handedness,
  ): void {
    const ps = this.sources[side];
    const laser = this.lasers[side];
    const rayPose = frame.getPose(source.targetRaySpace, refSpace);
    ps.onMenu = false;
    ps.onPanel = ps.tracked = false;
    ps.control = null;
    // The hand wearing the open menu is turned to the face, so its own ray points nowhere useful.
    if (!rayPose || this.host.wristMenu.wears(side)) {
      this.host.wristMenu.clearAim(side);
      ps.hit = null;
      laser.visible = false;
      this.host.interactable()?.clearAim(side);
      this.host.gizmos()?.clearAim(side);
      return;
    }
    const p = rayPose.transform.position;
    const o = rayPose.transform.orientation;
    if (side === this.host.getMoveHandSide()) this.moveHandYaw = yawFromQuat([o.x, o.y, o.z, o.w]);
    ps.rayOrigin.set(p.x, p.y, p.z);
    ps.tracked = true;
    this.tmpDir.set(0, 0, -1).applyQuaternion(this.tmpQuat.set(o.x, o.y, o.z, o.w));
    // The wrist menu lives in the tracking frame; the rest of the room is in world space.
    let menuDist: number | null = null;
    if (this.handBusy(side)) this.host.wristMenu.clearAim(side);
    else menuDist = this.host.wristMenu.aim(side, ps.rayOrigin, this.tmpDir);
    ps.rayOrigin.applyMatrix4(this.host.xrRig.matrixWorld);
    this.tmpDir.applyQuaternion(this.host.xrRig.quaternion);
    ps.rayDir.copy(this.tmpDir);
    ps.rayQuat.copy(this.tmpQuat).premultiply(this.host.xrRig.quaternion);
    if (menuDist !== null) {
      ps.onMenu = true;
      ps.hit = null;
      ps.hitPoint.copy(this.tmpDir).multiplyScalar(menuDist).add(ps.rayOrigin);
      this.host.interactable()?.clearAim(side);
      this.host.gizmos()?.clearAim(side);
      this.drawLaser(side);
      return;
    }
    if (this.aimAtGizmo(side, ps)) return;
    // A window in the room goes before what can be grabbed, but not before a screen that stands in front of it.
    // A hand that carries something, or drags on a screen, goes on doing so; one that holds the panel
    // reaches nothing else until it lets go.
    const holdsPanel = this.host.getPanelHeld() === side;
    let panelDist: number | null = null;
    if (holdsPanel) panelDist = this.host.agentPanel()?.intersect(ps.rayOrigin, this.tmpDir, true) ?? null;
    else if (!this.handBusy(side)) panelDist = panelInSight(this.host.agentPanel(), this.host.screens, ps.rayOrigin, this.tmpDir);
    if (panelDist !== null || holdsPanel) {
      ps.hit = null;
      this.host.interactable()?.clearAim(side);
      ps.onPanel = panelDist !== null;
      if (panelDist !== null) {
        ps.hitPoint.copy(this.tmpDir).multiplyScalar(panelDist).add(ps.rayOrigin);
        this.drawLaser(side);
      } else {
        laser.visible = false;
      }
      return;
    }
    // A hand that holds a screen's corner reaches nothing else until it lets go.
    if (this.host.holds.has(side)) {
      ps.hit = null;
      this.host.interactable()?.clearAim(side);
      return;
    }
    this.aimAtRoom(side, ps);
  }

  /** A hand that points at nothing this frame. */
  dropPointer(side: Handedness): void {
    const ps = this.sources[side];
    this.lasers[side].visible = false;
    ps.tracked = ps.onMenu = ps.onPanel = false;
    ps.hit = null;
    ps.control = null;
    this.host.wristMenu.clearAim(side);
    this.host.interactable()?.clearAim(side);
    this.host.gizmos()?.clearAim(side);
  }

  letGoWithHand(side: Handedness): void {
    for (const key of [...this.grabs]) {
      if (!key.startsWith(`${side}:`)) continue;
      this.grabs.delete(key);
      this.host.interactable()?.release(side);
    }
    for (const button of ['left', 'right'] as const) {
      this.host.holds.letGo(`${side}:${button}`);
      this.host.gizmos()?.release(side, button);
    }
  }

  dragHeldScreens(): void {
    for (const side of ['left', 'right'] as const) {
      const ps = this.sources[side];
      for (const button of ['left', 'right'] as const) {
        const distance = this.host.holds.drag(`${side}:${button}`, ps.rayOrigin, ps.rayDir);
        if (distance === null) continue;
        ps.hitPoint.copy(ps.rayDir).multiplyScalar(distance).add(ps.rayOrigin);
        this.drawLaser(side);
      }
    }
  }

  /**
   * Gives the panel's one pointer to the hand that holds something on it, else to one that aims at it, the
   * right one first. True while a hand aims at it.
   */
  updatePanelPointer(): boolean {
    const panel = this.host.agentPanel();
    if (!panel) return false;
    const { left, right } = this.sources;
    const panelHeld = this.host.getPanelHeld();
    const held = panelHeld === 'left' || panelHeld === 'right' ? this.sources[panelHeld] : null;
    const source = held ? (held.onPanel ? held : null) : right.onPanel ? right : left.onPanel ? left : null;
    if (source) panel.aim(source.rayOrigin, source.rayDir);
    else panel.clearAim();
    return left.onPanel || right.onPanel;
  }

  applyScroll(turnX: number, scrollY: number, turnSide: Handedness, onPanel: boolean, dtSec: number): number {
    const nextTurnX = this.scrollLock.turn(turnX, scrollY, onPanel, this.sources[turnSide].hit);
    if (onPanel && !this.sources[turnSide].hit && scrollY !== 0) {
      this.host.agentPanel()?.scroll(scrollY * PANEL_SCROLL_PX_PER_SEC * dtSec);
    }
    return nextTurnX;
  }

  updateOutput(scrollSide: Handedness, scrollY: number, dtSec: number): void {
    // Prefer a hand that is holding a button, then the right hand.
    let active: Handedness | null = null;
    for (const side of ['right', 'left'] as const) {
      if (this.host.pressed.has(`xr:${side}:left`) || this.host.pressed.has(`xr:${side}:right`)) {
        active = side;
        break;
      }
    }
    if (!active) {
      active = this.sources.right.hit ? 'right' : this.sources.left.hit ? 'left' : null;
    }
    const hit = active ? this.sources[active].hit : null;
    this.host.emitPointer(hit);

    const scrollHit = this.sources[scrollSide].hit;
    if (scrollHit && scrollY !== 0) {
      this.scrollAccum += -scrollY * SCROLL_NOTCHES_PER_SEC * dtSec;
      if (Math.abs(this.scrollAccum) >= 0.25) {
        this.host.callbacks.onScreenScroll?.(scrollHit, this.scrollAccum);
        this.scrollAccum = 0;
      }
    } else {
      this.scrollAccum = 0;
    }
  }

  onXRSelect(ev: XRInputSourceEvent, down: boolean): void {
    const side = resolveHandedness(ev.inputSource.handedness);
    if (side) this.setLeftInput(side, { selected: down });
  }

  /**
   * The left button is down while the trigger is pulled far enough or WebXR reports a select.
   * On some controllers (Valve Index) select only fires at the trigger's physical click.
   */
  setLeftInput(side: Handedness, change: { pulled?: boolean | null; selected?: boolean }): void {
    const state = this.leftInput[side];
    const wasDown = state.pulled === true || state.selected;
    Object.assign(state, change);
    const down = state.pulled === true || state.selected;
    if (down !== wasDown) this.onXRButton(side, 'left', down);
  }

  setTalkButton(side: Handedness, pressed: boolean | null): void {
    const was = this.talkButton[side];
    const now = nextTalkButton(was, pressed);
    this.talkButton[side] = now;
    if ((now === true) !== (was === true)) {
      const ps = this.sources[side];
      const other = this.sources[otherHand(side)];
      const aimed = ps.hit ?? (!ps.onPanel && !ps.onMenu ? other.hit : null);
      this.host.callbacks.onTalkButton?.(side, now === true, aimed ? { ...aimed } : null);
    }
  }

  onXRButton(side: Handedness, button: ScreenButton, down: boolean): void {
    const key = `xr:${side}:${button}`;
    if (down && this.pressOnGizmoMenuOrPanel(side, button)) return;
    if (!down && button === 'left') this.host.wristMenu.release(side);
    if (!down && this.host.gizmos()?.release(side, button)) return;
    if (!down && button === 'left' && this.host.getPanelHeld() === side) {
      this.host.setPanelHeld(null);
      this.host.agentPanel()?.release();
      return;
    }
    // Trigger, pinch or grip on a cartridge picks it up; letting go drops it.
    const grabKey = `${side}:${button}`;
    if (!down && this.host.holds.letGo(grabKey)) return;
    const control = this.sources[side].control;
    if (down && control) {
      this.host.holds.press(grabKey, control, this.sources[side].rayOrigin, this.sources[side].rayDir);
      return;
    }
    if (down && this.host.interactable()?.press(side)) {
      this.grabs.add(grabKey);
      return;
    }
    if (!down && this.grabs.delete(grabKey)) {
      if (![...this.grabs].some((k) => k.startsWith(`${side}:`))) this.host.interactable()?.release(side);
      return;
    }
    if (down) {
      const ps = this.sources[side];
      const hit = ps.hit;
      if (!hit) return;
      this.host.pressed.set(key, { ...hit });
      ps.anchor = { hit: { ...hit }, point: ps.hitPoint.clone() };
      this.host.pulsePointer();
      this.host.callbacks.onScreenButton?.(hit, button, true);
    } else {
      const start = this.host.pressed.get(key);
      if (!start) return;
      this.host.pressed.delete(key);
      // Release where the pointer is now if it is still on the same screen (drag), else where it started.
      const now = this.sources[side].hit;
      this.host.callbacks.onScreenButton?.(
        now && now.screen === start.screen && now.id === start.id ? now : start,
        button,
        false,
      );
      if (!this.handBusy(side)) this.sources[side].anchor = null;
    }
  }

  clearAll(): void {
    for (const side of ['left', 'right'] as const) {
      this.lasers[side].visible = false;
      this.sources[side].tracked = false;
      this.sources[side].hit = null;
      this.sources[side].control = null;
      this.sources[side].onMenu = false;
      this.sources[side].onPanel = false;
      this.sources[side].anchor = null;
      this.host.interactable()?.clearAim(side);
      this.host.gizmos()?.clearAim(side);
      this.leftInput[side] = { pulled: null, selected: false };
      // Not a release: the app is told that the session ended.
      this.talkButton[side] = null;
    }
    // Off the panel first, so that letting go presses nothing.
    this.host.agentPanel()?.clearAim();
    if (this.host.getPanelHeld() !== null) this.host.agentPanel()?.release();
    this.host.setPanelHeld(null);
    this.grabs.clear();
    this.host.holds.releaseAll();
    this.host.gizmos()?.releaseAll();
    this.host.interactable()?.releaseAll();
    for (const [key, hit] of this.host.pressed) {
      if (key.startsWith('xr:')) {
        this.host.callbacks.onScreenButton?.(hit, key.endsWith(':right') ? 'right' : 'left', false);
        this.host.pressed.delete(key);
      }
    }
    this.host.emitPointer(null);
  }

  dispose(): void {
    for (const laser of [this.lasers.left, this.lasers.right]) {
      laser.geometry.dispose();
      if (Array.isArray(laser.material)) laser.material.forEach((m) => m.dispose());
      else laser.material.dispose();
    }
  }

  /** A gizmo and its menu go before what is behind them. A hand busy elsewhere reaches neither. */
  private aimAtGizmo(side: Handedness, ps: PointerSource): boolean {
    const gizmos = this.host.gizmos();
    let distance: number | null = null;
    // A question only the player may answer goes before every gizmo.
    const asked =
      !gizmos?.isHolding(side) && this.host.agentPanel()?.covers?.(ps.rayOrigin, this.tmpDir) === true;
    if (!asked && (gizmos?.isHolding(side) || !this.handBusy(side))) {
      distance = gizmos?.aim(side, ps.rayOrigin, this.tmpDir, ps.rayQuat, this.host.xrRig.rotation.y) ?? null;
    } else {
      gizmos?.clearAim(side);
    }
    if (distance === null) return false;
    ps.hit = null;
    ps.hitPoint.copy(this.tmpDir).multiplyScalar(distance).add(ps.rayOrigin);
    this.host.interactable()?.clearAim(side);
    this.drawLaser(side);
    return true;
  }

  /** The screens, and what can be grabbed: whichever of the two is nearer. */
  private aimAtRoom(side: Handedness, ps: PointerSource): void {
    this.aimAtScreens(ps);

    // A cartridge (or, while carrying one, the console) nearer than the screen takes the pointer.
    const interactable = this.host.interactable();
    const screenDist = ps.hit || ps.control ? ps.hitPoint.distanceTo(ps.rayOrigin) : Infinity;
    const objectDist = interactable?.aim(side, ps.rayOrigin, this.tmpDir) ?? null;
    let onObject = false;
    // What a hand carries keeps its pointer, also when it passes behind a screen.
    if (objectDist !== null && (objectDist < screenDist || interactable?.isHolding?.(side))) {
      onObject = true;
      ps.hit = null;
      ps.control = null;
      ps.hitPoint.copy(this.tmpDir).multiplyScalar(objectDist).add(ps.rayOrigin);
    } else if (objectDist !== null) {
      interactable?.clearAim(side);
    }

    if (ps.hit !== null || ps.control !== null || onObject) this.drawLaser(side);
    else this.lasers[side].visible = false;
  }

  /** What on the screens the pointer's ray (`tmpDir`, in the world) reaches. */
  private aimAtScreens(ps: PointerSource): void {
    const aim = steadyAim(ps.rayOrigin, this.tmpDir, ps.steady, this.tmpAim);
    const target = this.host.screens.hitTest(ps.rayOrigin, aim);
    ps.hit = target?.part === 'body' ? { screen: target.owner, id: target.id, u: target.u, v: target.v } : null;
    ps.control = target && target.part !== 'body' ? target : null;
    if (target) ps.hitPoint.copy(aim).multiplyScalar(target.distance).add(ps.rayOrigin);
    // A button just went down on a screen: hold the pointer there until the hand clearly moves away.
    if (ps.anchor) {
      if (rayHoldsAnchor(ps.rayOrigin, this.tmpDir, ps.anchor.point)) {
        ps.hit = { ...ps.anchor.hit };
        ps.control = null;
        ps.hitPoint.copy(ps.anchor.point);
      } else {
        ps.anchor = null;
      }
    }
    if (target || ps.anchor) ps.steady.copy(ps.hitPoint);
    else ps.steady.copy(aim).add(ps.rayOrigin);
  }

  private drawLaser(side: Handedness): void {
    const { rayOrigin, hitPoint } = this.sources[side];
    const attr = this.lasers[side].geometry.getAttribute('position') as THREE.BufferAttribute;
    attr.setXYZ(0, rayOrigin.x, rayOrigin.y, rayOrigin.z);
    attr.setXYZ(1, hitPoint.x, hitPoint.y, hitPoint.z);
    attr.needsUpdate = true;
    this.lasers[side].visible = true;
  }

  /** What a button that went down is used by before anything in the room; false when by none of these. */
  private pressOnGizmoMenuOrPanel(side: Handedness, button: ScreenButton): boolean {
    if (this.host.gizmos()?.press(side, button)) return true;
    if (button === 'right' && this.gripPanel(side)) return true;
    return this.pressOnMenuOrPanel(side, button);
  }

  /** The grip on a panel or a screen that has no use of its own for it moves it, as on its gizmo. */
  private gripPanel(side: Handedness): boolean {
    const ps = this.sources[side];
    // A hand busy elsewhere takes nothing; off a panel and a screen there is no face to take.
    if (this.handBusy(side) || this.host.wristMenu.wears(side) || (!ps.onPanel && !ps.hit)) return false;
    return this.host.gizmos()?.grip(side, ps.rayOrigin, ps.rayDir, ps.hitPoint.distanceTo(ps.rayOrigin)) === true;
  }

  /** A button that went down on the wrist menu or on a panel in the room; false when it is for neither. */
  private pressOnMenuOrPanel(side: Handedness, button: ScreenButton): boolean {
    const ps = this.sources[side];
    // The wrist menu takes the buttons of the hand pointing at it, and of the hand wearing it.
    if (ps.onMenu || this.host.wristMenu.wears(side)) {
      if (ps.onMenu && button === 'left') {
        const gizmos = this.host.gizmos();
        gizmos?.pull(null);
        this.host.wristMenu.press(side);
        gizmos?.carry(side, ps.rayOrigin, ps.hitPoint, ps.rayQuat, this.host.xrRig.rotation.y);
      }
      return true;
    }
    // Then the agent's panel. Its pointer may be with the other hand: it moves to the one that presses.
    const panel = this.host.agentPanel();
    if (!ps.onPanel || !panel) return false;
    if (button === 'left' && this.host.getPanelHeld() === null) {
      this.host.setPanelHeld(side);
      panel.aim(ps.rayOrigin, ps.rayDir);
      panel.press();
    }
    return true;
  }
}
