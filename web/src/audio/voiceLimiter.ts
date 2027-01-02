/**
 * The one way out for agents' voices (agents/voices/agentVoice.ts): a gentle limiter, so that a voice never reaches the
 * output above full scale. A voice engine may make its sound at full scale already; on top of that come the
 * loudness each player and each agent sets (up to 2 each), what the head-related panning adds at the near ear,
 * and two voices at once. Without this the output clipped hard.
 *
 * It has no memory: under the knee a voice passes as it is, above it the peaks are bent over and end below full
 * scale (a voice at full scale loses about a decibel at its peaks). Nothing pumps and nothing is delayed. Players' voices and screen sound do not pass through it.
 */
import { zoneOutput } from './zoneBus.ts';

export const VOICE_LIMIT = {
  /** Up to this much of full scale a voice is left as it is. */
  knee: 0.7,
  /** What the loudest sound comes out at: a little under full scale, so that nothing after it can round up to it. */
  ceiling: 0.98,
  /** As much above full scale as is still bent over smoothly: 4 from the two volumes, and as much again. */
  headroom: 8,
  /** How finely the curve is drawn. */
  points: 4097,
} as const;

/** What goes out for a sample of that size: itself up to the knee, then ever closer to the ceiling and never over it. */
export function limited(sample: number): number {
  const size = Math.abs(sample);
  if (size <= VOICE_LIMIT.knee) return sample;
  const room = VOICE_LIMIT.ceiling - VOICE_LIMIT.knee;
  return Math.sign(sample) * (VOICE_LIMIT.knee + room * (1 - Math.exp(-(size - VOICE_LIMIT.knee) / room)));
}

/** The curve for a wave shaper that is given the sound divided by `headroom`. */
export function limiterCurve(): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(VOICE_LIMIT.points);
  const half = (VOICE_LIMIT.points - 1) / 2;
  for (let i = 0; i < VOICE_LIMIT.points; i++) curve[i] = limited(((i - half) / half) * VOICE_LIMIT.headroom);
  return curve;
}

const buses = new WeakMap<BaseAudioContext, GainNode>();

/** Where every agent's voice of that context goes instead of to its output; made at the first voice. */
export function voiceBus(ctx: BaseAudioContext): AudioNode {
  let bus = buses.get(ctx);
  if (bus) return bus;
  const shaper = ctx.createWaveShaper();
  shaper.curve = limiterCurve();
  // Bending a wave makes overtones; drawn twice as finely they do not fold back into what is heard.
  shaper.oversample = '2x';
  // The shaper knows only what lies within full scale: the sound goes in smaller, and the curve gives it back.
  bus = ctx.createGain();
  bus.gain.value = 1 / VOICE_LIMIT.headroom;
  bus.connect(shaper).connect(zoneOutput(ctx, 'agents'));
  buses.set(ctx, bus);
  return bus;
}
