/** Runs Box3D on a thread of its own, for a room that is too much work for the page's (`box3dDetached.ts`). */
import type { PhysicsConfig } from '../types.ts';
import { Box3dBackend, loadBox3d } from './box3dBackend.ts';
import { ANSWER_FLOATS, multiply, type Change, type FromWorker, type StepAnswer, type StepRequest, type ToWorker } from './box3dMessages.ts';
import { makeBodyPose } from './noneBackend.ts';

/** The engine with what the page asked of it. Apart from the thread, for the tests. */
export class StepServer {
  private readonly backend: Box3dBackend;
  /** The dynamic bodies, and whether the page knows that they rest. */
  private readonly resting = new Map<number, boolean>();
  private readonly pose = makeBodyPose();
  private states = new Float32Array(64 * ANSWER_FLOATS);

  constructor(backend: Box3dBackend) {
    this.backend = backend;
  }

  answer({ changes, seconds }: StepRequest): StepAnswer {
    for (const change of changes) this.change(change);
    const from = performance.now();
    this.backend.step(seconds);
    const tookMs = performance.now() - from;
    const states = this.collect();
    const contacts = this.backend.drainContacts().map(({ kind, a, b }) => ({ kind, a: Number(a), b: Number(b) }));
    return { tookMs, states, contacts };
  }

  private change(change: Change): void {
    const { backend, resting } = this;
    if (change.do === 'configure') return backend.configure(change.config);
    const id = String(change.body);
    switch (change.do) {
      case 'add':
        backend.addBody(id, change.spec, change.shape, change.scale, change.pose);
        if (change.spec.type === 'dynamic') resting.set(change.body, false);
        else resting.delete(change.body);
        break;
      case 'remove':
        backend.removeBody(id);
        resting.delete(change.body);
        break;
      case 'pose':
        backend.setPose(id, change.pos, change.rot);
        break;
      case 'shift': {
        const { pose } = this;
        if (!backend.readBody(id, pose)) break;
        for (let i = 0; i < 3; i++) pose.pos[i]! += change.by[i]!;
        multiply(change.turn, pose.rot, pose.rot);
        backend.setPose(id, pose.pos, pose.rot);
        break;
      }
      case 'velocity':
        backend.setVelocity(id, change.linvel, change.angvel);
        break;
      case 'impulse':
        backend.applyImpulse(id, change.impulse);
        break;
    }
  }

  private collect(): Float32Array<ArrayBuffer> {
    const { backend, pose, resting } = this;
    if (this.states.length < resting.size * ANSWER_FLOATS) this.states = new Float32Array(resting.size * 2 * ANSWER_FLOATS);
    const { states } = this;
    let at = 0;
    for (const [body, rests] of resting) {
      backend.readBody(String(body), pose);
      if (pose.sleeping && rests) continue;
      if (pose.sleeping !== rests) resting.set(body, pose.sleeping);
      states[at] = body;
      states[at + 1] = Number(pose.sleeping);
      states.set(pose.pos, at + 2);
      states.set(pose.rot, at + 5);
      states.set(pose.linvel, at + 9);
      states.set(pose.angvel, at + 12);
      at += ANSWER_FLOATS;
    }
    return states.slice(0, at);
  }
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
}

function serve(scope: WorkerScope): void {
  let server: StepServer | null = null;
  const start = (config: PhysicsConfig): Promise<void> =>
    loadBox3d().then(
      (native) => {
        server = new StepServer(new Box3dBackend(native, config));
        scope.postMessage({ ready: true });
      },
      (err: unknown) => scope.postMessage({ failed: err instanceof Error ? err.message : String(err) }),
    );
  scope.onmessage = ({ data }) => {
    if ('start' in data) return void start(data.start);
    if (!server) return;
    const answer = server.answer(data.request);
    scope.postMessage({ answer }, [answer.states.buffer]);
  };
}

if (typeof document === 'undefined' && typeof self !== 'undefined' && 'importScripts' in self) serve(self as unknown as WorkerScope);
