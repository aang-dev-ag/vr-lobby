/**
 * Box3D on a thread of its own, so that a room too heavy for the page slows down by itself while
 * the picture keeps its frame rate.
 *
 * One request is under way at a time. A frame never waits for it: it shows what is there, and the next
 * request goes out as soon as the answer has come. Time that the engine cannot keep up with is dropped,
 * so an overloaded room runs in slow motion. What is shown then goes evenly from one answer to the next
 * (`pace`), so that it is slow and not jerky.
 *
 * Changes made in between are true here at once and go to the engine with the next request. The answer that
 * comes before that does not know of them, and is corrected by as much (`Unsent`). A body of the friend's
 * that their packets move a little is therefore moved by so much, and not put somewhere: the engine has it
 * further on by then.
 */
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { BodyPose, PhysicsBackend, PhysicsConfig, PhysicsContact, WorldBody, WorldShape } from '../types.ts';
import { finite, NO_CONTACTS, TELEPORT_M } from './backendShared.ts';
import { ANSWER_FLOATS, multiply, type Change, type FromWorker, type StepAnswer, type StepRequest, type ToWorker } from './box3dMessages.ts';
import { copyBodyPose, makeBodyPose } from './noneBackend.ts';

/** Time saved up while the engine is busy; more is dropped. One step of a crowd, so that no request is two. */
const MAX_OWED_SEC = 1 / 50;
/** What is shown may run this much faster than the engine does, to come up to its last answer. */
const CATCH_UP = 1.05;
/** How much a new measure of the engine's speed counts. */
const PACE_WEIGHT = 0.1;
/** Back on the page's thread once the engine needed less than this for so long. */
const CALM_MS = 0.4;
const CALM_SEC = 5;

/** Makes the engine on the page's thread again; `failed`: because this one broke down. */
export type Home = (config: PhysicsConfig, failed: boolean) => PhysicsBackend;

/** The other end: a `Worker`, or in tests the engine itself. */
export interface StepPort {
  send(request: StepRequest): void;
  onAnswer: (answer: StepAnswer) => void;
  onFailed: () => void;
  close(): void;
}

/** What was done to a body since the last request, which the answer to that one does not know of. */
interface Unsent {
  by: Vec3Tuple;
  turn: QuatTuple;
  velocity: boolean;
  /** It was added, or put elsewhere: nothing that answer says of it counts. */
  whole: boolean;
}

interface Body {
  id: string;
  key: number;
  type: WorldBody['type'];
  /** As in the last answer that told of it. */
  pose: BodyPose;
  fromPos: Vec3Tuple;
  fromRot: QuatTuple;
  /** The number of that answer. In later ones it slept. */
  answer: number;
  unsent: Unsent | null;
}

const copy = (from: Readonly<ArrayLike<number>>, to: number[]): void => {
  for (let i = 0; i < to.length; i++) to[i] = from[i]!;
};

export class DetachedBox3d implements PhysicsBackend {
  readonly engine = 'box3d';

  private readonly port: StepPort;
  private readonly home: Home;
  private config: PhysicsConfig;
  private readonly byId = new Map<string, Body>();
  private readonly byKey = new Map<number, Body>();
  private nextKey = 1;
  private changes: Change[] = [];
  private contacts: PhysicsContact[] = [];
  /** The kinematic bodies moved since the last request. */
  private readonly moved = new Set<Body>();
  private readonly unsent = new Set<Body>();
  private owedSec = 0;
  /** Of the request under way; null when the engine is idle. */
  private askedSec: number | null = null;
  /** How far the answers have come, how far the one before had, and how far what is shown has. */
  private answeredSec = 0;
  private beforeSec = 0;
  private shownSec = 0;
  private answers = 0;
  /** Seconds the engine simulates per second of the page. */
  private pace = 1;
  private sinceAnswerSec = 0;
  private calmSec = 0;
  private tookMs = Infinity;
  private failed = false;
  private readonly shown = makeBodyPose();

  constructor(port: StepPort, config: PhysicsConfig, home: Home) {
    this.port = port;
    this.config = config;
    this.home = home;
    port.onAnswer = (answer) => this.take(answer);
    port.onFailed = () => (this.failed = true);
  }

  configure(config: PhysicsConfig): void {
    this.config = config;
    this.changes.push({ do: 'configure', config });
  }

  addBody(id: string, spec: WorldBody, shape: WorldShape, scale: number, pose: BodyPose): void {
    let body = this.byId.get(id);
    if (!body) {
      body = {
        id, key: this.nextKey++, type: spec.type, pose: makeBodyPose(), fromPos: [0, 0, 0], fromRot: [0, 0, 0, 1],
        answer: -1, unsent: null,
      };
      this.byId.set(id, body);
      this.byKey.set(body.key, body);
    }
    body.type = spec.type;
    this.moved.delete(body);
    copyBodyPose(pose, body.pose);
    if (spec.type !== 'dynamic') {
      body.pose.linvel = [0, 0, 0];
      body.pose.angvel = [0, 0, 0];
      body.pose.sleeping = true;
    }
    this.replaced(body);
    const sent = makeBodyPose();
    copyBodyPose(pose, sent);
    this.changes.push({ do: 'add', body: body.key, spec, shape, scale, pose: sent });
  }

  removeBody(id: string): void {
    const body = this.byId.get(id);
    if (!body) return;
    this.byId.delete(id);
    this.byKey.delete(body.key);
    this.moved.delete(body);
    this.unsent.delete(body);
    this.changes.push({ do: 'remove', body: body.key });
  }

  setPose(id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): void {
    const body = this.byId.get(id);
    if (!body || !finite(pos) || !finite(rot)) return;
    if (body.type === 'dynamic' && this.shift(body, pos, rot)) return;
    // Of a kinematic body only where it is when the request goes out counts.
    if (body.type === 'kinematic') this.moved.add(body);
    else this.changes.push({ do: 'pose', body: body.key, pos: [...pos], rot: [...rot] });
    if (body.type === 'dynamic') this.replaced(body);
    copy(pos, body.pose.pos);
    copy(rot, body.pose.rot);
  }

  setVelocity(id: string, linvel: Readonly<Vec3Tuple>, angvel: Readonly<Vec3Tuple>): void {
    const body = this.byId.get(id);
    if (body?.type !== 'dynamic' || !finite(linvel) || !finite(angvel)) return;
    this.changed(body).velocity = true;
    copy(linvel, body.pose.linvel);
    copy(angvel, body.pose.angvel);
    body.pose.sleeping = false;
    this.changes.push({ do: 'velocity', body: body.key, linvel: [...linvel], angvel: [...angvel] });
  }

  applyImpulse(id: string, impulse: Readonly<Vec3Tuple>): void {
    const body = this.byId.get(id);
    if (body?.type !== 'dynamic' || !finite(impulse)) return;
    body.pose.sleeping = false;
    this.changes.push({ do: 'impulse', body: body.key, impulse: [...impulse] });
  }

  /** Lets the engine have the time of this frame, and moves on what is shown. Waits for nothing. */
  step(dtSec: number): void {
    if (!(dtSec > 0)) return;
    this.owedSec = Math.min(this.owedSec + dtSec, Math.max(MAX_OWED_SEC, dtSec));
    this.sinceAnswerSec += dtSec;
    this.calmSec = this.tookMs < CALM_MS ? this.calmSec + dtSec : 0;
    this.shownSec = Math.min(this.answeredSec, Math.max(this.beforeSec, this.shownSec + dtSec * this.pace * CATCH_UP));
    this.ask();
  }

  readBody(id: string, out: BodyPose): boolean {
    const body = this.byId.get(id);
    if (!body) return false;
    const { pose } = body;
    copyBodyPose(pose, out);
    if (body.type !== 'dynamic') {
      out.sleeping = !this.moved.has(body);
      return true;
    }
    const between = this.answeredSec - this.beforeSec;
    if (body.answer !== this.answers || between <= 0 || this.shownSec >= this.answeredSec) return true;
    const t = (this.shownSec - this.beforeSec) / between;
    const { fromPos, fromRot } = body;
    for (let i = 0; i < 3; i++) out.pos[i] = fromPos[i]! + (pose.pos[i]! - fromPos[i]!) * t;
    let same = 0;
    for (let i = 0; i < 4; i++) same += fromRot[i]! * pose.rot[i]!;
    const sign = same < 0 ? -1 : 1;
    let len = 0;
    for (let i = 0; i < 4; i++) {
      const r = fromRot[i]! * (1 - t) * sign + pose.rot[i]! * t;
      out.rot[i] = r;
      len += r * r;
    }
    len = Math.sqrt(len) || 1;
    for (let i = 0; i < 4; i++) out.rot[i]! /= len;
    // It rests when it is seen to.
    out.sleeping = false;
    return true;
  }

  drainContacts(): PhysicsContact[] {
    if (this.contacts.length === 0) return NO_CONTACTS;
    const out = this.contacts;
    this.contacts = [];
    return out;
  }

  moveOn(): PhysicsBackend | null {
    return this.failed || this.calmSec >= CALM_SEC ? this.home(this.config, this.failed) : null;
  }

  dispose(): void {
    this.port.close();
    this.byId.clear();
    this.byKey.clear();
    this.moved.clear();
    this.unsent.clear();
    this.changes = [];
    this.contacts = [];
  }

  private ask(): void {
    if (this.askedSec !== null || this.owedSec <= 0) return;
    for (const body of this.moved) {
      this.changes.push({ do: 'pose', body: body.key, pos: [...body.pose.pos], rot: [...body.pose.rot] });
    }
    this.moved.clear();
    for (const body of this.unsent) body.unsent = null;
    this.unsent.clear();
    this.askedSec = this.owedSec;
    this.owedSec = 0;
    const { changes } = this;
    this.changes = [];
    this.port.send({ changes, seconds: this.askedSec });
  }

  private take(answer: StepAnswer): void {
    const asked = this.askedSec ?? 0;
    this.askedSec = null;
    this.tookMs = answer.tookMs;
    if (this.sinceAnswerSec > 0) {
      this.pace += (Math.min(1, asked / this.sinceAnswerSec) - this.pace) * PACE_WEIGHT;
      this.sinceAnswerSec = 0;
    }
    this.beforeSec = this.answeredSec;
    this.answeredSec += asked;
    this.answers++;
    const { states } = answer;
    for (let at = 0; at < states.length; at += ANSWER_FLOATS) {
      const body = this.byKey.get(states[at]!);
      if (body?.type === 'dynamic') this.takeState(body, states, at + 1);
    }
    for (const { kind, a, b } of answer.contacts) {
      const [first, second] = [this.byKey.get(a), this.byKey.get(b)];
      if (first && second) this.contacts.push({ kind, a: first.id, b: second.id });
    }
    this.ask();
  }

  private takeState(body: Body, states: Float32Array, at: number): void {
    const { pose, unsent } = body;
    if (unsent?.whole) return;
    copy(pose.pos, body.fromPos);
    copy(pose.rot, body.fromRot);
    for (let i = 0; i < 3; i++) pose.pos[i] = states[at + 1 + i]! + (unsent ? unsent.by[i]! : 0);
    for (let i = 0; i < 4; i++) pose.rot[i] = states[at + 4 + i]!;
    if (unsent) multiply(unsent.turn, pose.rot, pose.rot);
    if (!unsent?.velocity) {
      for (let i = 0; i < 3; i++) pose.linvel[i] = states[at + 8 + i]!;
      for (let i = 0; i < 3; i++) pose.angvel[i] = states[at + 11 + i]!;
    }
    pose.sleeping = states[at] === 1 && !unsent;
    body.answer = this.answers;
  }

  private changed(body: Body): Unsent {
    body.unsent ??= { by: [0, 0, 0], turn: [0, 0, 0, 1], velocity: false, whole: false };
    this.unsent.add(body);
    return body.unsent;
  }

  /** Nothing said of the body before counts any more, and it is shown where it was put. */
  private replaced(body: Body): void {
    this.changed(body).whole = true;
    body.answer = -1;
  }

  /** Moves the body from where it is shown to `pos`, if that is near. */
  private shift(body: Body, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>): boolean {
    const { pose, fromPos, fromRot } = body;
    const shown = this.shown;
    this.readBody(body.id, shown);
    const by: Vec3Tuple = [pos[0] - shown.pos[0], pos[1] - shown.pos[1], pos[2] - shown.pos[2]];
    if (Math.hypot(...by) > TELEPORT_M) return false;
    const turn: QuatTuple = [0, 0, 0, 1];
    multiply(rot, [-shown.rot[0], -shown.rot[1], -shown.rot[2], shown.rot[3]], turn);
    const unsent = this.changed(body);
    for (let i = 0; i < 3; i++) {
      pose.pos[i]! += by[i]!;
      fromPos[i]! += by[i]!;
      unsent.by[i]! += by[i]!;
    }
    multiply(turn, pose.rot, pose.rot);
    multiply(turn, fromRot, fromRot);
    multiply(turn, unsent.turn, unsent.turn);
    pose.sleeping = false;
    this.changes.push({ do: 'shift', body: body.key, by, turn });
    return true;
  }
}

/** Starts the thread. Rejects where there are none, or the engine does not load there. */
export function startDetached(config: PhysicsConfig, home: Home): Promise<DetachedBox3d> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./box3dWorker.ts', import.meta.url), { type: 'module', name: 'vr-lobby-physics' });
    const say = (message: ToWorker): void => worker.postMessage(message);
    const port: StepPort = {
      send: (request) => say({ request }),
      onAnswer: () => {},
      onFailed: () => {},
      close: () => worker.terminate(),
    };
    const fail = (why: string): void => {
      worker.terminate();
      port.onFailed();
      reject(new Error(why));
    };
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if ('answer' in data) port.onAnswer(data.answer);
      else if ('failed' in data) fail(data.failed);
      else resolve(new DetachedBox3d(port, config, home));
    };
    worker.onerror = (event) => fail(event.message || 'the physics thread stopped');
    say({ start: config });
  });
}
