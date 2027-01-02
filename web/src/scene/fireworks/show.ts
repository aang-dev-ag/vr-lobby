import type * as THREE from 'three';
import { ShowLight } from './glow.ts';
import { buildProgram, type Program } from './program.ts';
import { seeded } from './shells.ts';
import { ShowSound } from './sound.ts';
import { SparkPool } from './sparks.ts';

/** A thing's sparks are written this long before its time, so that a slow frame does not make it late. */
const AHEAD_SEC = 0.25;
/** What was fired longer ago than this has gone out: a player who comes in later does not need it. */
const SEEN_FOR_SEC = 12;

/**
 * The fireworks show in the sky of the room. It runs by its own clock from `start`, so a page that is told
 * how far the other one is shows the same moment.
 */
export class FireworksShow {
  private readonly program: Program = buildProgram();
  private pool: SparkPool | null = null;
  private sound: ShowSound | null = null;
  private light: ShowLight | null = null;
  private startedAt: number | null = null;
  private next = 0;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly audio: () => AudioContext | null,
    private readonly audioOut?: (ctx: AudioContext) => AudioNode,
  ) {}

  get seconds(): number {
    return this.program.seconds;
  }

  /** Begins, `elapsedMs` into the show. */
  start(elapsedMs: number, nowMs: number): void {
    this.stop();
    this.startedAt = nowMs - elapsedMs;
    const from = elapsedMs / 1000 - SEEN_FOR_SEC;
    this.next = this.program.events.findIndex((event) => event.t >= from);
    if (this.next < 0) this.next = this.program.events.length;
    this.pool = new SparkPool();
    this.scene.add(this.pool.points);
    this.light = new ShowLight(this.scene);
    const ctx = this.audio();
    this.sound = ctx ? new ShowSound(ctx, this.audioOut?.(ctx)) : null;
  }

  /** Ends it and takes it out of the room. */
  stop(): void {
    this.startedAt = null;
    this.sound?.stop();
    this.sound = null;
    this.light?.restore();
    this.light = null;
    if (this.pool) {
      this.scene.remove(this.pool.points);
      this.pool.dispose();
      this.pool = null;
    }
  }

  /** Every frame. False once the show is over. */
  update(nowMs: number): boolean {
    if (this.startedAt === null || !this.pool) return false;
    const sec = (nowMs - this.startedAt) / 1000;
    if (sec >= this.program.seconds) {
      this.stop();
      return false;
    }
    const events = this.program.events;
    while (this.next < events.length && events[this.next]!.t <= sec + AHEAD_SEC) {
      const event = events[this.next++]!;
      event.fire(this.pool, seeded(event.seed));
      // A page that had no sound when the show began may have it by now.
      if (!this.sound) {
        const ctx = this.audio();
        if (ctx) this.sound = new ShowSound(ctx, this.audioOut?.(ctx));
      }
      if (this.sound) for (const cue of event.cues) this.sound.play(cue, cue.t - sec);
      if (this.light) for (const cue of event.cues) this.light.add(cue);
    }
    this.pool.flush();
    this.pool.setTime(sec);
    this.light?.update(sec);
    return true;
  }
}
