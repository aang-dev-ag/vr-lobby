/** The page's side of the speech worker. */
import { createDspHandler, type DspRequest, type DspResults } from './sttWorker.ts';

export interface SpeechDsp {
  run<T extends DspRequest>(request: T): Promise<DspResults[T['op']]>;
  dispose(): void;
}

/** What of a `Worker` is used. */
export interface DspWorker {
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

const spawnWorker = (): DspWorker | null =>
  typeof Worker === 'undefined' ? null : (new Worker(new URL('./sttWorker.ts', import.meta.url), { type: 'module' }) as unknown as DspWorker);

/** Without workers (Node, the tests) the same work is done in place. */
export function createSpeechDsp(spawn: () => DspWorker | null = spawnWorker): SpeechDsp {
  let worker: DspWorker | null = null;
  let inPlace: ReturnType<typeof createDspHandler> | null = null;
  let serial = 0;
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

  const failAll = (why: string): void => {
    for (const request of waiting.values()) request.reject(new Error(why));
    waiting.clear();
    worker?.terminate();
    worker = null;
  };
  const start = (): DspWorker | null => {
    const made = spawn();
    if (!made) return null;
    made.onmessage = ({ data }) => {
      const answer = data as { id: number; result?: unknown; error?: string };
      const request = waiting.get(answer.id);
      waiting.delete(answer.id);
      if (answer.error !== undefined) request?.reject(new Error(answer.error));
      else request?.resolve(answer.result);
    };
    made.onerror = () => failAll('The speech worker failed.');
    return made;
  };

  return {
    run<T extends DspRequest>(request: T): Promise<DspResults[T['op']]> {
      worker ??= start();
      if (!worker) {
        inPlace ??= createDspHandler();
        return Promise.resolve(inPlace(request) as DspResults[T['op']]);
      }
      const id = ++serial;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
        worker?.postMessage({ id, request });
      });
    },
    dispose: () => failAll('The speech worker was stopped.'),
  };
}
