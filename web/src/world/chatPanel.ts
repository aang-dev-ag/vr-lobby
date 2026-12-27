import * as THREE from 'three';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import { layoutChat, type ChatMessage } from './agentChat.ts';
import { wrapLabel } from './worldView.ts';

const DISTANCE_M = 1.3;
const TEXT_HEIGHT_M = 0.03;
const WIDTH_EM = 27;
/** Most rows of conversation shown; the panel is as tall as what there is to show, but not less than `MIN_ROWS`. */
const ROWS = 18;
const MIN_ROWS = 4;
/** The lower edge, below the eyes: the panel grows upwards from there. */
const BELOW_EYES_M = 0.38;
const LINE_EM = 1.32;

/**
 * The conversation with the player's agents as a panel in the room, for VR, where the page around
 * the canvas cannot be seen. Opened from the wrist menu; it appears in front of the player, stays
 * put there until it is closed, and follows the conversation. One draw call while it shows.
 */
export class ChatPanel {
  readonly group = new THREE.Group();
  private readonly em: number;
  private readonly canvas: HTMLCanvasElement | null;
  private texture: THREE.CanvasTexture | null = null;
  private readonly base = new THREE.Vector3();
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial> | null = null;
  private chat: readonly ChatMessage[] = [];
  private title = '';

  constructor(profile?: Pick<GraphicsProfile, 'id'>) {
    this.group.name = 'agent-chat';
    this.group.visible = false;
    this.em = profile?.id === 'steam-frame' ? 34 : 44;
    this.canvas = typeof document === 'undefined' ? null : document.createElement('canvas');
    if (!this.canvas) return;
    this.canvas.width = Math.ceil(this.em * (WIDTH_EM + 2));
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      // Seen through whatever stands in between, like the captions: it is there to be read.
      new THREE.MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false }),
    );
    this.mesh.renderOrder = 19;
    this.group.add(this.mesh);
  }

  get visible(): boolean {
    return this.group.visible;
  }

  /** `head` and `forward` in the room frame. */
  show(head: THREE.Vector3, forward: THREE.Vector3): void {
    if (!this.mesh) return;
    // Straight ahead at the player's height, also when they are looking at their wrist.
    const flat = Math.hypot(forward.x, forward.z);
    const x = flat > 1e-3 ? forward.x / flat : 0;
    const z = flat > 1e-3 ? forward.z / flat : -1;
    this.base.set(head.x + x * DISTANCE_M, head.y - BELOW_EYES_M, head.z + z * DISTANCE_M);
    this.mesh.position.copy(this.base);
    this.mesh.lookAt(head.x, this.base.y, head.z);
    this.group.visible = true;
    this.draw();
  }

  hide(): void {
    this.group.visible = false;
  }

  /** `title`: whom the player is talking to, in words. */
  set(chat: readonly ChatMessage[], title: string): void {
    if (chat === this.chat && title === this.title) return;
    this.chat = chat;
    this.title = title;
    if (this.group.visible) this.draw();
  }

  dispose(): void {
    this.mesh?.geometry.dispose();
    this.mesh?.material.dispose();
    this.texture?.dispose();
    this.group.removeFromParent();
  }

  private draw(): void {
    const { canvas, em, mesh } = this;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !mesh) return;
    const family = '-apple-system, "Segoe UI", Roboto, sans-serif';
    const lineHeight = em * LINE_EM;
    const left = em;
    const textFont = `500 ${em}px ${family}`;
    const whoFont = `600 ${em * 0.8}px ${family}`;
    ctx.font = textFont;
    const rows = layoutChat(
      this.chat,
      (text) => wrapLabel(text, (s) => ctx.measureText(s).width, em * WIDTH_EM),
      ROWS,
    );
    const shown = Math.max(rows.length, MIN_ROWS);
    const top = em * 2.5;
    const height = Math.ceil(top + shown * lineHeight + em * 0.7);
    if (height !== canvas.height || !this.texture) {
      // A canvas that changed size needs a texture of its own.
      canvas.height = height;
      this.texture?.dispose();
      this.texture = new THREE.CanvasTexture(canvas);
      this.texture.colorSpace = THREE.SRGBColorSpace;
      mesh.material.map = this.texture;
      mesh.material.needsUpdate = true;
      const metres = TEXT_HEIGHT_M / em;
      mesh.scale.set(canvas.width * metres, height * metres, 1);
      mesh.position.y = this.base.y + (height * metres) / 2;
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = 'rgba(9, 18, 32, 0.96)';
    ctx.beginPath();
    ctx.roundRect(0, 0, canvas.width, canvas.height, em * 0.6);
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    ctx.font = `600 ${em * 0.82}px ${family}`;
    ctx.fillStyle = 'rgba(186, 212, 238, 0.95)';
    ctx.fillText(this.title, left, em * 1.25, canvas.width - 2 * left);
    ctx.fillStyle = 'rgba(186, 212, 238, 0.25)';
    ctx.fillRect(left, em * 2.05, canvas.width - 2 * left, 2);

    if (rows.length === 0) {
      ctx.fillStyle = 'rgba(206, 226, 246, 0.8)';
      ctx.fillText('Nothing said yet. Talk to your agent from the wrist menu,', left, top + lineHeight * 0.5);
      ctx.fillText('or hold A or X and speak.', left, top + lineHeight * 1.5);
    }
    // The newest line sits at the bottom, where a conversation is read.
    const start = top + (shown - rows.length) * lineHeight;
    rows.forEach((row, i) => {
      const y = start + (i + 0.5) * lineHeight;
      if (row.kind === 'who') {
        ctx.font = whoFont;
        ctx.fillStyle = row.failed ? '#fbbf24' : row.agent ? '#5eead4' : '#93c5fd';
        ctx.fillText(row.text, left, y + em * 0.14, canvas.width - 2 * left);
      } else {
        ctx.font = textFont;
        ctx.fillStyle = row.failed ? 'rgba(234, 243, 252, 0.6)' : '#eaf3fc';
        ctx.fillText(row.text, left, y, canvas.width - 2 * left);
      }
    });
    this.texture.needsUpdate = true;
  }
}
