import type * as THREE from 'three';
import type { Cue } from './program.ts';

/** How much of the room's own light is left during the show: it is night, and the bursts are what lights it. */
const NIGHT = 0.3;
/** A burst lights the room for this long, brightest at once and then fading as its stars do. */
const LASTS_SEC = 1.8;

interface Pulse {
  t: number;
  r: number;
  g: number;
  b: number;
}

/**
 * The light of the show on the room: every burst lights the floor, the screens' frames, the players and all
 * else that takes light, in its colour, from where the show is. It uses the two lights the room already has
 * (the sky's and the key light), dimmed to night and coloured by what is bursting, so no light is added, no
 * shader is built anew, and a frame costs a few numbers. `restore` gives the room its own light back.
 */
export class ShowLight {
  private readonly sky: THREE.HemisphereLight | undefined;
  private readonly key: THREE.DirectionalLight | undefined;
  private readonly was: { sky?: THREE.Color; ground?: THREE.Color; key?: THREE.Color; keyLevel: number; keyAt?: THREE.Vector3 } = { keyLevel: 0 };
  private pulses: Pulse[] = [];

  constructor(scene: THREE.Scene) {
    this.sky = scene.children.find((o): o is THREE.HemisphereLight => (o as THREE.HemisphereLight).isHemisphereLight === true);
    this.key = scene.children.find((o): o is THREE.DirectionalLight => (o as THREE.DirectionalLight).isDirectionalLight === true);
    if (this.sky) {
      this.was.sky = this.sky.color.clone();
      this.was.ground = this.sky.groundColor.clone();
    }
    if (this.key) {
      this.was.key = this.key.color.clone();
      this.was.keyLevel = this.key.intensity;
      this.was.keyAt = this.key.position.clone();
      // From where the show is: ahead and high.
      this.key.position.set(0, 95, -160);
    }
  }

  /** A burst that gives light: at its time, in its colour, as strong as it is big. */
  add(cue: Cue): void {
    if (!cue.color || (cue.kind !== 'boom' && cue.kind !== 'salute')) return;
    const level = 0.35 + cue.power * 0.9;
    this.pulses.push({ t: cue.t, r: cue.color[0] * level, g: cue.color[1] * level, b: cue.color[2] * level });
  }

  /** Every frame, at `sec` of the show. */
  update(sec: number): void {
    let r = 0;
    let g = 0;
    let b = 0;
    let kept = 0;
    for (const pulse of this.pulses) {
      const age = sec - pulse.t;
      if (age > LASTS_SEC) continue;
      this.pulses[kept++] = pulse;
      if (age < 0) continue;
      // The flash of the burst, and after it the glow of its stars.
      const w = 0.55 * Math.exp(-age * 9) + 0.45 * (1 - age / LASTS_SEC);
      r += pulse.r * w;
      g += pulse.g * w;
      b += pulse.b * w;
    }
    this.pulses.length = kept;
    // Many at once do not blind: the light of the whole sky levels off.
    const most = Math.max(r, g, b);
    const ease = most > 1.6 ? 1.6 / most : 1;
    r *= ease;
    g *= ease;
    b *= ease;
    if (this.sky && this.was.sky && this.was.ground) {
      this.sky.color.setRGB(this.was.sky.r * NIGHT + r * 0.8, this.was.sky.g * NIGHT + g * 0.8, this.was.sky.b * NIGHT + b * 0.8);
      this.sky.groundColor.setRGB(this.was.ground.r * NIGHT + r * 0.25, this.was.ground.g * NIGHT + g * 0.25, this.was.ground.b * NIGHT + b * 0.25);
    }
    if (this.key) {
      this.key.color.setRGB(r, g, b);
      this.key.intensity = 1.5;
    }
  }

  /** The room's own light again. */
  restore(): void {
    if (this.sky && this.was.sky && this.was.ground) {
      this.sky.color.copy(this.was.sky);
      this.sky.groundColor.copy(this.was.ground);
    }
    if (this.key && this.was.key && this.was.keyAt) {
      this.key.color.copy(this.was.key);
      this.key.intensity = this.was.keyLevel;
      this.key.position.copy(this.was.keyAt);
    }
  }
}
