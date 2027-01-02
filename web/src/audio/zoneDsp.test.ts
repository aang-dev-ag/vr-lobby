import { describe, expect, it, vi } from 'vitest';
import { AUDIO_BUS_CATEGORIES, type AudioBusCategory } from './zoneBus.ts';
import { createZoneDsp } from './zoneDsp.ts';
import { AUDIO_ZONE_PRESETS, NORMAL_ZONE_EFFECT, type ResolvedZoneEffect } from './zoneEval.ts';

class FakeParam {
  value = 0;
  setTargetAtTime = vi.fn((v: number) => {
    this.value = v;
  });
}

class FakeNode {
  connections: FakeNode[] = [];
  connect = vi.fn((target: FakeNode) => {
    this.connections.push(target);
    return target;
  });
  disconnect = vi.fn((target?: FakeNode) => {
    if (!target) {
      this.connections.length = 0;
      return;
    }
    this.connections = this.connections.filter((n) => n !== target);
  });
}

class FakeGain extends FakeNode {
  gain = new FakeParam();
}

class FakeFilter extends FakeNode {
  type = 'lowpass';
  frequency = new FakeParam();
  Q = new FakeParam();
  gain = new FakeParam();
}

class FakeConvolver extends FakeNode {
  buffer: AudioBuffer | null = null;
}

class FakeDelay extends FakeNode {
  delayTime = new FakeParam();
}

function makeFakeContext() {
  const destination = new FakeNode();
  const created = { gains: 0, filters: 0, convolvers: 0, delays: 0, buffers: 0 };
  const allNodes: FakeNode[] = [];
  const ctx = {
    currentTime: 1,
    sampleRate: 48_000,
    destination,
    createGain: () => {
      created.gains++;
      const n = new FakeGain();
      allNodes.push(n);
      return n;
    },
    createBiquadFilter: () => {
      created.filters++;
      const n = new FakeFilter();
      allNodes.push(n);
      return n;
    },
    createConvolver: () => {
      created.convolvers++;
      const n = new FakeConvolver();
      allNodes.push(n);
      return n;
    },
    createDelay: () => {
      created.delays++;
      const n = new FakeDelay();
      allNodes.push(n);
      return n;
    },
    createBuffer: (channels: number, length: number) => {
      created.buffers++;
      const arrays = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        getChannelData: (ch: number) => arrays[ch]!,
      } as unknown as AudioBuffer;
    },
  };
  const inputs = {} as Record<AudioBusCategory, GainNode>;
  const passthroughs = {} as Record<AudioBusCategory, GainNode>;
  for (const cat of AUDIO_BUS_CATEGORIES) {
    const input = new FakeGain();
    const pass = new FakeGain();
    pass.gain.value = 1;
    input.connect(pass);
    pass.connect(destination);
    inputs[cat] = input as unknown as GainNode;
    passthroughs[cat] = pass as unknown as GainNode;
  }
  return { ctx: ctx as unknown as AudioContext, destination, created, allNodes, inputs, passthroughs };
}

function effects(override: Partial<ResolvedZoneEffect> = {}): Record<AudioBusCategory, ResolvedZoneEffect> {
  const eff: ResolvedZoneEffect = { ...NORMAL_ZONE_EFFECT, ...override };
  return { voice: eff, agents: eff, screens: eff, world: eff };
}

describe('createZoneDsp', () => {
  it('rewires passthroughs lazily without allocating reverb or echo until requested', () => {
    const fake = makeFakeContext();
    const dsp = createZoneDsp(fake.ctx, fake.inputs, fake.passthroughs);
    expect(fake.created.convolvers).toBe(0);
    expect(fake.created.delays).toBe(0);
    for (const cat of AUDIO_BUS_CATEGORIES) {
      expect((fake.inputs[cat] as unknown as FakeGain).connections).not.toContain(fake.passthroughs[cat]);
    }

    dsp.apply(effects());
    expect(fake.created.convolvers).toBe(0);
    expect(fake.created.delays).toBe(0);

    // Repeating the same effect writes zero AudioParam updates.
    const hpWrites = (fake.allNodes.find((n) => n instanceof FakeFilter) as FakeFilter).frequency.setTargetAtTime.mock.calls.length;
    dsp.apply(effects());
    expect((fake.allNodes.find((n) => n instanceof FakeFilter) as FakeFilter).frequency.setTargetAtTime.mock.calls.length).toBe(hpWrites);

    dsp.dispose();
  });

  it('creates and caches reverb and echo branches only when active and cleans up on dispose', () => {
    const fake = makeFakeContext();
    const dsp = createZoneDsp(fake.ctx, fake.inputs, fake.passthroughs);

    dsp.apply(effects({ zoneId: 'r1', profile: 'reverb', ...AUDIO_ZONE_PRESETS.reverb, gain: 0.8 }));
    expect(fake.created.convolvers).toBe(4);
    expect(fake.created.buffers).toBe(1); // Shared room IR across all 4 categories.
    expect(fake.created.delays).toBe(0);

    dsp.apply(effects({ zoneId: 'c1', profile: 'cathedral', ...AUDIO_ZONE_PRESETS.cathedral, gain: 0.9 }));
    expect(fake.created.convolvers).toBe(4);
    expect(fake.created.buffers).toBe(2); // Hall IR built once and shared.

    dsp.apply(effects({ zoneId: 'e1', profile: 'echo', ...AUDIO_ZONE_PRESETS.echo, gain: 1 }));
    expect(fake.created.delays).toBe(4);

    // Leaving echo lowers feedback gently to 0.05 instead of abruptly muting.
    dsp.apply(effects());
    const gains = fake.allNodes.filter((n) => n instanceof FakeGain);
    expect(gains.some((g) => g.gain.setTargetAtTime.mock.calls.some(([v]) => v === 0.05))).toBe(true);

    dsp.dispose();
    for (const node of fake.allNodes) {
      expect(node.connections).toHaveLength(0);
    }
  });
});
