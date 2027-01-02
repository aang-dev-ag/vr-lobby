/**
 * Live audio-zone controller for the local listener.
 * Registers lightweight unity passthrough buses on the room's AudioContext so every subsystem
 * stays wired cleanly, and dynamically imports `zoneDsp.ts` only once a room contains a zone.
 */
import type { QuatTuple, Vec3Tuple } from '../protocol/packets.ts';
import { shapeVolume } from '../world/shapeMath.ts';
import type { WorldChange, WorldEntity, WorldStore } from '../world/types.ts';
import { AUDIO_BUS_CATEGORIES, registerZoneOutputs, type AudioBusCategory } from './zoneBus.ts';
import type { ZoneDsp } from './zoneDsp.ts';
import { NORMAL_ZONE_EFFECT, evaluateAudioZones, type AudioZoneCandidate, type AudioZoneEvaluation } from './zoneEval.ts';

export interface AudioZonesOptions {
  store: () => Pick<WorldStore, 'entities' | 'subscribe' | 'emit' | 'localPeerId'> | null;
  /** Optional live pose lookup so moving/grabbed zones update without waiting for `entity.pos`. */
  poseOf?: (id: string, outPos: Vec3Tuple, outRot: QuatTuple) => boolean;
  /** Called whenever the set of active zone ids containing the listener changes. */
  onActiveChange?: (ids: readonly string[]) => void;
  /** Called whenever the effective outgoing mic-mute state changes. */
  onMicMuteChange?: (muted: boolean) => void;
  /** Override dynamic DSP import in unit tests. */
  loadDsp?: () => Promise<typeof import('./zoneDsp.ts')>;
}

interface ZoneEntry {
  entity: WorldEntity;
  pos: Vec3Tuple;
  rot: QuatTuple;
  candidate: AudioZoneCandidate;
}

const NEUTRAL_EVAL: AudioZoneEvaluation = {
  activeIds: [],
  primaryId: null,
  byCategory: {
    voice: NORMAL_ZONE_EFFECT,
    agents: NORMAL_ZONE_EFFECT,
    screens: NORMAL_ZONE_EFFECT,
    world: NORMAL_ZONE_EFFECT,
  },
  micMuted: false,
};

const sameIds = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, i) => id === b[i]);

export function createAudioZones(opts: AudioZonesOptions) {
  let ctx: AudioContext | null = null;
  let inputs: Record<AudioBusCategory, GainNode> | null = null;
  let passthroughs: Record<AudioBusCategory, GainNode> | null = null;
  let dsp: ZoneDsp | null = null;
  let dspLoading = false;
  let disposed = false;
  let bypassed = false;
  let subscribedStore: ReturnType<AudioZonesOptions['store']> = null;
  let unsubStore: (() => void) | null = null;

  const entries: ZoneEntry[] = [];
  const candidates: AudioZoneCandidate[] = [];
  let activeSet = new Set<string>();
  let lastEval: AudioZoneEvaluation = NEUTRAL_EVAL;
  let lastMicMuted = false;
  const lastGain: Record<AudioBusCategory, number> = { voice: 1, agents: 1, screens: 1, world: 1 };
  const listenerTuple: Vec3Tuple = [0, 0, 0];

  function notifyMicMute(): void {
    const next = !disposed && !bypassed && lastEval.micMuted;
    if (next === lastMicMuted) return;
    lastMicMuted = next;
    opts.onMicMuteChange?.(next);
  }

  function teardownAudio(): void {
    dsp?.dispose();
    dsp = null;
    dspLoading = false;
    if (inputs && passthroughs) {
      for (const cat of AUDIO_BUS_CATEGORIES) {
        try {
          inputs[cat].disconnect();
          passthroughs[cat].disconnect();
        } catch {
          // ignore disconnect errors during teardown
        }
      }
    }
    if (ctx) registerZoneOutputs(ctx, null);
    inputs = null;
    passthroughs = null;
    ctx = null;
    lastGain.voice = lastGain.agents = lastGain.screens = lastGain.world = 1;
  }

  function applyAudio(evaluation: AudioZoneEvaluation): void {
    if (dsp) {
      dsp.apply(evaluation.byCategory);
      return;
    }
    if (!passthroughs || !ctx) return;
    const t = ctx.currentTime;
    for (const cat of AUDIO_BUS_CATEGORIES) {
      const gain = evaluation.byCategory[cat].gain;
      if (gain === lastGain[cat]) continue;
      lastGain[cat] = gain;
      const tau = Math.max(0.005, evaluation.byCategory[cat].fadeS / 3);
      passthroughs[cat].gain.setTargetAtTime(gain, t, tau);
    }
  }

  function ensureDsp(): void {
    if (disposed || !ctx || !inputs || !passthroughs || dsp || dspLoading || entries.length === 0) return;
    const targetCtx = ctx;
    const targetInputs = inputs;
    const targetPassthroughs = passthroughs;
    dspLoading = true;
    const load = opts.loadDsp ?? (() => import('./zoneDsp.ts'));
    void load()
      .then((mod) => {
        if (disposed || ctx !== targetCtx) return;
        dsp = mod.createZoneDsp(targetCtx, targetInputs, targetPassthroughs);
        dsp.apply(lastEval.byCategory);
      })
      .catch((err: unknown) => {
        console.warn('[audio-zones] Failed to load zone DSP; falling back to gain only:', err);
      })
      .finally(() => {
        if (ctx === targetCtx) dspLoading = false;
      });
  }

  function rebuildWorld(): void {
    entries.length = 0;
    candidates.length = 0;
    const store = opts.store();
    if (!store) return;
    for (const entity of store.entities()) {
      if (!entity.audio_zone || !entity.shape) continue;
      const scale = entity.scale ?? 1;
      const pos: Vec3Tuple = [entity.pos[0], entity.pos[1], entity.pos[2]];
      const rot: QuatTuple = [entity.rot[0], entity.rot[1], entity.rot[2], entity.rot[3]];
      const candidate: AudioZoneCandidate = {
        id: entity.id,
        ...(entity.label ? { label: entity.label.text } : {}),
        zone: entity.audio_zone,
        shape: entity.shape,
        scale,
        pos,
        rot,
        volume: shapeVolume(entity.shape, scale),
      };
      entries.push({ entity, pos, rot, candidate });
      candidates.push(candidate);
    }
    if (entries.length > 0) ensureDsp();
  }

  function onWorldChange(change: WorldChange): void {
    switch (change.kind) {
      case 'reset':
        entries.length = 0;
        candidates.length = 0;
        if (activeSet.size > 0) {
          activeSet = new Set();
          opts.onActiveChange?.([]);
        }
        lastEval = NEUTRAL_EVAL;
        notifyMicMute();
        applyAudio(lastEval);
        break;
      case 'spawn':
        if (change.entity.audio_zone) rebuildWorld();
        break;
      case 'update': {
        const { patch, entity } = change;
        const had = entries.some((e) => e.entity.id === entity.id);
        const touched =
          patch.audio_zone !== undefined ||
          (had && (patch.shape !== undefined || patch.scale !== undefined || patch.label !== undefined));
        if (touched) rebuildWorld();
        break;
      }
      case 'remove':
        if (change.entity.audio_zone || entries.some((e) => e.entity.id === change.entity.id)) rebuildWorld();
        break;
    }
  }

  function ensureStore(): void {
    const store = opts.store();
    if (store === subscribedStore) return;
    unsubStore?.();
    unsubStore = null;
    subscribedStore = store;
    if (store) {
      unsubStore = store.subscribe(onWorldChange);
      rebuildWorld();
    } else {
      entries.length = 0;
      candidates.length = 0;
    }
  }

  function emitTransitions(prev: ReadonlySet<string>, next: readonly string[]): void {
    const store = opts.store();
    if (!store) return;
    const nextSet = new Set(next);
    const emitOne = (name: 'audio_zone_leave' | 'audio_zone_enter', id: string): void => {
      try {
        store.emit({ name, id, peer_id: store.localPeerId }, true);
      } catch {
        // Ignore unexpected event rejection so audio evaluation never breaks the frame loop.
      }
    };
    for (const id of prev) if (!nextSet.has(id)) emitOne('audio_zone_leave', id);
    for (const id of next) if (!prev.has(id)) emitOne('audio_zone_enter', id);
  }

  function setEvaluation(next: AudioZoneEvaluation, emitEvents: boolean): void {
    const prevIds = lastEval.activeIds;
    const prevSet = activeSet;
    const changed = !sameIds(prevIds, next.activeIds);
    lastEval = next;
    notifyMicMute();
    if (changed) {
      activeSet = new Set(next.activeIds);
      if (emitEvents) emitTransitions(prevSet, next.activeIds);
      opts.onActiveChange?.(next.activeIds);
    }
    applyAudio(next);
  }

  function refreshPoses(): void {
    for (const entry of entries) {
      const { entity, pos, rot } = entry;
      if (opts.poseOf?.(entity.id, pos, rot)) continue;
      pos[0] = entity.pos[0];
      pos[1] = entity.pos[1];
      pos[2] = entity.pos[2];
      rot[0] = entity.rot[0];
      rot[1] = entity.rot[1];
      rot[2] = entity.rot[2];
      rot[3] = entity.rot[3];
    }
  }

  function attach(nextCtx: AudioContext): void {
    if (disposed || ctx === nextCtx) return;
    teardownAudio();
    ctx = nextCtx;
    const nextInputs = {} as Record<AudioBusCategory, GainNode>;
    const nextPassthroughs = {} as Record<AudioBusCategory, GainNode>;
    for (const cat of AUDIO_BUS_CATEGORIES) {
      const input = nextCtx.createGain();
      input.gain.value = 1;
      const passthrough = nextCtx.createGain();
      passthrough.gain.value = 1;
      input.connect(passthrough);
      passthrough.connect(nextCtx.destination);
      nextInputs[cat] = input;
      nextPassthroughs[cat] = passthrough;
    }
    inputs = nextInputs;
    passthroughs = nextPassthroughs;
    registerZoneOutputs(nextCtx, (targetCtx, category) => (targetCtx === ctx && inputs ? inputs[category] : targetCtx.destination));
    ensureStore();
    if (entries.length > 0) ensureDsp();
    applyAudio(lastEval);
  }

  function update(listenerPos: { x: number; y: number; z: number }): void {
    if (disposed) return;
    ensureStore();
    if (entries.length === 0) {
      if (activeSet.size > 0 || lastEval !== NEUTRAL_EVAL) setEvaluation(NEUTRAL_EVAL, true);
      return;
    }
    ensureDsp();
    refreshPoses();
    listenerTuple[0] = listenerPos.x;
    listenerTuple[1] = listenerPos.y;
    listenerTuple[2] = listenerPos.z;
    const next = evaluateAudioZones(listenerTuple, candidates, activeSet, bypassed);
    setEvaluation(next, true);
  }

  return {
    attach,
    update,
    gainFor: (category: AudioBusCategory): number => (bypassed ? 1 : lastEval.byCategory[category].gain),
    micMuted: (): boolean => !bypassed && lastEval.micMuted,
    bypass: {
      get: (): boolean => bypassed,
      set(on: boolean): void {
        if (bypassed === on) return;
        bypassed = on;
        if (entries.length > 0) {
          const next = evaluateAudioZones(listenerTuple, candidates, activeSet, bypassed);
          setEvaluation(next, false);
        } else {
          lastEval = NEUTRAL_EVAL;
          notifyMicMute();
          applyAudio(lastEval);
        }
      },
    },
    state: () => ({
      activeIds: [...lastEval.activeIds],
      primaryId: lastEval.primaryId,
      bypassed,
      micMuted: !bypassed && lastEval.micMuted,
      dspLoaded: dsp !== null,
      zones: entries.length,
      gains: {
        voice: bypassed ? 1 : lastEval.byCategory.voice.gain,
        agents: bypassed ? 1 : lastEval.byCategory.agents.gain,
        screens: bypassed ? 1 : lastEval.byCategory.screens.gain,
        world: bypassed ? 1 : lastEval.byCategory.world.gain,
      },
    }),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      notifyMicMute();
      unsubStore?.();
      unsubStore = null;
      subscribedStore = null;
      teardownAudio();
    },
  };
}

export type AudioZones = ReturnType<typeof createAudioZones>;
