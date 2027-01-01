import { AlwaysDepth, type DepthModes } from 'three';

/**
 * What is drawn over what among the flat things of the room that are drawn through everything, or must win
 * against each other (THREE `renderOrder`, higher later). Take a name from here; never a number of one's own.
 */
export const LAYERS = {
  /** The sky: after what stands in front of it, so that only the pixels left are shaded. */
  sky: 1,
  /** Lights far off in the sky (the fireworks): over the sky, and behind everything in the room by their depth. */
  skyShow: 2,
  /** The handles of what is being arranged: seen through everything but a name nearer than them (`drawThrough`). */
  arrange: 6,
  /** A name or a label over a puppet, a player or an object. After the handles, so that it can cover one behind it. */
  nameplate: 7,
  /** Where the ray meets something. */
  pointerDot: 10,
  /** Text about what is going on, in view: captions. */
  caption: 20,
  /** What says something about the player themself: the talk strip and short notices. */
  hud: 21,
  /** The wrist menu: nearer to the eye than the panels behind it, and readable over them. */
  menu: 22,
  /** The pointing ray. */
  ray: 23,
  /** A question only the player may answer (window.ts): nothing in the room may cover it. */
  approval: 25,
  /** Darkens the whole view. */
  veil: 30,
} as const;

/**
 * For what must be seen through whatever stands in front of it and still take its place in depth: it wins over all
 * that is drawn before it, and writes its own depth, so that what is drawn after it (a higher layer) covers it only
 * where that is nearer. With `depthTest` off a material writes no depth, and all drawn after it paints over it.
 * Its clear parts must be discarded (an alpha test), or they would hide what is behind them.
 */
export function drawThrough(material: { depthTest: boolean; depthWrite: boolean; depthFunc: DepthModes }): void {
  material.depthTest = true;
  material.depthFunc = AlwaysDepth;
  material.depthWrite = true;
}
