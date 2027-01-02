import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentVoice, ANSWER_GAP_MS, GAZE_AWAY_DEG, GAZE_AWAY_GAIN, GAZE_DOWN_S, GAZE_FULL_DEG, GAZE_UP_S, gazeGain, HOLD_FADE_S, VOICE_MAX_BYTES, VOICE_MAX_WAITING, VOICE_MAX_WAITING_HELD } from './agentVoice.ts';
import { fadeTimeConstant, TURN_LINGER_MS, TURN_RANGE_M, VOICE_FADE } from './voiceFloor.ts';

class FakeParam {
  value = 0;
  target: number | null = null;
  timeConstant: number | null = null;
  scheduled = 0;
  setTargetAtTime(v: number, _at: number, timeConstant: number): void {
    this.target = v;
    this.timeConstant = timeConstant;
    this.scheduled++;
  }
}
class FakeNode {
  positionX = new FakeParam();
  positionY = new FakeParam();
  positionZ = new FakeParam();
  gain = new FakeParam();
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
  /** Where in the sound it was started. */
  offset = 0;
  start(_when?: number, offset = 0): void {
    this.started = true;
    this.offset = offset;
  }
  /** When it was told to stop, by the audio's clock. */
  stopAt: number | undefined;
  stop(when?: number): void {
    this.stopped = true;
    this.stopAt = when;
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
  gains: FakeNode[] = [];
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
  /** What makes a voice quieter under a player's talk: the second gain of each voice. */
  fades: FakeNode[] = [];
  /** The limiter all voices leave through, and the gain before it (audio/voiceLimiter.ts). */
  shapers: FakeNode[] = [];
  bus: FakeNode | null = null;
  createWaveShaper = () => {
    const node = new FakeNode(this);
    this.shapers.push(node);
    return node;
  };
  createGain = () => {
    const node = new FakeNode(this);
    // The limiter is made first, and its gain right after it.
    if (this.shapers.length > 0 && !this.bus) return (this.bus = node);
    // Each voice makes its loudness first, then its fade.
    (this.gains.length === this.fades.length ? this.gains : this.fades).push(node);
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
let gaze: { pos: { x: number; y: number; z: number }; forward: { x: number; y: number; z: number } };
let voice: AgentVoice;

beforeEach(() => {
  ctx = new FakeContext();
  heads = { c1: { x: 1, y: 1.4, z: -2 } };
  changes = 0;
  // Looking at c1.
  gaze = { pos: { x: 1, y: 1.4, z: 0 }, forward: { x: 0, y: 0, z: -1 } };
  voice = new AgentVoice({ context: () => ctx as unknown as AudioContext, headOf: (speaker) => heads[speaker] ?? null, gaze: () => gaze, hrtf: true, onChange: () => changes++ });
});

describe("an agent's voice", () => {
  it('comes from where its body has its head, and goes along with it', async () => {
    expect(await voice.speak('c1', sound)).toEqual({ seconds: 2, from: 'body', waiting: 0 });
    const [source] = ctx.sources;
    const [panner] = ctx.panners;
    const [gain] = ctx.gains;
    expect(source.started).toBe(true);
    expect(source.to).toBe(gain);
    expect(gain.to).toBe(ctx.fades[0]);
    expect(ctx.fades[0].to).toBe(panner);
    // Out through the limiter, never straight to the output.
    expect(panner.to).toBe(ctx.bus);
    expect(ctx.bus?.to).toBe(ctx.shapers[0]);
    expect(ctx.shapers[0].to).toBe(ctx.destination);
    expect([panner.positionX.value, panner.positionY.value, panner.positionZ.value]).toEqual([1, 1.4, -2]);
    expect(voice.speaking).toEqual(['c1']);
    heads.c1 = { x: 2, y: 1.4, z: -2 };
    voice.update();
    expect(panner.positionX.target).toBe(2);
    expect(panner.positionZ.target).toBe(-2);
    source.end();
    expect(voice.speaking).toEqual([]);
    expect(panner.to).toBeNull();
    expect(gain.to).toBeNull();
    expect(changes).toBe(2);
  });

  it('is as loud as the player has set that speaker, also while it speaks', async () => {
    let own = 0;
    voice = new AgentVoice({ context: () => ctx as unknown as AudioContext, headOf: (speaker) => heads[speaker] ?? null, gaze: () => gaze, hrtf: true, levelOf: () => own });
    await voice.speak('c1', sound);
    const [gain] = ctx.gains;
    expect(gain.gain.value).toBe(0);
    own = 0.5;
    voice.update();
    expect(gain.gain.target).toBe(0.5);
  });

  it('sends every voice out through the one limiter, however loud it is set and however near it is', async () => {
    // Both volumes at their most, and the player's head all but inside the puppet's.
    voice = new AgentVoice({ context: () => ctx as unknown as AudioContext, headOf: (speaker) => heads[speaker] ?? null, gaze: () => gaze, hrtf: true, levelOf: () => 4 });
    heads.c2 = { x: 1, y: 1.4, z: -0.2 };
    // Far enough from the other to speak at the same time.
    heads.c1 = { x: -3, y: 1.4, z: -2 };
    await voice.speak('c1', sound);
    await voice.speak('c2', sound);
    expect(voice.speaking).toEqual(['c1', 'c2']);
    expect(ctx.gains[1].gain.value).toBe(4);
    expect(ctx.panners.map((p) => p.to)).toEqual([ctx.bus, ctx.bus]);
    expect(ctx.shapers).toHaveLength(1);
    // Nothing reaches the output but through it.
    for (const node of [...ctx.sources, ...ctx.gains, ...ctx.fades, ...ctx.panners]) expect(node.to).not.toBe(ctx.destination);
    // Distance makes nothing louder than it was made: the model takes anything nearer than this for this far.
    const panner = ctx.panners[1] as unknown as { distanceModel: string; refDistance: number; rolloffFactor: number };
    expect([panner.distanceModel, panner.refDistance, panner.rolloffFactor]).toEqual(['inverse', 1.5, 1]);
  });

  it('never has two sounds of one speaker at once, and comes back from a pause without going over its level', async () => {
    const held = new Set<string>();
    voice = new AgentVoice({ context: () => ctx as unknown as AudioContext, headOf: (speaker) => heads[speaker] ?? null, gaze: () => gaze, hrtf: true, levelOf: () => 0.8, held: (speaker) => held.has(speaker) });
    await voice.speak('c1', sound);
    await voice.speak('c1', sound);
    const running = () => ctx.sources.filter((source) => source.started && !source.stopped && source.to !== null).length;
    expect(running()).toBe(1);
    ctx.currentTime = 0.5;
    held.add('c1');
    voice.update();
    // The one that was held is on its way to silence, and told to stop.
    expect([ctx.gains[0].gain.target, ctx.sources[0].stopped]).toEqual([0, true]);
    held.delete('c1');
    voice.update();
    expect(running()).toBe(1);
    // From silence up to its level, by an easing that cannot pass it; the fade is where it was, not above.
    expect([ctx.gains[1].gain.value, ctx.gains[1].gain.target]).toEqual([0, 0.8]);
    expect(ctx.fades[1].gain.value).toBe(1);
    ctx.sources[1].end();
    expect(running()).toBe(1);
    expect(ctx.sources).toHaveLength(3);
  });

  it('is heard in no place when the agent has no body', async () => {
    expect(await voice.speak('agent:a1', sound)).toMatchObject({ from: 'nowhere' });
    expect(ctx.panners).toHaveLength(0);
    // Through the gain that the player's own loudness is set on, and the one that lowers it under talk.
    expect(((ctx.sources[0].to as FakeNode).to as FakeNode).to).toBe(ctx.bus);
    voice.update();
  });

  it('says one thing after the other, and forgets the oldest when too much waits', async () => {
    for (let i = 0; i < VOICE_MAX_WAITING + 2; i++) {
      ctx.seconds = i + 1;
      await voice.speak('c1', sound);
    }
    // One sounds, as many as may wait do: the second thing said was dropped.
    expect(ctx.sources).toHaveLength(1);
    ctx.sources[0].end();
    expect(ctx.sources.map((s) => s.buffer?.duration)).toEqual([1, 3]);
    // Another speaker, across the room, does not wait for this one.
    heads.c2 = { x: 1 + TURN_RANGE_M + 1, y: 1.4, z: -2 };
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
    const silent = new AgentVoice({ context: () => null, headOf: () => null, gaze: () => gaze, hrtf: false });
    await expect(silent.speak('c1', sound)).rejects.toThrow(/no sound yet/);
    expect(voice.speaking).toEqual([]);
  });

  it('is quiet while the player looks away, and eases there and back', async () => {
    await voice.speak('c1', sound);
    const [gain] = ctx.gains;
    expect(gain.gain.value).toBe(1);
    voice.update();
    expect(gain.gain.scheduled).toBe(0);
    gaze.forward = { x: 0, y: 0, z: 1 };
    voice.update();
    expect(gain.gain.target).toBeCloseTo(GAZE_AWAY_GAIN);
    expect(gain.gain.timeConstant).toBe(GAZE_DOWN_S);
    // Nothing new is scheduled while nothing changes.
    voice.update();
    expect(gain.gain.scheduled).toBe(1);
    gaze.forward = { x: 0, y: 0, z: -1 };
    voice.update();
    expect(gain.gain.target).toBe(1);
    expect(gain.gain.timeConstant).toBe(GAZE_UP_S);
  });

  it('follows the gaze as its body moves, for each voice by itself, and where a body that left last was', async () => {
    heads.c2 = { x: 1, y: 1.4, z: 2 };
    await voice.speak('c1', sound);
    await voice.speak('c2', sound);
    // c2 is behind the player: it begins quietly.
    expect(ctx.gains.map((g) => g.gain.value)).toEqual([1, GAZE_AWAY_GAIN]);
    heads.c1 = { x: 1, y: 1.4, z: 2 };
    heads.c2 = { x: 1, y: 1.4, z: -2 };
    voice.update();
    expect(ctx.gains[0].gain.target).toBeCloseTo(GAZE_AWAY_GAIN);
    expect(ctx.gains[1].gain.target).toBe(1);
    delete heads.c2;
    gaze.forward = { x: 0, y: 0, z: 1 };
    voice.update();
    expect(ctx.gains[0].gain.target).toBe(1);
    expect(ctx.gains[1].gain.target).toBeCloseTo(GAZE_AWAY_GAIN);
    voice.stop();
    expect(ctx.gains.map((g) => g.to)).toEqual([null, null]);
  });

  it('gives what waited the loudness of where the player looks when it begins', async () => {
    await voice.speak('c1', sound);
    await voice.speak('c1', sound);
    gaze.forward = { x: 0, y: 0, z: 1 };
    ctx.sources[0].end();
    expect(ctx.gains[1].gain.value).toBeCloseTo(GAZE_AWAY_GAIN);
  });
});

describe('taking turns', () => {
  let time: number;
  let talking: boolean;
  let low: boolean;
  let held: Set<string>;

  beforeEach(() => {
    vi.useFakeTimers();
    time = 0;
    talking = false;
    low = false;
    held = new Set();
    heads = { c1: { x: 0, y: 1.4, z: -2 }, c2: { x: 1, y: 1.4, z: -2 }, 'their:p': { x: -4, y: 1.4, z: -2 } };
    voice = new AgentVoice({
      context: () => ctx as unknown as AudioContext,
      headOf: (speaker) => heads[speaker] ?? null,
      gaze: () => gaze,
      hrtf: false,
      talking: () => talking,
      low: () => low,
      held: (speaker) => held.has(speaker),
      isSample: (speaker) => speaker.startsWith('puppet:'),
      now: () => time,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** So long goes by, with a frame at its end. */
  const later = (ms: number): void => {
    time += ms;
    voice.update();
  };

  it('lets one of two that stand close speak, and the other once it is done', async () => {
    await voice.speak('c1', sound);
    expect(await voice.speak('c2', sound)).toMatchObject({ waiting: 1 });
    expect(voice.speaking).toEqual(['c1']);
    ctx.sources[0].end();
    // The next sentence of the same answer may be on its way.
    later(TURN_LINGER_MS - 1);
    expect(voice.speaking).toEqual([]);
    later(1);
    expect(voice.speaking).toEqual(['c2']);
  });

  it('keeps the turn for the next sentence of the same agent', async () => {
    await voice.speak('c1', sound);
    await voice.speak('c2', sound);
    ctx.sources[0].end();
    later(500);
    await voice.speak('c1', sound);
    expect(voice.speaking).toEqual(['c1']);
    ctx.sources[1].end();
    later(TURN_LINGER_MS);
    expect(voice.speaking).toEqual(['c2']);
  });

  it('goes on while a player talks, quieter, and comes back when they are done', async () => {
    await voice.speak('c1', sound);
    const [fade] = ctx.fades;
    expect(fade.gain.value).toBe(1);
    talking = low = true;
    later(5000);
    // Not stopped, not silent: the same sound runs on, on its way down to the low level.
    expect(ctx.sources[0].stopped).toBe(false);
    expect(voice.speaking).toEqual(['c1']);
    expect(ctx.sources).toHaveLength(1);
    expect(fade.gain.target).toBe(VOICE_FADE.lowGain);
    expect(VOICE_FADE.lowGain).toBeGreaterThan(0.1);
    expect(fade.gain.timeConstant).toBe(fadeTimeConstant(VOICE_FADE.downS));
    // Scheduled once, not with every frame.
    later(100);
    expect(fade.gain.scheduled).toBe(1);
    talking = low = false;
    later(100);
    expect(fade.gain.target).toBe(1);
    expect(fade.gain.timeConstant).toBe(fadeTimeConstant(VOICE_FADE.upS));
    expect(fade.gain.scheduled).toBe(2);
  });

  it('begins low what begins under talk, and never lowers a sample', async () => {
    heads['puppet:p'] = heads.c1;
    await voice.speak('c1', sound);
    low = true;
    await voice.speak('c1', sound);
    await voice.speak('puppet:p', sound);
    ctx.sources[0].end();
    voice.update();
    expect(voice.speaking).toEqual(['c1', 'puppet:p']);
    // The sample began first of these two.
    expect(ctx.fades.map((f) => f.gain.value)).toEqual([1, 1, VOICE_FADE.lowGain]);
    expect(ctx.fades[1].gain.scheduled).toBe(0);
  });

  it('begins no answer while a player talks, the friend’s agent’s neither, and leaves a sample alone', async () => {
    talking = true;
    heads['puppet:p'] = heads.c1;
    await voice.speak('c1', sound);
    await voice.speak('their:p', sound);
    await voice.speak('puppet:p', sound);
    expect(voice.speaking).toEqual(['puppet:p']);
    talking = false;
    voice.update();
    expect(voice.speaking).toEqual(['c1', 'their:p', 'puppet:p']);
  });

  it('goes on with the next sentence of an answer under way although a player talks', async () => {
    await voice.speak('c1', sound);
    talking = true;
    ctx.sources[0].end();
    // It comes a while after the turn is over, as a sentence still being made does.
    later(ANSWER_GAP_MS - 1);
    await voice.speak('c1', sound);
    expect(voice.speaking).toEqual(['c1']);
    ctx.sources[1].end();
    // Later than that it is a new answer, which waits.
    later(ANSWER_GAP_MS);
    await voice.speak('c1', sound);
    expect(voice.speaking).toEqual([]);
  });

  it('makes the friend’s agent and one’s own that stand close take turns too', async () => {
    heads['their:p'] = heads.c2;
    await voice.speak('their:p', sound);
    await voice.speak('c1', sound);
    expect(voice.speaking).toEqual(['their:p']);
    ctx.sources[0].end();
    later(TURN_LINGER_MS);
    expect(voice.speaking).toEqual(['c1']);
  });

  it('goes on where no frames are drawn', async () => {
    await voice.speak('c1', sound);
    await voice.speak('c2', sound);
    ctx.sources[0].end();
    time += TURN_LINGER_MS;
    vi.advanceTimersByTime(TURN_LINGER_MS);
    expect(voice.speaking).toEqual(['c2']);
    voice.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets the one that waits in at once when the other is cut off', async () => {
    await voice.speak('c1', sound);
    await voice.speak('c2', sound);
    voice.stop('c1');
    expect(voice.speaking).toEqual(['c2']);
  });

  describe('held by a player', () => {
    it('stops where it is without a click, and goes on from the same place', async () => {
      await voice.speak('c1', sound);
      ctx.currentTime = 0.8;
      held.add('c1');
      voice.update();
      expect(voice.speaking).toEqual([]);
      // Faded out over a moment, then stopped: not cut in the middle of a wave.
      expect(ctx.gains[0].gain.target).toBe(0);
      expect(ctx.sources[0].stopAt).toBeCloseTo(0.8 + HOLD_FADE_S);
      ctx.currentTime = 60;
      later(60_000);
      expect(ctx.sources).toHaveLength(1);
      held.delete('c1');
      voice.update();
      expect(voice.speaking).toEqual(['c1']);
      // Not from the start, nothing skipped, and no word twice.
      expect(ctx.sources[1].offset).toBeCloseTo(0.8);
      // It comes in from silence.
      expect(ctx.gains[1].gain.value).toBe(0);
      expect(ctx.gains[1].gain.target).toBe(1);
      // Held again, it counts on from where it went on.
      ctx.currentTime = 60.5;
      held.add('c1');
      voice.update();
      held.delete('c1');
      voice.update();
      expect(ctx.sources[2].offset).toBeCloseTo(1.3);
    });

    it('keeps what it goes on to say behind what was held, in order, and more of it than otherwise', async () => {
      ctx.seconds = 2;
      await voice.speak('c1', sound);
      ctx.currentTime = 1;
      held.add('c1');
      voice.update();
      for (let i = 0; i < VOICE_MAX_WAITING + 5; i++) {
        ctx.seconds = 10 + i;
        expect(await voice.speak('c1', sound)).toMatchObject({ waiting: i + 1 });
      }
      expect(VOICE_MAX_WAITING_HELD).toBeGreaterThan(VOICE_MAX_WAITING + 5);
      expect(ctx.sources).toHaveLength(1);
      held.delete('c1');
      voice.update();
      // First the rest of what was held, then what came meanwhile, oldest first.
      expect(ctx.sources[1].buffer?.duration).toBe(2);
      expect(ctx.sources[1].offset).toBeCloseTo(1);
      ctx.sources[1].end();
      expect(ctx.sources[2].buffer?.duration).toBe(10);
      expect(ctx.sources[2].offset).toBe(0);
      ctx.sources[2].end();
      expect(ctx.sources[3].buffer?.duration).toBe(11);
    });

    it('holds one that is between two sentences, and what it says then', async () => {
      await voice.speak('c1', sound);
      ctx.sources[0].end();
      held.add('c1');
      later(ANSWER_GAP_MS * 3);
      await voice.speak('c1', sound);
      expect(voice.speaking).toEqual([]);
      expect(voice.answering).toEqual(['c1']);
      held.delete('c1');
      voice.update();
      expect(voice.speaking).toEqual(['c1']);
      expect(ctx.sources[1].offset).toBe(0);
    });

    it('does not keep those beside it waiting', async () => {
      await voice.speak('c1', sound);
      await voice.speak('c2', sound);
      held.add('c1');
      voice.update();
      expect(voice.speaking).toEqual(['c2']);
      // Let go, it waits for the one that speaks now.
      held.delete('c1');
      voice.update();
      expect(voice.speaking).toEqual(['c2']);
      ctx.sources[1].end();
      later(TURN_LINGER_MS);
      expect(voice.speaking).toEqual(['c1']);
    });

    it('is forgotten when it is silenced', async () => {
      await voice.speak('c1', sound);
      await voice.speak('c1', sound);
      held.add('c1');
      voice.update();
      voice.stop('c1');
      held.delete('c1');
      voice.update();
      expect(voice.speaking).toEqual([]);
      expect(voice.answering).toEqual([]);
    });

    it('hands what is held to the build that takes the page over, which goes on from the same place', async () => {
      await voice.speak('c1', sound);
      await voice.speak('c1', sound);
      await voice.speak('c2', sound);
      ctx.currentTime = 0.5;
      held.add('c1');
      voice.update();
      const handed = voice.handOver();
      expect(handed.map((h) => [h.speaker, h.sounds.map((sound) => sound.from)])).toEqual([['c1', [0.5, 0]]]);

      const next = new FakeContext();
      const after = new AgentVoice({ context: () => next as unknown as AudioContext, headOf: (speaker) => heads[speaker] ?? null, gaze: () => gaze, hrtf: false, held: (speaker) => held.has(speaker), now: () => time });
      after.adopt(handed);
      after.update();
      expect(after.speaking).toEqual([]);
      expect(after.answering).toEqual(['c1']);
      held.delete('c1');
      after.update();
      expect(after.speaking).toEqual(['c1']);
      expect(next.sources[0].offset).toBeCloseTo(0.5);
      next.sources[0].end();
      expect(next.sources[1].offset).toBe(0);
      after.stop();
    });
  });

  it('says who is giving an answer until a while after its last sound, and never a sample', async () => {
    heads['puppet:p'] = heads.c1;
    await voice.speak('c1', sound);
    await voice.speak('puppet:p', sound);
    expect(voice.answering).toEqual(['c1']);
    ctx.sources[0].end();
    later(ANSWER_GAP_MS - 1);
    expect(voice.answering).toEqual(['c1']);
    later(1);
    expect(voice.answering).toEqual([]);
  });
});

describe('the loudness by gaze', () => {
  const head = { pos: { x: 0, y: 1.6, z: 0 }, forward: { x: 0, y: 0, z: -1 } };
  const at = (deg: number) => gazeGain(head, { x: 2 * Math.sin((deg * Math.PI) / 180), y: 1.6, z: -2 * Math.cos((deg * Math.PI) / 180) });

  it('is full within the cone, lowest beyond it, and falls without a step between', () => {
    expect(at(0)).toBe(1);
    expect(at(GAZE_FULL_DEG - 1)).toBe(1);
    expect(at(GAZE_AWAY_DEG + 1)).toBeCloseTo(GAZE_AWAY_GAIN);
    expect(at(180)).toBeCloseTo(GAZE_AWAY_GAIN);
    expect(at((GAZE_FULL_DEG + GAZE_AWAY_DEG) / 2)).toBeCloseTo((1 + GAZE_AWAY_GAIN) / 2);
    for (let deg = 1; deg <= 180; deg++) {
      expect(at(deg)).toBeLessThanOrEqual(at(deg - 1));
      expect(at(deg - 1) - at(deg)).toBeLessThan(0.025);
    }
    expect(at(-70)).toBeCloseTo(at(70));
  });

  it('counts looking up and down too, and is full inside the head', () => {
    expect(gazeGain(head, { x: 0, y: 4, z: 0 })).toBeLessThan(0.3);
    expect(gazeGain(head, head.pos)).toBe(1);
  });
});
