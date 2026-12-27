import type { Sandbox, SandboxEvents, SandboxFactory } from './types.ts';

/**
 * Runs a script's real program without a worker, for tests: the same shim and messages, but no
 * thread and NO PROTECTION. Only for scripts written here. A script that never yields hangs the test.
 */
export const createInlineSandbox: SandboxFactory = (source: string, events: SandboxEvents): Sandbox => {
  let closed = false;
  const listeners = new Map<string, (ev: unknown) => void>();
  const later = (fn: () => void): void => queueMicrotask(() => closed || fn());
  const self = {
    postMessage: (text: string) => later(() => events.message(text)),
    addEventListener: (type: string, fn: (ev: unknown) => void) => listeners.set(type, fn),
  };
  later(() => {
    try {
      new Function('self', source)(self);
    } catch (err) {
      events.failed(String(err));
    }
  });
  return {
    post: (text) => later(() => listeners.get('message')?.({ data: text })),
    close: () => {
      closed = true;
    },
  };
};

/** A sandbox whose far end is the test: `received` is what the page sent, `say` answers. */
export function createFakeSandboxes(): {
  create: SandboxFactory;
  all: Array<{ source: string; received: any[]; closed: boolean; say(message: object | string): void; fail(reason: string): void }>;
} {
  const all: ReturnType<typeof createFakeSandboxes>['all'] = [];
  return {
    all,
    create: (source, events) => {
      const box = {
        source,
        received: [] as any[],
        closed: false,
        say: (message: object | string) => events.message(typeof message === 'string' ? message : JSON.stringify(message)),
        fail: (reason: string) => events.failed(reason),
      };
      all.push(box);
      return { post: (text) => void box.received.push(JSON.parse(text)), close: () => void (box.closed = true) };
    },
  };
}
