import * as THREE from 'three';
import { ARKIT52 } from '../protocol/arkit52.ts';
import { HandVisual, type HandPose, type Handedness } from '../xr/hands.ts';
import type { AvatarRenderer, AvatarRendererState } from './types.ts';

export interface MinimalBustOptions {
  displayName: string;
  accentColor: number;
  isLocal: boolean;
}

/**
 * Ultra-minimal procedural voxel/geometric floating bust (Vision Pro Spatial Persona–inspired
 * silhouette: head + feathered subtle shoulders + nameplate) kept strictly behind
 * the AvatarRenderer interface so future glTF/VRM ARKit-52 heads swap in with zero net/XR changes.
 */
export class MinimalVoxelBustRenderer implements AvatarRenderer {
  readonly id = 'minimal-voxel-bust-v1';
  readonly object = new THREE.Group();

  private readonly headGroup = new THREE.Group();
  private readonly jawPivot = new THREE.Group();
  private readonly mouthInner: THREE.Mesh;
  private readonly leftBrow: THREE.Mesh;
  private readonly rightBrow: THREE.Mesh;
  private readonly leftPupil: THREE.Mesh;
  private readonly rightPupil: THREE.Mesh;
  private readonly leftEyelid: THREE.Mesh;
  private readonly rightEyelid: THREE.Mesh;
  private readonly mouthAnchor = new THREE.Object3D();
  private readonly hands: Record<Handedness, HandVisual>;
  private readonly handScratch: Record<Handedness, HandPose> = {
    left: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
    right: { wristPos: [0, 0, 0], wristQuat: [0, 0, 0, 1], joints: null },
  };
  private readonly nameplateCanvas: HTMLCanvasElement;
  private readonly nameplateTex: THREE.CanvasTexture;
  /** Neck and shoulders: stays level and only turns with the head's facing direction. */
  private readonly bodyGroup = new THREE.Group();
  private readonly headForward = new THREE.Vector3();
  private bodyYaw = 0;
  private lastLabel = '';
  private lastMuted = false;
  private lastSpeaking = false;
  private speakingHoldSec = 0;

  // Critically-damped-like smoothing states
  private smoothJaw = 0;
  private smoothSmile = 0;
  private smoothFunnel = 0;
  private smoothBrow = 0;
  private smoothOpenness = 1;

  constructor(opts: MinimalBustOptions) {
    this.object.name = `avatar-bust-${opts.displayName}`;

    const skinMat = new THREE.MeshStandardMaterial({
      color: 0xdce6f2,
      roughness: 0.62,
      metalness: 0.05,
    });
    const shellMat = new THREE.MeshStandardMaterial({
      color: opts.accentColor,
      roughness: 0.45,
      metalness: 0.18,
    });
    const darkMat = new THREE.MeshStandardMaterial({
      color: 0x161d29,
      roughness: 0.85,
      metalness: 0.0,
    });
    const eyeWhiteMat = new THREE.MeshStandardMaterial({
      color: 0xf4f8fc,
      roughness: 0.35,
      metalness: 0.0,
    });
    const browMat = new THREE.MeshStandardMaterial({
      color: 0x2a3548,
      roughness: 0.7,
    });

    // Head cranium centered at local origin (0, 0, 0) facing -Z.
    this.object.add(this.headGroup);
    const skull = new THREE.Mesh(new THREE.BoxGeometry(0.19, 0.18, 0.21), skinMat);
    skull.position.set(0, 0.025, 0.005);
    this.headGroup.add(skull);

    // Subtle voxel cap / hair for silhouette readability. It overhangs the skull on every side
    // (front included) and sits above the brow line, so no face is coplanar with the forehead —
    // coplanar faces z-fight, which showed up as flickering between forehead and hair.
    const cap = new THREE.Mesh(new THREE.BoxGeometry(0.206, 0.05, 0.226), shellMat);
    cap.position.set(0, 0.125, 0.005);
    this.headGroup.add(cap);

    // Nose wedge.
    const nose = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.048, 0.028), skinMat);
    nose.position.set(0, -0.005, -0.105);
    this.headGroup.add(nose);

    // Hinged lower jaw block driven by jawOpen.
    this.jawPivot.position.set(0, -0.042, -0.02);
    this.headGroup.add(this.jawPivot);
    const jawMesh = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.072, 0.16), skinMat);
    jawMesh.position.set(0, -0.032, -0.004);
    this.jawPivot.add(jawMesh);

    // Mouth cavity bar modulated by smile/funnel/jawOpen.
    this.mouthInner = new THREE.Mesh(new THREE.BoxGeometry(0.068, 0.016, 0.014), darkMat);
    this.mouthInner.position.set(0, -0.045, -0.101);
    this.headGroup.add(this.mouthInner);

    // Mouth anchor for spatial HRTF voice PannerNode.
    this.mouthAnchor.position.set(0, -0.045, -0.11);
    this.headGroup.add(this.mouthAnchor);

    // Eyes + moving pupils + blinking eyelids.
    const eyeGeo = new THREE.BoxGeometry(0.044, 0.03, 0.012);
    const pupilGeo = new THREE.BoxGeometry(0.018, 0.018, 0.014);
    const lidGeo = new THREE.BoxGeometry(0.048, 0.034, 0.016);

    const makeEye = (xSign: number) => {
      const ex = xSign * 0.046;
      const white = new THREE.Mesh(eyeGeo, eyeWhiteMat);
      white.position.set(ex, 0.032, -0.098);
      this.headGroup.add(white);

      const pupil = new THREE.Mesh(pupilGeo, darkMat);
      pupil.position.set(ex, 0.032, -0.101);
      this.headGroup.add(pupil);

      const lid = new THREE.Mesh(lidGeo, skinMat);
      lid.position.set(ex, 0.049, -0.103);
      lid.scale.set(1, 0.05, 1);
      this.headGroup.add(lid);
      return { pupil, lid };
    };
    const leftEye = makeEye(-1);
    const rightEye = makeEye(1);
    this.leftPupil = leftEye.pupil;
    this.leftEyelid = leftEye.lid;
    this.rightPupil = rightEye.pupil;
    this.rightEyelid = rightEye.lid;

    // Brows.
    const browGeo = new THREE.BoxGeometry(0.052, 0.012, 0.016);
    this.leftBrow = new THREE.Mesh(browGeo, browMat);
    this.leftBrow.position.set(-0.047, 0.068, -0.101);
    this.headGroup.add(this.leftBrow);

    this.rightBrow = new THREE.Mesh(browGeo, browMat);
    this.rightBrow.position.set(0.047, 0.068, -0.101);
    this.headGroup.add(this.rightBrow);

    // Floating subtle neck + feathered shoulders (translucent fade downward).
    const neckMat = new THREE.MeshStandardMaterial({
      color: 0xc2d1e4,
      roughness: 0.7,
      transparent: true,
      opacity: 0.78,
    });
    const neck = new THREE.Mesh(new THREE.BoxGeometry(0.082, 0.075, 0.082), neckMat);
    neck.position.set(0, -0.125, 0.01);
    this.bodyGroup.add(neck);
    this.object.add(this.bodyGroup);

    const shoulderTopMat = new THREE.MeshStandardMaterial({
      color: opts.accentColor,
      roughness: 0.55,
      metalness: 0.12,
      transparent: true,
      opacity: 0.72,
    });
    const shoulders = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.11, 0.16), shoulderTopMat);
    shoulders.position.set(0, -0.215, 0.015);
    this.bodyGroup.add(shoulders);

    const shoulderFadeMat = new THREE.MeshStandardMaterial({
      color: opts.accentColor,
      roughness: 0.65,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
    });
    const shoulderFade = new THREE.Mesh(new THREE.BoxGeometry(0.33, 0.075, 0.145), shoulderFadeMat);
    shoulderFade.position.set(0, -0.305, 0.015);
    this.bodyGroup.add(shoulderFade);

    // Crisp canvas nameplate above head.
    this.nameplateCanvas = document.createElement('canvas');
    this.nameplateCanvas.width = 512;
    this.nameplateCanvas.height = 96;
    this.nameplateTex = new THREE.CanvasTexture(this.nameplateCanvas);
    this.nameplateTex.colorSpace = THREE.SRGBColorSpace;
    // A world-upright billboard rather than a Sprite: a Sprite copies the viewer camera's full
    // orientation, so it rolled and pitched whenever the viewer tilted their own head. This
    // plate only yaws about the vertical axis to face the viewer and otherwise stays level.
    const plateMat = new THREE.MeshBasicMaterial({
      map: this.nameplateTex,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.086), plateMat);
    plate.position.set(0, 0.27, 0);
    plate.renderOrder = 5;
    const plateWorld = new THREE.Vector3();
    const viewerWorld = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const unitScale = new THREE.Vector3(1, 1, 1);
    const plateQuat = new THREE.Quaternion();
    plate.onBeforeRender = (_renderer, _scene, camera) => {
      plateWorld.setFromMatrixPosition(plate.matrixWorld);
      viewerWorld.setFromMatrixPosition(camera.matrixWorld);
      plateQuat.setFromAxisAngle(up, Math.atan2(viewerWorld.x - plateWorld.x, viewerWorld.z - plateWorld.z));
      plate.matrixWorld.compose(plateWorld, plateQuat, unitScale);
    };
    this.object.add(plate);

    this.hands = {
      left: new HandVisual(opts.accentColor),
      right: new HandVisual(opts.accentColor),
    };
    this.object.add(this.hands.left.object, this.hands.right.object);

    this.drawNameplate(opts.displayName, false, false);
    if (opts.isLocal) {
      // Hide local bust in first-person headset view by default; scene toggles it if desired.
      this.object.visible = false;
    }
  }

  getMouthWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    return this.mouthAnchor.getWorldPosition(out);
  }

  getHandModes(): Record<Handedness, 'skeleton' | 'controller' | 'hidden'> {
    return { left: this.hands.left.mode, right: this.hands.right.mode };
  }

  update(state: AvatarRendererState, dtSec: number): void {
    const dt = Math.min(Math.max(dtSec, 0.001), 0.1);
    const k = 1 - Math.exp(-dt / 0.045);

    this.object.position.set(state.pose.position[0], state.pose.position[1], state.pose.position[2]);
    this.headGroup.quaternion.set(
      state.pose.quaternion[0],
      state.pose.quaternion[1],
      state.pose.quaternion[2],
      state.pose.quaternion[3],
    );

    // The body follows where the head faces (yaw only), easing so quick glances don't whip the
    // shoulders around; head pitch and roll never tilt the shoulders or name badge.
    this.headForward.set(0, 0, -1).applyQuaternion(this.headGroup.quaternion);
    if (Math.hypot(this.headForward.x, this.headForward.z) > 0.2) {
      const targetYaw = Math.atan2(-this.headForward.x, -this.headForward.z);
      const diff = Math.atan2(Math.sin(targetYaw - this.bodyYaw), Math.cos(targetYaw - this.bodyYaw));
      this.bodyYaw += diff * (1 - Math.exp(-dt / 0.18));
    }
    this.bodyGroup.rotation.set(0, this.bodyYaw, 0);

    const w = state.face.arkit52;
    const jawTarget = w[ARKIT52.jawOpen] / 255;
    const smileTarget = (w[ARKIT52.mouthSmileLeft] + w[ARKIT52.mouthSmileRight]) / 510;
    const funnelTarget = (w[ARKIT52.mouthFunnel] + w[ARKIT52.mouthPucker]) / 510;
    const browTarget = w[ARKIT52.browInnerUp] / 255;
    const openTarget = state.face.leftBlink || state.face.rightBlink ? 0 : state.face.openness;

    this.smoothJaw += (jawTarget - this.smoothJaw) * k;
    this.smoothSmile += (smileTarget - this.smoothSmile) * k;
    this.smoothFunnel += (funnelTarget - this.smoothFunnel) * k;
    this.smoothBrow += (browTarget - this.smoothBrow) * k;
    this.smoothOpenness += (openTarget - this.smoothOpenness) * Math.min(1, k * 2.2);

    // Jaw hinge rotates down gently (+X opens facing -Z? Let's verify: right-hand rule around +X tilts -Z down!).
    this.jawPivot.rotation.x = this.smoothJaw * 0.24;

    // Mouth bar reflects open/smile/funnel.
    const mouthWidth = 1 + this.smoothSmile * 0.42 - this.smoothFunnel * 0.36;
    const mouthHeight = 0.65 + this.smoothJaw * 2.6 + this.smoothFunnel * 0.55;
    this.mouthInner.scale.set(Math.max(0.45, mouthWidth), mouthHeight, 1);
    this.mouthInner.position.y = -0.045 - this.smoothJaw * 0.012;

    // Brows lift on speech emphasis.
    const browOffset = this.smoothBrow * 0.018;
    this.leftBrow.position.y = 0.068 + browOffset;
    this.rightBrow.position.y = 0.068 + browOffset;
    this.leftBrow.rotation.z = -browOffset * 2.2;
    this.rightBrow.rotation.z = browOffset * 2.2;

    // Pupils track eyeGazeDeg.
    const gazeX = (state.face.eyeGazeDeg[0] / 60) * 0.011;
    const gazeY = (state.face.eyeGazeDeg[1] / 60) * 0.006;
    this.leftPupil.position.x = -0.046 + gazeX;
    this.rightPupil.position.x = 0.046 + gazeX;
    this.leftPupil.position.y = 0.032 + gazeY;
    this.rightPupil.position.y = 0.032 + gazeY;

    // Eyelid shutters cover eyes smoothly during blink.
    const closedFrac = Math.max(0.03, 1 - this.smoothOpenness);
    this.leftEyelid.scale.y = closedFrac;
    this.rightEyelid.scale.y = closedFrac;
    const lidY = 0.049 - closedFrac * 0.017;
    this.leftEyelid.position.y = lidY;
    this.rightEyelid.position.y = lidY;

    // Hold the "speaking" badge highlight briefly so it doesn't flicker between words.
    if (state.face.speaking && !state.muted) this.speakingHoldSec = 0.35;
    else this.speakingHoldSec = Math.max(0, this.speakingHoldSec - dt);
    const speaking = this.speakingHoldSec > 0 && !state.muted;

    if (state.displayName !== this.lastLabel || state.muted !== this.lastMuted || speaking !== this.lastSpeaking) {
      this.drawNameplate(state.displayName, state.muted, speaking);
    }

    // `this.object` carries only the avatar world position (identity rotation), so converting
    // world-space hands into this renderer's local frame is a straight position subtraction.
    for (const side of ['left', 'right'] as const) {
      const hand = state.hands?.[side] ?? null;
      if (!hand) {
        this.hands[side].hide();
        continue;
      }
      const scratch = this.handScratch[side];
      scratch.wristPos[0] = hand.wristPos[0] - state.pose.position[0];
      scratch.wristPos[1] = hand.wristPos[1] - state.pose.position[1];
      scratch.wristPos[2] = hand.wristPos[2] - state.pose.position[2];
      scratch.wristQuat[0] = hand.wristQuat[0];
      scratch.wristQuat[1] = hand.wristQuat[1];
      scratch.wristQuat[2] = hand.wristQuat[2];
      scratch.wristQuat[3] = hand.wristQuat[3];
      scratch.joints = hand.joints;
      this.hands[side].setPose(scratch);
    }
  }

  private drawNameplate(label: string, muted: boolean, speaking: boolean): void {
    this.lastLabel = label;
    this.lastMuted = muted;
    this.lastSpeaking = speaking;
    const ctx = this.nameplateCanvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, this.nameplateCanvas.width, this.nameplateCanvas.height);

    // Rounded translucent pill
    ctx.fillStyle = 'rgba(13, 21, 34, 0.78)';
    ctx.beginPath();
    ctx.roundRect(48, 12, 416, 72, 36);
    ctx.fill();
    if (speaking) {
      // Lit border while this person is talking.
      ctx.shadowColor = 'rgba(74, 222, 128, 0.95)';
      ctx.shadowBlur = 12;
      ctx.strokeStyle = '#4ade80';
      ctx.lineWidth = 6;
      ctx.stroke();
      ctx.shadowBlur = 0;
    } else {
      ctx.strokeStyle = muted ? 'rgba(248, 113, 113, 0.7)' : 'rgba(125, 211, 252, 0.5)';
      ctx.lineWidth = 3;
      ctx.stroke();
    }

    ctx.font = '600 32px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#edf4fc';
    const text = muted ? `${label}  [muted]` : label;
    ctx.fillText(text, 256, 49, 370);
    this.nameplateTex.needsUpdate = true;
  }

  dispose(): void {
    this.object.remove(this.hands.left.object, this.hands.right.object);
    this.hands.left.dispose();
    this.hands.right.dispose();
    this.nameplateTex.dispose();
    this.object.traverse((child) => {
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        if (Array.isArray(child.material)) {
          child.material.forEach((m) => m.dispose());
        } else {
          child.material.dispose();
        }
      }
    });
  }
}
