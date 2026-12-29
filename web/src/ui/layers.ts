/**
 * What is drawn over what among the flat things of the room that are drawn through everything, or must win
 * against each other (THREE `renderOrder`, higher later). Take a name from here; never a number of one's own.
 */
export const LAYERS = {
  /** The sky: after what stands in front of it, so that only the pixels left are shaded. */
  sky: 1,
  /** A name over a puppet or a player. */
  nameplate: 5,
  /** Where the ray meets something. */
  pointerDot: 10,
  /** The handles of what is being arranged. */
  arrange: 20,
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
