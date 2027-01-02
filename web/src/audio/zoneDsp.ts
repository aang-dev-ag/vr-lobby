/**
 * Lazily loaded WebAudio effect chain for audio zones: per-category high-pass, low-pass,
 * high-shelf, optional procedural convolution reverb, optional echo delay, and master gain.
 * Loaded on demand only once a room actually contains an `audio_zone` entity.
 */
import { AUDIO_BUS_CATEGORIES, type AudioBusCategory } from './zoneBus.ts';
import type { ResolvedZoneEffect, ZoneReverbKind } from './zoneEval.ts';

type ReverbKind = Exclude<ZoneReverbKind, 'none'>;

const irCache = new WeakMap<AudioContext, Partial<Record<ReverbKind, AudioBuffer>>>();

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildImpulse(ctx: AudioContext, kind: ReverbKind): AudioBuffer {
  const sampleRate = ctx.sampleRate || 48_000;
  const spec =
    kind === 'hall'
      ? { seconds: 3.4, preDelayS: 0.03, decay: 2.2, smooth: 0.25, earlyGain: 0.45, seed: 0x1a2b3c4d }
      : kind === 'underwater'
        ? { seconds: 0.6, preDelayS: 0.005, decay: 3.5, smooth: 0.85, earlyGain: 0.2, seed: 0x51a7c9e3 }
        : { seconds: 1.4, preDelayS: 0.008, decay: 2.8, smooth: 0.4, earlyGain: 0.35, seed: 0x2f6e2b1d };
  const length = Math.max(1, Math.floor(sampleRate * spec.seconds));
  const preDelay = Math.floor(sampleRate * spec.preDelayS);
  const earlyEnd = Math.min(length, preDelay + Math.floor(sampleRate * 0.04));
  const buffer = ctx.createBuffer(2, length, sampleRate);
  const rng = mulberry32(spec.seed);

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let lp = 0;
    for (let i = preDelay; i < length; i++) {
      const progress = (i - preDelay) / Math.max(1, length - preDelay);
      const env = Math.pow(1 - progress, spec.decay);
      const white = rng() * 2 - 1;
      lp = lp * spec.smooth + white * (1 - spec.smooth);
      const early = i < earlyEnd ? 1 + spec.earlyGain * (1 - (i - preDelay) / Math.max(1, earlyEnd - preDelay)) : 1;
      data[i] = lp * env * early * 0.55;
    }
  }
  return buffer;
}

function impulseFor(ctx: AudioContext, kind: ReverbKind): AudioBuffer {
  let cached = irCache.get(ctx);
  if (!cached) {
    cached = {};
    irCache.set(ctx, cached);
  }
  let buffer = cached[kind];
  if (!buffer) {
    buffer = buildImpulse(ctx, kind);
    cached[kind] = buffer;
  }
  return buffer;
}

interface ReverbBranch {
  convolver: ConvolverNode;
  wetGain: GainNode;
  kind: ReverbKind;
}

interface EchoBranch {
  delay: DelayNode;
  filter: BiquadFilterNode;
  feedback: GainNode;
  wetGain: GainNode;
}

interface CategoryChain {
  input: GainNode;
  hp: BiquadFilterNode;
  lp: BiquadFilterNode;
  shelf: BiquadFilterNode;
  dry: GainNode;
  master: GainNode;
  reverb: ReverbBranch | null;
  echo: EchoBranch | null;
  last: ResolvedZoneEffect | null;
}

export interface ZoneDsp {
  apply(byCategory: Record<AudioBusCategory, ResolvedZoneEffect>): void;
  dispose(): void;
}

function sameEffect(a: ResolvedZoneEffect | null, b: ResolvedZoneEffect): boolean {
  return (
    a !== null &&
    a.zoneId === b.zoneId &&
    a.profile === b.profile &&
    a.gain === b.gain &&
    a.fadeS === b.fadeS &&
    a.highpassHz === b.highpassHz &&
    a.lowpassHz === b.lowpassHz &&
    a.shelfDb === b.shelfDb &&
    a.shelfHz === b.shelfHz &&
    a.wet === b.wet &&
    a.reverb === b.reverb &&
    a.echoWet === b.echoWet
  );
}

/**
 * Replaces the direct `input -> passthrough -> ctx.destination` links with the effect chains.
 * Reverb and echo subgraphs are created lazily the first time a category actually needs them.
 */
export function createZoneDsp(
  ctx: AudioContext,
  inputs: Record<AudioBusCategory, GainNode>,
  passthroughs: Record<AudioBusCategory, GainNode>,
): ZoneDsp {
  const chains = {} as Record<AudioBusCategory, CategoryChain>;

  for (const cat of AUDIO_BUS_CATEGORIES) {
    const input = inputs[cat];
    const passthrough = passthroughs[cat];
    try {
      input.disconnect(passthrough);
      passthrough.disconnect(ctx.destination);
    } catch {
      // Node may already have been disconnected during teardown.
    }

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 20;
    hp.Q.value = 0.707;

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 20_000;
    lp.Q.value = 0.707;

    const shelf = ctx.createBiquadFilter();
    shelf.type = 'highshelf';
    shelf.frequency.value = 3000;
    shelf.gain.value = 0;

    const dry = ctx.createGain();
    dry.gain.value = 1;

    const master = ctx.createGain();
    master.gain.value = passthrough.gain.value;

    input.connect(hp);
    hp.connect(lp);
    lp.connect(shelf);
    shelf.connect(dry);
    dry.connect(master);
    master.connect(ctx.destination);

    chains[cat] = { input, hp, lp, shelf, dry, master, reverb: null, echo: null, last: null };
  }

  function ensureReverb(chain: CategoryChain, kind: ReverbKind): ReverbBranch {
    if (!chain.reverb) {
      const convolver = ctx.createConvolver();
      convolver.buffer = impulseFor(ctx, kind);
      const wetGain = ctx.createGain();
      wetGain.gain.value = 0;
      chain.shelf.connect(convolver);
      convolver.connect(wetGain);
      wetGain.connect(chain.master);
      chain.reverb = { convolver, wetGain, kind };
    } else if (chain.reverb.kind !== kind) {
      chain.reverb.convolver.buffer = impulseFor(ctx, kind);
      chain.reverb.kind = kind;
    }
    return chain.reverb;
  }

  function ensureEcho(chain: CategoryChain): EchoBranch {
    if (!chain.echo) {
      const delay = ctx.createDelay(1.0);
      delay.delayTime.value = 0.24;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 2400;
      const feedback = ctx.createGain();
      feedback.gain.value = 0.05;
      const wetGain = ctx.createGain();
      wetGain.gain.value = 0;
      chain.shelf.connect(delay);
      delay.connect(filter);
      filter.connect(wetGain);
      wetGain.connect(chain.master);
      filter.connect(feedback);
      feedback.connect(delay);
      chain.echo = { delay, filter, feedback, wetGain };
    }
    return chain.echo;
  }

  return {
    apply(byCategory) {
      const t = ctx.currentTime;
      for (const cat of AUDIO_BUS_CATEGORIES) {
        const chain = chains[cat];
        const effect = byCategory[cat];
        if (sameEffect(chain.last, effect)) continue;
        chain.last = effect;

        const tau = Math.max(0.005, effect.fadeS / 3);
        chain.hp.frequency.setTargetAtTime(effect.highpassHz, t, tau);
        chain.lp.frequency.setTargetAtTime(effect.lowpassHz, t, tau);
        chain.shelf.frequency.setTargetAtTime(effect.shelfHz, t, tau);
        chain.shelf.gain.setTargetAtTime(effect.shelfDb, t, tau);
        chain.master.gain.setTargetAtTime(effect.gain, t, tau);

        const dryTarget = effect.wet > 0 || effect.echoWet > 0 ? Math.max(0.45, 1 - effect.wet * 0.4 - effect.echoWet * 0.2) : 1;
        chain.dry.gain.setTargetAtTime(dryTarget, t, tau);

        if (effect.reverb !== 'none' && effect.wet > 0) {
          const branch = ensureReverb(chain, effect.reverb);
          branch.wetGain.gain.setTargetAtTime(effect.wet, t, tau);
        } else if (chain.reverb) {
          chain.reverb.wetGain.gain.setTargetAtTime(0, t, tau);
        }

        if (effect.echoWet > 0) {
          const branch = ensureEcho(chain);
          branch.feedback.gain.setTargetAtTime(0.38, t, tau);
          branch.wetGain.gain.setTargetAtTime(effect.echoWet, t, tau);
        } else if (chain.echo) {
          chain.echo.feedback.gain.setTargetAtTime(0.05, t, tau);
          chain.echo.wetGain.gain.setTargetAtTime(0, t, tau);
        }
      }
    },

    dispose() {
      for (const cat of AUDIO_BUS_CATEGORIES) {
        const chain = chains[cat];
        const nodes: AudioNode[] = [chain.hp, chain.lp, chain.shelf, chain.dry, chain.master];
        if (chain.reverb) nodes.push(chain.reverb.convolver, chain.reverb.wetGain);
        if (chain.echo) nodes.push(chain.echo.delay, chain.echo.filter, chain.echo.feedback, chain.echo.wetGain);
        for (const node of nodes) {
          try {
            node.disconnect();
          } catch {
            // ignore disconnect errors during teardown
          }
        }
      }
    },
  };
}
