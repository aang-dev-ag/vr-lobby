import * as THREE from 'three';
import { moveRig, type RigPose } from '../avatar/spatialTemplate.ts';
import type { ScreenHolds, ScreenRoom, ScreenTarget } from '../screen/screenRoom.ts';
import { panelInSight } from './panelStack.ts';
import type { LobbySceneCallbacks, SceneGizmos, SceneInteractable, ScenePanel, ScreenButton, ScreenHit } from './types.ts';

const PANEL_SCROLL_PX_PER_NOTCH = 100;

export interface FlatInputHost {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  readonly screens: ScreenRoom;
  readonly holds: ScreenHolds;
  readonly callbacks: LobbySceneCallbacks;
  interactable(): SceneInteractable | null;
  gizmos(): SceneGizmos | null;
  agentPanel(): ScenePanel | null;
  readonly pressed: Map<string, ScreenHit>;
  inVR(): boolean;
  getRigPose(): RigPose;
  setRigPose(pose: RigPose): void;
  recenter(): void;
  getPanelHeld(): 'left' | 'right' | 'flat' | null;
  setPanelHeld(holder: 'left' | 'right' | 'flat' | null): void;
  emitPointer(hit: ScreenHit | null): void;
  pulsePointer(): void;
}

const flatButton = (e: PointerEvent): ScreenButton | null =>
  e.button === 0 ? 'left' : e.button === 2 ? 'right' : null;

/** Flatscreen preview camera (WASD + drag-look) and DOM pointer/wheel/key/resize listeners. */
export class FlatInput {
  readonly keys = new Set<string>();
  dragging = false;
  /** The mouse button went down on a grabbable object and is still held. */
  flatGrab = false;
  previewPitch = -0.04;
  previewHeight = 0;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private flatHit: ScreenHit | null = null;
  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly disposeHandlers: Array<() => void> = [];

  constructor(private readonly host: FlatInputHost) {}

  resetPreview(): void {
    this.previewPitch = -0.04;
    this.previewHeight = 0;
  }

  updatePreviewCamera(dtSec: number, headLocalPos: THREE.Vector3, headLocalQuat: THREE.Quaternion): void {
    const step = 1.65 * dtSec;
    let fwd = 0;
    let strafe = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) fwd += step;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) fwd -= step;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) strafe += step;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) strafe -= step;
    if (this.keys.has('KeyE')) this.previewHeight = Math.min(1.5, this.previewHeight + step * 0.7);
    if (this.keys.has('KeyQ')) this.previewHeight = Math.max(-1.0, this.previewHeight - step * 0.7);

    if (fwd !== 0 || strafe !== 0) {
      const rig = this.host.getRigPose();
      const yaw = rig.yawRad;
      this.host.setRigPose(
        moveRig(rig, [
          -Math.sin(yaw) * fwd + Math.cos(yaw) * strafe,
          0,
          -Math.cos(yaw) * fwd - Math.sin(yaw) * strafe,
        ]),
      );
    }

    this.host.camera.position.set(0, this.previewHeight, 0);
    this.host.camera.quaternion.setFromEuler(this.tmpEuler.set(this.previewPitch, 0, 0));
    headLocalPos.copy(this.host.camera.position);
    headLocalQuat.copy(this.host.camera.quaternion);
  }

  bind(): void {
    const canvas = this.host.canvas;
    const onResize = () => {
      if (this.host.inVR()) return;
      this.host.camera.aspect = window.innerWidth / window.innerHeight;
      this.host.camera.updateProjectionMatrix();
      this.host.renderer.setSize(window.innerWidth, window.innerHeight, false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (e.code === 'KeyR' && !e.repeat) {
        this.host.recenter();
        this.host.callbacks.onXRReset?.();
      }
      this.keys.add(e.code);
    };
    const onKeyUp = (e: KeyboardEvent) => this.keys.delete(e.code);
    // The key-up goes elsewhere when the window loses focus (Alt+Tab), which would leave it held.
    const onBlur = () => this.keys.clear();
    const onPointerDown = (e: PointerEvent) => this.onPointerDown(e);
    const onPointerMove = (e: PointerEvent) => this.onPointerMove(e);
    const onPointerUp = (e: PointerEvent) => this.onPointerUp(e);
    const onPointerLeave = () => this.onPointerLeave();
    const onWheel = (e: WheelEvent) => this.onWheel(e);
    const onContextMenu = (e: MouseEvent) => this.onContextMenu(e);

    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointerleave', onPointerLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', onContextMenu);

    this.disposeHandlers.push(() => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('contextmenu', onContextMenu);
    });
  }

  dispose(): void {
    this.disposeHandlers.forEach((fn) => fn());
    this.disposeHandlers.length = 0;
  }

  private onPointerDown(e: PointerEvent): void {
    if (e.target !== this.host.canvas || this.host.inVR()) return;
    const pressed = flatButton(e);
    this.aimGizmo(e);
    if (pressed && this.host.gizmos()?.press('flat', pressed)) {
      e.preventDefault();
      return;
    }
    if (this.aimPanel(e)) {
      if (e.button === 0 && this.host.agentPanel()?.press()) this.host.setPanelHeld('flat');
      e.preventDefault();
      return;
    }
    // Clicking a cartridge moves it to the console (or back) instead of looking around; things of
    // the agent world are dragged, and thrown on letting go.
    if (e.button === 0 && this.aimObjects(e) && this.host.interactable()?.press('flat')) {
      this.flatGrab = true;
      e.preventDefault();
      return;
    }
    const target = this.flatTarget(e);
    if (e.button === 0 && target && target.part !== 'body') {
      this.host.holds.press('flat:left', target, this.tmpVec, this.tmpDir);
      e.preventDefault();
      return;
    }
    const hit = this.flatHitTest(e);
    if (hit && pressed && this.takesClicks(hit)) {
      // Clicking a controllable screen drives that desktop instead of looking around.
      this.host.pressed.set(`flat:${pressed}`, hit);
      this.host.pulsePointer();
      this.host.callbacks.onScreenButton?.(hit, pressed, true);
      e.preventDefault();
      return;
    }
    this.dragging = true;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.host.inVR()) return;
    if (this.dragging) {
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      // The flatscreen head sits on the rig origin, so yawing the rig turns in place.
      const rig = this.host.getRigPose();
      this.previewPitch = Math.max(-1.2, Math.min(1.2, this.previewPitch - dy * 0.004));
      this.host.setRigPose({ position: rig.position, yawRad: rig.yawRad - dx * 0.004 });
      return;
    }
    if (this.host.holds.has('flat')) {
      if (this.flatRay(e)) this.host.holds.drag('flat:left', this.tmpVec, this.tmpDir);
      return;
    }
    if (this.host.gizmos()?.isHolding('flat')) {
      this.aimGizmo(e);
      return;
    }
    if (this.host.getPanelHeld() === 'flat') {
      this.aimPanel(e);
      return;
    }
    const onCanvas = e.target === this.host.canvas;
    const free = this.host.pressed.size === 0 && !this.flatGrab;
    if (!onCanvas) this.host.gizmos()?.clearAim('flat');
    else if (free && this.aimGizmo(e)) {
      this.host.agentPanel()?.clearAim();
      this.host.interactable()?.clearAim('flat');
      this.host.canvas.style.cursor = 'pointer';
      this.flatHit = null;
      this.host.emitPointer(null);
      return;
    }
    if (onCanvas && free && this.aimPanel(e)) {
      this.host.interactable()?.clearAim('flat');
      this.host.canvas.style.cursor = 'pointer';
      this.flatHit = null;
      this.host.emitPointer(null);
      return;
    }
    if (!onCanvas) this.host.agentPanel()?.clearAim();
    const onObject = onCanvas && free && this.aimObjects(e);
    if (!onCanvas) this.host.interactable()?.clearAim('flat');
    this.host.canvas.style.cursor = onObject ? 'pointer' : '';
    this.flatHit = !onObject && (onCanvas || this.host.pressed.size > 0) ? this.flatHitTest(e) : null;
    this.host.emitPointer(this.flatHit);
  }

  private onPointerUp(e: PointerEvent): void {
    this.dragging = false;
    const isCancel = e.type === 'pointercancel';
    if ((e.button === 0 || isCancel) && this.host.holds.letGo('flat:left')) return;
    const released = isCancel ? 'left' : flatButton(e);
    if (released && this.host.gizmos()?.release('flat', released)) return;
    if (this.host.getPanelHeld() === 'flat' && (e.button === 0 || isCancel)) {
      if (isCancel) this.host.agentPanel()?.clearAim(); // not a press
      this.host.setPanelHeld(null);
      this.host.agentPanel()?.release();
      return;
    }
    if (this.flatGrab && (e.button === 0 || isCancel)) {
      this.flatGrab = false;
      this.host.interactable()?.release('flat');
    }
    const button = flatButton(e);
    const start = button ? this.host.pressed.get(`flat:${button}`) : undefined;
    if (button && start) {
      this.host.pressed.delete(`flat:${button}`);
      const now = this.flatHitTest(e);
      this.host.callbacks.onScreenButton?.(
        now && now.screen === start.screen && now.id === start.id ? now : start,
        button,
        false,
      );
    }
  }

  private onPointerLeave(): void {
    if (!this.host.inVR() && this.host.getPanelHeld() === null) this.host.agentPanel()?.clearAim();
    this.host.interactable()?.clearAim('flat');
    this.host.gizmos()?.clearAim('flat');
    if (this.host.inVR() || this.host.pressed.size > 0) return;
    this.flatHit = null;
    this.host.emitPointer(null);
  }

  private onWheel(e: WheelEvent): void {
    if (this.host.inVR()) return;
    const notches = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY / 100 : e.deltaY / 3;
    if (this.host.gizmos()?.stick('flat', 0, notches, 0)) {
      e.preventDefault();
      return;
    }
    if (this.aimPanel(e)) {
      e.preventDefault();
      this.host.agentPanel()?.scroll(notches * PANEL_SCROLL_PX_PER_NOTCH);
      return;
    }
    const hit = this.flatHitTest(e);
    if (!hit || !this.takesClicks(hit)) return;
    e.preventDefault();
    this.host.callbacks.onScreenScroll?.(hit, -notches);
  }

  private onContextMenu(e: MouseEvent): void {
    if (this.aimGizmo(e)) return e.preventDefault();
    const panel = this.host.agentPanel();
    if (this.flatRay(e) && panelInSight(panel, this.host.screens, this.tmpVec, this.tmpDir) !== null) {
      return e.preventDefault();
    }
    const hit = this.flatHitTest(e);
    if (hit && this.takesClicks(hit)) e.preventDefault();
  }

  /** Sets `tmpVec` / `tmpDir` to the world ray under the mouse; false when there is no canvas area. */
  private flatRay(e: { clientX: number; clientY: number }): boolean {
    const rect = this.host.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    this.host.camera.updateMatrixWorld(true);
    this.host.camera.getWorldPosition(this.tmpVec);
    this.tmpDir.set(ndcX, ndcY, 0.5).unproject(this.host.camera).sub(this.tmpVec).normalize();
    return true;
  }

  private flatTarget(e: { clientX: number; clientY: number }): ScreenTarget | null {
    return this.flatRay(e) ? this.host.screens.hitTest(this.tmpVec, this.tmpDir) : null;
  }

  private flatHitTest(e: { clientX: number; clientY: number }): ScreenHit | null {
    const target = this.flatTarget(e);
    return target?.part === 'body' ? { screen: target.owner, id: target.id, u: target.u, v: target.v } : null;
  }

  private takesClicks(hit: ScreenHit): boolean {
    return (hit.screen === 'local' ? this.host.screens.controllable : this.host.screens.usable).has(hit.id);
  }

  /** Points the mouse at the gizmos and their menu; true when it is on one. */
  private aimGizmo(e: { clientX: number; clientY: number }): boolean {
    return this.flatRay(e) && (this.host.gizmos()?.aim('flat', this.tmpVec, this.tmpDir) ?? null) !== null;
  }

  /** Points the mouse at the grabbable objects; true when it is on one. */
  private aimObjects(e: { clientX: number; clientY: number }): boolean {
    const interactable = this.host.interactable();
    if (!interactable) return false;
    if (this.flatRay(e)) {
      const distance = interactable.aim('flat', this.tmpVec, this.tmpDir);
      // As in VR, a screen in front of it gets the pointer.
      if (distance !== null) {
        const onScreen = this.host.screens.hitTest(this.tmpVec, this.tmpDir);
        if (!onScreen || interactable.isHolding?.('flat') || distance < onScreen.distance) return true;
      }
    }
    interactable.clearAim('flat');
    return false;
  }

  /** Points the mouse at the agent's panel; true when it is on it. */
  private aimPanel(e: { clientX: number; clientY: number }): boolean {
    const panel = this.host.agentPanel();
    if (!panel) return false;
    if (this.flatRay(e)) {
      // What is held stays held, also when it is carried behind a screen.
      const reached = this.host.getPanelHeld() === 'flat' || panelInSight(panel, this.host.screens, this.tmpVec, this.tmpDir) !== null;
      if (reached && panel.aim(this.tmpVec, this.tmpDir) !== null) return true;
    }
    panel.clearAim();
    return false;
  }
}
