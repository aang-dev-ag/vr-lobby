import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentVoice, VOICE_MAX_BYTES, VOICE_MAX_WAITING } from './agentVoice.ts';

class FakeParam {
  value = 0;
  target: number | null = null;
  setTargetAtTime(v: number): void {
    this.target = v;
  }
}
class FakeNode {
  positionX = new FakeParam();
  positionY = new FakeParam();
  positionZ = new FakeParam();
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  to: unknown = null;
  started = false;
  stopped = false;
  constructor(readonly context: FakeContext) {}
  connect<T>(node: T): T {
    this.to = node;
    return node;
  }
  disconnect(): void {
    this.to = null;
  }
  start(): void {
    this.started = true;
  }
  stop(): void {
    this.stopped = true;
  }
  /** The sound has run out. */
  end(): void {
    this.onended?.();
  }
}
class FakeContext {
  currentTime = 0;
  destination = { name: 'out' };
  sources: FakeNode[] = [];
  panners: FakeNode[] = [];
  seconds = 2;
  createBufferSource = () => {
    const node = new FakeNode(this);
    this.sources.push(node);
    return node;
  };
  createPanner = () => {
    const node = new FakeNode(this);
    this.panners.push(node);
    return node;
  };
  decodeAudioData = vi.fn(async (bytes: ArrayBuffer) => {
    if (new Uint8Array(bytes)[0] === 0) throw new Error('no sound');
    return { duration: this.seconds };
  });
}

const sound = new Uint8Array([82, 73, 70, 70]);
let ctx: FakeContext;
let heads: Record<string, { x: number; y: number; z: number }>;
let changes: number;
let voice: AgentVoice;

beforeEach(() => {
  ctx = new FakeContext();
  heads = { c1: { x: 1, y: 1.4, z: -2 } };
  changes = 0;
  voice = new AgentVoice({ context: () => ctx as unknown as AudioContext, headOf: (speaker) => heads[speaker] ?? null, hrtf: true, onChange: () => changes++ });
});

describe("an agent's voice", () => {
  it('comes from where its body has its head, and goes along with it', async () => {
    expect(await voice.speak('c1', sound)).toEqual({ seconds: 2, from: 'body', waiting: 0 });
    const [source] = ctx.sources;
    const [panner] = ctx.panners;
    expect(source.started).toBe(true);
    expect(source.to).toBe(panner);
    expect(panner.to).toBe(ctx.destination);
    expect([panner.positionX.value, panner.positionY.value, panner.positionZ.value]).toEqual([1, 1.4, -2]);
    expect(voice.speaking).toEqual(['c1']);
    heads.c1 = { x: 2, y: 1.4, z: -2 };
    voice.update();
    expect(panner.positionX.target).toBe(2);
    expect(panner.positionZ.target).toBe(-2);
    source.end();
    expect(voice.speaking).toEqual([]);
    expect(panner.to).toBeNull();
    expect(changes).toBe(2);
  });

  it('is heard in no place when the agent has no body', async () => {
    expect(await voice.speak('agent:a1', sound)).toMatchObject({ from: 'nowhere' });
    expect(ctx.panners).toHaveLength(0);
    expect(ctx.sources[0].to).toBe(ctx.destination);
    voice.update();
  });

  it('says one thing after the other, and forgets the oldest when too much waits', async () => {
    for (let i = 0; i < VOICE_MAX_WAITING + 2; i++) {
      ctx.seconds = i + 1;
      await voice.speak('c1', sound);
    }
    // One sounds, three wait: the second thing said was dropped.
    expect(ctx.sources).toHaveLength(1);
    ctx.sources[0].end();
    expect(ctx.sources.map((s) => s.buffer?.duration)).toEqual([1, 3]);
    // Another speaker does not wait for this one.
    await voice.speak('c2', sound);
    expect(ctx.sources).toHaveLength(3);
    expect(voice.speaking).toEqual(['c1', 'c2']);
    voice.stop('c1');
    expect(ctx.sources[1].stopped).toBe(true);
    expect(voice.speaking).toEqual(['c2']);
    // What waited is not said after all.
    ctx.sources[1].end();
    expect(ctx.sources).toHaveLength(3);
    voice.stop();
    expect(voice.speaking).toEqual([]);
  });

  it('refuses what is no sound, too much of it, and a page without audio', async () => {
    await expect(voice.speak('c1', new Uint8Array([0, 1]))).rejects.toThrow(/cannot play this sound/);
    await expect(voice.speak('c1', new Uint8Array(0))).rejects.toThrow(/1 to/);
    await expect(voice.speak('c1', new Uint8Array(VOICE_MAX_BYTES + 1))).rejects.toThrow(/1 to/);
    const silent = new AgentVoice({ context: () => null, headOf: () => null, hrtf: false });
    await expect(silent.speak('c1', sound)).rejects.toThrow(/no sound yet/);
    expect(voice.speaking).toEqual([]);
  });
});
