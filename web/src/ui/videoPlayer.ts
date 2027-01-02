import type { SoundLevel } from './soundOptions.ts';
import * as THREE from 'three';
import { getUiAnisotropy } from './canvasMaterial.ts';
import type { Ctx2D } from './draw.ts';
import type { Op } from './ops.ts';
import { head } from './text.ts';
import { isAddress, MAX_VIDEOS, playableAddress, type VideoButton, type VideoSlots, type VideoSources, type VideoView } from './video.ts';

/**
 * The videos of one window: a `<video>` element and a mesh with its picture for each, kept while the
 * window goes on showing the same source. An address is contacted only after the player pressed the
 * button that names its host: an agent writes the address, and must not make this browser call anyone.
 */

export interface VideoOptions {
  sources?: VideoSources;
  /** For tests; otherwise a `<video>` of the page. */
  createElement?: () => HTMLVideoElement;
  /** Per-listener audio-zone gain multiplier for direct `<video>` URLs. */
  gain?: () => number;
}

/** Where the window is in canvas pixels: its content starts at `left`,`top` and shows between the two clips. */
export interface VideoFrame {
  width: number;
  height: number;
  left: number;
  top: number;
  clipTop: number;
  clipBottom: number;
  /** Metres to a pixel. */
  metres: number;
}

export type LiveOp = Extract<Op, { op: 'live' }>;

/** Where a slot's picture starts, and from which height to which of it shows. */
function shown(op: LiveOp, frame: VideoFrame): { x: number; y: number; from: number; to: number } {
  const y = frame.top + op.y;
  return { x: frame.left + op.x, y, from: Math.max(y, frame.clipTop), to: Math.min(y + op.h, frame.clipBottom) };
}

/** In front of the window's canvas by this much. */
const LIFT_M = 0.001;

const pageElement = typeof document === 'undefined' ? undefined : () => document.createElement('video');

class VideoPlayer {
  readonly mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ toneMapped: false }));
  private element: HTMLVideoElement | null = null;
  private texture: THREE.VideoTexture | null = null;
  private listeners: AbortController | null = null;
  /** Undefined: a name. Null: an address that is never played. */
  private readonly url: URL | null | undefined;
  private failed = false;
  private aspect = 16 / 9;
  private userMuted: boolean;
  private appliedZoneGain = 1;

  constructor(
    private readonly source: string,
    private readonly options: VideoOptions,
    private readonly changed: () => void,
    /** What its window's gizmo has set for all of its videos. */
    private readonly level: SoundLevel,
  ) {
    this.userMuted = level.muted;
    this.url = isAddress(source) ? playableAddress(source) : undefined;
    this.mesh.visible = false;
    this.follow();
  }

  /** A video from an address is heard from its element; a named screen's sound is the room's. */
  get sounds(): boolean {
    return !!this.url;
  }

  /** Null while nothing is loaded. */
  get muted(): boolean | null {
    return this.url && this.element ? this.userMuted : null;
  }

  private syncVolume(force = false): void {
    if (!this.url || !this.element) return;
    const zoneGain = Math.max(0, Math.min(2, this.options.gain?.() ?? 1));
    if (!force && zoneGain === this.appliedZoneGain) return;
    this.appliedZoneGain = zoneGain;
    const effective = Math.max(0, Math.min(1, this.level.volume * zoneGain));
    this.element.volume = effective;
    this.element.muted = this.userMuted || effective === 0;
  }

  applyLevel(patch: Partial<SoundLevel>): void {
    if (!this.url || !this.element) return;
    if (patch.muted !== undefined) this.userMuted = patch.muted;
    this.syncVolume(true);
  }

  get picture(): THREE.VideoTexture | null {
    return this.texture;
  }

  /**
   * The element whose frame may go into a copy of the window that others get: only a video from an
   * address. A named source is somebody's screen, which a window must never pass on.
   */
  get forwardable(): HTMLVideoElement | null {
    return this.url && this.texture ? this.element : null;
  }

  /** Takes up what the named source plays now. True when that is another stream than before. */
  private follow(): boolean {
    if (this.url !== undefined) return false;
    const stream = this.options.sources?.videoNamed(this.source)?.srcObject ?? null;
    if (stream === (this.element?.srcObject ?? null)) return false;
    this.release();
    if (stream) {
      const element = this.open();
      if (!element) return false;
      // Its sound, if it has any, plays where the room plays it.
      element.muted = true;
      element.srcObject = stream;
      this.play();
    }
    return true;
  }

  private open(): HTMLVideoElement | null {
    const element = (this.options.createElement ?? pageElement)?.() ?? null;
    if (!element) return null;
    element.playsInline = true;
    this.userMuted = this.level.muted;
    this.appliedZoneGain = 1;
    element.volume = this.level.volume;
    element.muted = this.level.muted;
    this.element = element;
    this.syncVolume(true);
    this.listeners = new AbortController();
    const on = (event: string, run: () => void): void => element.addEventListener(event, run, { signal: this.listeners!.signal });
    for (const event of ['playing', 'pause', 'ended', 'volumechange']) on(event, this.changed);
    for (const event of ['loadeddata', 'resize']) on(event, () => this.refresh());
    on('error', () => this.fail());
    return element;
  }

  /** The player pressed the button that names the host. */
  private readonly load = (): void => {
    if (!this.url) return;
    this.release();
    this.failed = false;
    const element = this.open();
    if (!element) return;
    // Before the address: the request has to carry it, and a server that does not allow it gives no picture.
    element.crossOrigin = 'anonymous';
    element.src = this.url.href;
    this.play();
    this.changed();
  };

  private play(): void {
    const element = this.element;
    if (!element) return;
    element.play().catch((err: unknown) => {
      // A browser that does not allow sound yet still plays without it; other failures come as `error`.
      if (element !== this.element || (err as Error).name !== 'NotAllowedError' || element.muted) return;
      this.userMuted = true;
      element.muted = true;
      element.play().catch(() => this.changed());
    });
  }

  /** It was playing as its window went out of sight. */
  private waits = false;

  setWaiting(waiting: boolean): void {
    if (waiting) {
      this.waits = this.element?.paused === false;
      if (this.waits) this.element!.pause();
    } else if (this.waits) {
      this.waits = false;
      if (this.element) this.play();
    }
  }

  private readonly toggle = (): void => {
    if (!this.element) return;
    if (this.element.paused) this.play();
    else this.element.pause();
    this.changed();
  };

  private readonly toggleSound = (): void => {
    if (!this.element) return;
    this.userMuted = !this.userMuted;
    this.syncVolume(true);
    this.changed();
  };

  /** A frame is there, or the picture changed its size: a texture keeps the size it was made with. */
  private refresh(): void {
    const element = this.element;
    if (!element || element.readyState < 2 || !element.videoWidth || !element.videoHeight) return;
    this.aspect = Math.min(8, Math.max(0.2, element.videoWidth / element.videoHeight));
    this.texture?.dispose();
    const texture = new THREE.VideoTexture(element);
    texture.colorSpace = THREE.SRGBColorSpace;
    // A screen is shown much smaller than it is; without mipmaps its text shimmers.
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = getUiAnisotropy();
    texture.needsUpdate = true;
    this.texture = texture;
    this.mesh.material.map = texture;
    this.mesh.material.needsUpdate = true;
    this.changed();
  }

  private fail(): void {
    this.release();
    this.failed = true;
    this.changed();
  }

  tick(): void {
    if (this.follow()) this.changed();
    this.syncVolume();
  }

  view(slot: string): VideoView {
    const { url, element } = this;
    const view = (message: string, buttons: VideoButton[] = []): VideoView => ({ slot, aspect: this.aspect, message, buttons });
    if (url === null) return view('This address cannot be played.\nOnly https:// addresses are.');
    if (url && this.failed) {
      return view('It cannot be played. The file may be missing or not a video this browser plays, or its server does not let other pages read it (CORS).', [
        { label: 'Try again from ', host: url.host, press: this.load },
      ]);
    }
    if (!element) {
      if (!url) return view(`Waiting for ${head(this.source, 60)}: there is no screen of that name now.`);
      return view(`This video is on ${url.host}\nNothing is loaded until you press the button.`, [{ label: 'Load from ', host: url.host, primary: true, press: this.load }]);
    }
    const buttons: VideoButton[] = [{ label: element.paused ? 'Play' : 'Pause', press: this.toggle }];
    if (url) buttons.push({ label: this.userMuted ? 'Unmute' : 'Mute', press: this.toggleSound });
    // Under the picture, and all that is left of it where the picture is left out.
    return view(this.texture ? `${url ? 'Video' : 'Screen'}\nnot shown in pictures` : 'Loading…', buttons);
  }

  /** Stops it and lets go of what it loaded. A named source's stream is the room's and goes on. */
  private release(): void {
    this.listeners?.abort();
    this.listeners = null;
    const element = this.element;
    this.element = null;
    if (element) {
      element.pause();
      element.srcObject = null;
      element.removeAttribute('src');
      element.load();
    }
    this.texture?.dispose();
    this.texture = null;
    this.mesh.material.map = null;
    this.mesh.material.needsUpdate = true;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.release();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.removeFromParent();
  }
}

export class VideoSet implements VideoSlots {
  readonly group = new THREE.Group();
  private readonly players = new Map<string, VideoPlayer>();
  /** How often each source was asked for by the layout that runs. */
  private readonly asked = new Map<string, number>();
  private readonly used = new Set<string>();
  private readonly level: SoundLevel = { volume: 1, muted: false };

  constructor(
    private readonly options: VideoOptions,
    private readonly changed: () => void,
  ) {
    this.group.name = 'ui-videos';
  }

  /** Before a layout. */
  begin(): void {
    this.asked.clear();
    this.used.clear();
  }

  use(source: string): VideoView | null {
    if (this.used.size >= MAX_VIDEOS) return null;
    const nth = this.asked.get(source) ?? 0;
    this.asked.set(source, nth + 1);
    const slot = `${nth} ${source}`;
    this.used.add(slot);
    let player = this.players.get(slot);
    if (!player) {
      player = new VideoPlayer(source, this.options, this.changed, this.level);
      this.players.set(slot, player);
      this.group.add(player.mesh);
    }
    return player.view(slot);
  }

  /** After a layout: what it no longer asked for is stopped and freed. */
  end(): void {
    for (const [slot, player] of this.players) {
      if (this.used.has(slot)) continue;
      player.dispose();
      this.players.delete(slot);
    }
  }

  /** How loud its videos are, when it shows any that bring sound of their own; else null. */
  get sound(): SoundLevel | null {
    const players = [...this.players.values()].filter((p) => p.sounds);
    if (players.length === 0) return null;
    // As the videos are now: the button under a picture mutes one too.
    const muted = players.map((p) => p.muted).filter((m) => m !== null);
    return { volume: this.level.volume, muted: muted.length > 0 ? muted.every(Boolean) : this.level.muted };
  }

  setSound(patch: Partial<SoundLevel>): void {
    Object.assign(this.level, patch);
    for (const player of this.players.values()) player.applyLevel(patch);
    this.changed();
  }

  /** Stops those that play until the window is seen again. */
  setWaiting(waiting: boolean): void {
    for (const player of this.players.values()) player.setWaiting(waiting);
  }

  /** True while a video that goes into a copy of the window runs. */
  get playing(): boolean {
    return [...this.players.values()].some((p) => p.forwardable?.paused === false);
  }

  /** Once a frame. */
  tick(): void {
    for (const player of this.players.values()) player.tick();
  }

  /** Puts each picture over its slot, cut off where the window's content is. */
  place(slots: readonly LiveOp[], frame: VideoFrame): void {
    for (const op of slots) {
      const player = this.players.get(op.slot);
      if (!player) continue;
      const { x, y, from, to } = shown(op, frame);
      const texture = player.picture;
      player.mesh.visible = texture !== null && to > from;
      if (!player.mesh.visible) continue;
      player.mesh.position.set((x + op.w / 2 - frame.width / 2) * frame.metres, (frame.height / 2 - (from + to) / 2) * frame.metres, LIFT_M);
      player.mesh.scale.set(op.w * frame.metres, (to - from) * frame.metres, 1);
      // The part of the picture that shows; a texture's `v` runs from its bottom.
      texture!.offset.y = (y + op.h - to) / op.h;
      texture!.repeat.y = (to - from) / op.h;
    }
  }

  /** Draws the current frames where the meshes show them, in canvas pixels; screens are left out. */
  draw(ctx: Ctx2D, slots: readonly LiveOp[], frame: VideoFrame): void {
    for (const op of slots) {
      const element = this.players.get(op.slot)?.forwardable;
      const { x, y, from, to } = shown(op, frame);
      if (!element || to <= from) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, from, op.w, to - from);
      ctx.clip();
      ctx.drawImage(element, x, y, op.w, op.h);
      ctx.restore();
    }
  }

  dispose(): void {
    this.begin();
    this.end();
    this.group.removeFromParent();
  }
}
