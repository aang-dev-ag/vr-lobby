import * as THREE from 'three';
import { createCanvasMaterial, createCanvasTexture } from '../ui/canvasMaterial.ts';
import type { TalkNote, TalkState } from './agentTalk.ts';

const DISTANCE_M = 0.9;
/** How far under eye level it sits, seen from the head. Tune this to move it up or down. */
const BELOW_EYE_LEVEL_DEG = 33.4;
const BELOW_EYES_M = DISTANCE_M * Math.tan(THREE.MathUtils.degToRad(BELOW_EYE_LEVEL_DEG));
const WIDTH_M = 0.32;
const CANVAS_W = 512;
/** Room for two lines; with one, the pill is `ROW_PX` high in the middle of it. */
const CANVAS_H = 112;
const ROW_PX = 72;
const LINE_PX = 38;
const TEXT_X = 100;
const FOLLOW_RATE = 6;
/** How long what was heard stays after it has been sent. */
export const HEARD_SEC = 3;
/** How high each bar of the meter goes, from the left. */
const BARS = [0.55, 0.8, 1, 0.8, 0.55];
const METER_STEPS = 8;
/** Steps per second that the meter falls by. */
const METER_FALL = 24;

/** RMS (0..1) as a part of the meter: nothing at -50 dB and under, full from -15 dB. */
export function meterLevel(rms: number): number {
  return rms > 0 ? THREE.MathUtils.clamp((20 * Math.log10(rms) + 50) / 35, 0, 1) : 0;
}

/** The newest end of `text`, on at most two lines; a leading "…" says that there was more. */
export function lastLines(text: string, width: (s: string) => number, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let at = words.length;
  while (at > 0 && lines.length < 2) {
    let line = words[--at];
    while (at > 0 && width(`…${words[at - 1]} ${line}`) <= maxWidth) line = `${words[--at]} ${line}`;
    // A word, or a run without spaces, that is wider than the line by itself keeps its end.
    while (line.length > 1 && width(`…${line}`) > maxWidth) line = line.slice(1);
    lines.unshift(line);
  }
  // Words were left out, or the first one shown was cut.
  if (at > 0 || (lines.length > 0 && lines.join(' ').length < words.join(' ').length)) lines[0] = `…${lines[0]}`;
  return lines;
}

/**
 * Says in VR, where the page cannot be seen, that the player is being listened to: a small panel low in
 * view that comes along with the head. It shows how loud the microphone is and, as the bridge writes
 * it down, what is being said. Made on the first use; one draw call while it shows.
 */
export class TalkIndicator {
  readonly group = new THREE.Group();
  private mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | null = null;
  private texture: THREE.CanvasTexture | null = null;
  private readonly canvas = document.createElement('canvas');
  private drawn: string | null = null;
  private readonly target = new THREE.Vector3();
  /** What was heard so far of the recording that runs, or ran last. */
  private heard = '';
  private lingerSec = 0;
  private meter = 0;

  constructor() {
    this.group.name = 'agent-talk';
    this.group.userData.passing = true;
    this.group.visible = false;
  }

  /** What became of the talk: call on every change of it. */
  note(state: TalkState, note?: TalkNote): void {
    if (state === 'starting' || note?.kind === 'problem' || note?.kind === 'hint') {
      this.heard = '';
      this.lingerSec = 0;
    } else if (note?.kind === 'partial') {
      this.heard = note.text;
    } else if (note?.kind === 'heard' && state === 'idle') {
      this.heard = note.text;
      this.lingerSec = HEARD_SEC;
    }
  }

  /**
   * Every frame while it may show. `label` says who is listened to, until there are words; null hides it
   * (outside VR). `rms`: how loud the microphone is now. Poses are in the room frame.
   */
  update(label: string | null, state: TalkState, rms: number, dtSec: number, head: THREE.Vector3, forward: THREE.Vector3): void {
    if (state === 'idle') this.lingerSec = Math.max(0, this.lingerSec - dtSec);
    if (label === null || (state === 'idle' && this.lingerSec === 0)) {
      this.group.visible = false;
      return;
    }
    const appearing = !this.group.visible;
    this.mesh ??= this.build();
    this.meter = Math.max(meterLevel(rms) * METER_STEPS, this.meter - METER_FALL * dtSec);
    this.draw(this.heard || label, state, Math.round(this.meter));
    const flat = Math.hypot(forward.x, forward.z) || 1;
    this.target.set(
      head.x + (forward.x / flat) * DISTANCE_M,
      head.y - BELOW_EYES_M,
      head.z + (forward.z / flat) * DISTANCE_M,
    );
    this.group.position.lerp(this.target, appearing ? 1 : 1 - Math.exp(-FOLLOW_RATE * dtSec));
    this.group.lookAt(head);
    this.group.visible = true;
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.texture?.dispose();
    this.texture = null;
    this.mesh?.material.dispose();
    this.mesh = null;
    this.group.removeFromParent();
  }

  private build(): THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> {
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    this.texture = createCanvasTexture(this.canvas, 1);
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(WIDTH_M, (WIDTH_M * CANVAS_H) / CANVAS_W),
      createCanvasMaterial({ map: this.texture, depthTest: false, depthWrite: false }),
    );
    mesh.renderOrder = 21;
    this.group.add(mesh);
    return mesh;
  }

  /** Only when what it shows has changed. */
  private draw(text: string, state: TalkState, level: number): void {
    const key = `${state} ${level} ${text}`;
    if (key === this.drawn) return;
    this.drawn = key;
    const ctx = this.canvas.getContext('2d');
    if (!ctx || !this.mesh) return;
    ctx.font = '500 30px -apple-system, "Segoe UI", Roboto, sans-serif';
    const lines = lastLines(text, (s) => ctx.measureText(s).width, CANVAS_W - TEXT_X - 28);
    const height = lines.length > 1 ? CANVAS_H : ROW_PX;
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.fillStyle = 'rgba(11, 22, 38, 0.86)';
    ctx.beginPath();
    ctx.roundRect(0, (CANVAS_H - height) / 2, CANVAS_W, height, ROW_PX / 2);
    ctx.fill();
    // The meter: red while the microphone is open, green once the words are sent, else grey.
    ctx.fillStyle = state === 'listening' ? '#f87171' : state === 'idle' ? '#4ade80' : '#64748b';
    BARS.forEach((reach, i) => {
      const h = 7 + (level / METER_STEPS) * reach * 37;
      ctx.beginPath();
      ctx.roundRect(28 + i * 11, (CANVAS_H - h) / 2, 7, h, 3.5);
      ctx.fill();
    });
    ctx.textBaseline = 'middle';
    // Grey until the words are final, once the player has let go.
    ctx.fillStyle = state === 'waiting' ? '#94a3b8' : '#eaf3fc';
    const top = CANVAS_H / 2 - ((lines.length - 1) * LINE_PX) / 2 + 1;
    lines.forEach((line, i) => ctx.fillText(line, TEXT_X, top + i * LINE_PX));
    if (this.texture) this.texture.needsUpdate = true;
  }
}
