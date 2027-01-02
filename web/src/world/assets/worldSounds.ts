/**
 * Plays the `sound` of entities where they are, through the audio context the friend's voice uses, so
 * the listener is already in place. That context exists only once the player has clicked or pressed a
 * key, and nothing is heard before: loops wait for it, other sounds that are late are left out.
 */
import type { WorldChange, WorldEvent, WorldSound, WorldStore } from '../types.ts';
import type { WorldAssets } from './worldAssets.ts';
import { roomPlaysWhile } from '../../ui/roomPlaying.ts';
import { zoneOutput } from '../../audio/zoneBus.ts';

/** More at once are hard to tell apart, and each costs time on the audio thread. The oldest gives way. */
const MAX_PLAYING = 16;
/** A sound that is not repeated belongs to a moment; after this long the moment has passed. */
const LATE_MS = 5000;
const FADE_S = 0.02;

export interface WorldSoundsOptions {
  store: Pick<WorldStore, 'entities' | 'get' | 'subscribe'>;
  assets: Pick<WorldAssets, 'meta' | 'read' | 'subscribe' | 'reportBroken'>;
  /** Null until the player has done something that lets the page make sound. */
  context: () => AudioContext | null;
  /** Where the entity is drawn. */
  positionOf: (id: string) => { x: number; y: number; z: number } | null;
  /** Head-related filters; without them only left and right are told apart, which costs far less. */
  hrtf: boolean;
  now?: () => number;
  /** What this player has that entity's sound multiplied by (audio/soundLevels.ts). */
  levelOf?: (id: string) => number;
}

interface Voice {
  source: AudioBufferSourceNode;
  gain: GainNode;
  panner: PannerNode;
  /** The player's own loudness the gain was last sent towards. */
  level: number;
  /** On the context's clock, set back by where it started. */
  startedAt: number;
  x: number;
  y: number;
  z: number;
}

interface Item {
  id: string;
  sound: WorldSound;
  /** It should play and does not yet. */
  wanted: { since: number; from: number } | null;
  voice: Voice | null;
}

interface Decoded {
  users: Set<string>;
  buffer: AudioBuffer | null;
  loading: boolean;
}

/** Loops that were running, for the next build of the page. */
export type WorldSoundsSnapshot = Array<{ id: string; at_s: number }>;

export class WorldSounds {
  private readonly items = new Map<string, Item>();
  private readonly waiting = new Set<Item>();
  /** In the order they started. */
  private readonly playing = new Set<Item>();
  private readonly decoded = new Map<string, Decoded>();
  private readonly stops: Array<() => void> = [];
  private master: { ctx: AudioContext; node: DynamicsCompressorNode } | null = null;
  private justReset = false;
  /** A whole world is being taken over: what is in it did not appear just now. */
  private takingOver = false;
  private disposed = false;

  constructor(private readonly opts: WorldSoundsOptions) {
    for (const { id, sound } of opts.store.entities()) {
      if (sound) this.set(id, sound, sound.autoplay === true && sound.loop === true);
    }
    this.stops.push(
      // Both lobbies play the world's sounds: one that ends is turned down in the friend's PC sound. A loop is not.
      roomPlaysWhile('a sound of the room', () => this.playsOnce()),
      opts.store.subscribe((change) => this.onChange(change)),
      opts.assets.subscribe((hash) => {
        if (this.decoded.has(hash)) this.tryWaiting();
      }),
    );
  }

  /** Something plays that is over by itself. */
  private playsOnce(): boolean {
    for (const item of this.playing) if (item.sound.loop !== true) return true;
    return false;
  }

  private now(): number {
    return (this.opts.now ?? performance.now.bind(performance))();
  }

  private onChange(change: WorldChange): void {
    switch (change.kind) {
      case 'reset':
        for (const id of [...this.items.keys()]) this.drop(id);
        this.justReset = true;
        queueMicrotask(() => {
          this.justReset = false;
          this.takingOver = false;
        });
        break;
      case 'physics':
        // A join and a live update bring reset, physics and spawns in one go; a cleared room only the first.
        if (this.justReset) this.takingOver = true;
        break;
      case 'spawn': {
        const { id, sound } = change.entity;
        this.drop(id);
        if (sound) this.set(id, sound, sound.autoplay === true && (sound.loop === true || !this.takingOver));
        break;
      }
      case 'update':
        if (change.patch.sound !== undefined) this.replace(change.entity.id, change.entity.sound);
        break;
      case 'remove':
        this.drop(change.entity.id);
        break;
      case 'event': {
        const item = this.items.get(change.event.id ?? '');
        if (!item) break;
        // A peer that hands its world over says how far its loops are.
        const at = change.event.data?.at_s;
        if (change.event.name === 'play') this.play(item, change.remote && typeof at === 'number' && at > 0 ? at : 0);
        else if (change.event.name === 'stop') this.stop(item);
        break;
      }
    }
  }

  private set(id: string, sound: WorldSound, play: boolean): void {
    const item: Item = { id, sound, wanted: null, voice: null };
    this.items.set(id, item);
    const entry = this.decoded.get(sound.asset);
    if (entry) entry.users.add(id);
    else this.decoded.set(sound.asset, { users: new Set([id]), buffer: null, loading: false });
    if (play) this.play(item);
  }

  private drop(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    this.stop(item);
    this.items.delete(id);
    const entry = this.decoded.get(item.sound.asset);
    entry?.users.delete(id);
    if (entry?.users.size === 0) this.decoded.delete(item.sound.asset);
  }

  private replace(id: string, sound: WorldSound | undefined): void {
    const item = this.items.get(id);
    if (!sound) return this.drop(id);
    if (!item || item.sound.asset !== sound.asset) {
      this.drop(id);
      this.set(id, sound, sound.autoplay === true);
      return;
    }
    const before = item.sound;
    item.sound = sound;
    if (item.voice) {
      const { gain, panner, source, level } = item.voice;
      gain.gain.setTargetAtTime((sound.volume ?? 1) * level, gain.context.currentTime, FADE_S);
      panner.refDistance = sound.ref_distance ?? 1;
      source.loop = sound.loop === true;
    }
    if (sound.autoplay && !before.autoplay && !item.voice) this.play(item);
  }

  /** From the start, also when it is playing. */
  private play(item: Item, from = 0): void {
    this.stop(item);
    item.wanted = { since: this.now(), from };
    this.waiting.add(item);
    this.tryWaiting();
  }

  private stop(item: Item): void {
    item.wanted = null;
    this.waiting.delete(item);
    this.playing.delete(item);
    const { voice } = item;
    item.voice = null;
    if (!voice) return;
    // A short fade, as cutting a wave off makes a click.
    const t = voice.source.context.currentTime;
    voice.gain.gain.setTargetAtTime(0, t, FADE_S / 4);
    voice.source.onended = () => release(voice);
    voice.source.stop(t + FADE_S);
    // A context that is suspended or closed never says that it ended.
    if (voice.source.context.state !== 'running') release(voice);
  }

  private tryWaiting(): void {
    if (this.waiting.size === 0) return;
    const ctx = this.opts.context();
    const now = this.now();
    for (const item of this.waiting) {
      const wanted = item.wanted!;
      if (!item.sound.loop && now - wanted.since > LATE_MS) {
        item.wanted = null;
        this.waiting.delete(item);
        continue;
      }
      if (ctx?.state !== 'running') continue;
      const entry = this.decoded.get(item.sound.asset)!;
      if (entry.buffer) this.begin(item, ctx, entry.buffer, wanted.from);
      else void this.decode(item.sound.asset, entry, ctx);
    }
  }

  private async decode(hash: string, entry: Decoded, ctx: AudioContext): Promise<void> {
    if (entry.loading || this.opts.assets.meta(hash) === null) return;
    entry.loading = true;
    try {
      const bytes = await this.opts.assets.read(hash);
      // A copy: decoding takes the buffer away.
      const buffer = bytes && (await ctx.decodeAudioData(bytes.slice().buffer));
      if (!buffer || this.disposed) return;
      entry.buffer = buffer;
      this.opts.assets.reportBroken(hash, null);
      this.tryWaiting();
    } catch (err) {
      this.opts.assets.reportBroken(hash, `the sound cannot be decoded: ${err instanceof Error ? err.message : String(err)}`);
      // Asking again every frame would not help.
      for (const id of entry.users) {
        const item = this.items.get(id);
        if (item) this.stop(item);
      }
    } finally {
      entry.loading = false;
    }
  }

  private output(ctx: AudioContext): AudioNode {
    if (this.master?.ctx !== ctx) {
      // Many loud things at once would otherwise clip, right at the player's ears.
      const node = ctx.createDynamicsCompressor();
      node.connect(zoneOutput(ctx, 'world'));
      this.master = { ctx, node };
    }
    return this.master.node;
  }

  private begin(item: Item, ctx: AudioContext, buffer: AudioBuffer, from: number): void {
    const { sound } = item;
    this.waiting.delete(item);
    item.wanted = null;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = sound.loop === true;
    const gain = ctx.createGain();
    const level = this.opts.levelOf?.(item.id) ?? 1;
    gain.gain.value = (sound.volume ?? 1) * level;
    const panner = ctx.createPanner();
    panner.panningModel = this.opts.hrtf ? 'HRTF' : 'equalpower';
    panner.distanceModel = 'inverse';
    panner.refDistance = sound.ref_distance ?? 1;
    panner.rolloffFactor = 1;
    source.connect(gain).connect(panner).connect(this.output(ctx));
    const offset = from % buffer.duration;
    const voice: Voice = { source, gain, panner, level, startedAt: ctx.currentTime - offset, x: 0, y: 0, z: 0 };
    const p = this.opts.positionOf(item.id);
    if (p) {
      voice.x = p.x;
      voice.y = p.y;
      voice.z = p.z;
    }
    panner.positionX.value = voice.x;
    panner.positionY.value = voice.y;
    panner.positionZ.value = voice.z;
    source.onended = () => {
      release(voice);
      if (item.voice !== voice) return;
      item.voice = null;
      this.playing.delete(item);
    };
    item.voice = voice;
    this.playing.add(item);
    source.start(0, offset);
    if (this.playing.size > MAX_PLAYING) this.stop(this.playing.values().next().value!);
  }

  /** Once per frame, after the poses. */
  update(): void {
    this.tryWaiting();
    for (const { id, sound, voice } of this.playing) {
      const level = this.opts.levelOf?.(id) ?? 1;
      if (voice && level !== voice.level) {
        voice.level = level;
        voice.gain.gain.setTargetAtTime((sound.volume ?? 1) * level, voice.gain.context.currentTime, FADE_S);
      }
      const p = this.opts.positionOf(id);
      if (!p || !voice || (p.x === voice.x && p.y === voice.y && p.z === voice.z)) continue;
      voice.x = p.x;
      voice.y = p.y;
      voice.z = p.z;
      const { panner } = voice;
      const t = panner.context.currentTime;
      panner.positionX.setTargetAtTime(p.x, t, 0.015);
      panner.positionY.setTargetAtTime(p.y, t, 0.015);
      panner.positionZ.setTargetAtTime(p.z, t, 0.015);
    }
  }

  /** Ids of the entities that are heard now. */
  get playingIds(): string[] {
    return Array.from(this.playing, ({ id }) => id);
  }

  snapshot(): WorldSoundsSnapshot {
    const running = Array.from(this.playing).filter(({ sound }) => sound.loop);
    return [
      ...running.map(({ id, voice }) => ({ id, at_s: Math.max(0, voice!.source.context.currentTime - voice!.startedAt) })),
      ...Array.from(this.waiting).filter(({ sound }) => sound.loop).map(({ id, wanted }) => ({ id, at_s: wanted!.from })),
    ];
  }

  /**
   * For a peer that takes this world over: it starts the loops that have `autoplay` and no others,
   * from their beginning. These events bring it to what is heard here.
   */
  joinEvents(): WorldEvent[] {
    const running = new Map(this.snapshot().map(({ id, at_s }) => [id, at_s]));
    const events: WorldEvent[] = [];
    for (const { id, sound } of this.items.values()) {
      if (!sound.loop) continue;
      const at = running.get(id);
      if (at !== undefined) events.push({ name: 'play', id, data: { at_s: Math.round(at * 1000) / 1000 } });
      else if (sound.autoplay) events.push({ name: 'stop', id });
    }
    return events;
  }

  /** Exactly these loops go on: one with `autoplay` may have been stopped, one without started. */
  restore(loops: WorldSoundsSnapshot): void {
    for (const item of [...this.waiting, ...this.playing]) this.stop(item);
    for (const { id, at_s } of loops) {
      const item = this.items.get(id);
      if (item) this.play(item, at_s);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const stop of this.stops) stop();
    for (const id of [...this.items.keys()]) this.drop(id);
    this.master?.node.disconnect();
    this.master = null;
  }
}

function release({ source, gain, panner }: Voice): void {
  source.disconnect();
  gain.disconnect();
  panner.disconnect();
}
