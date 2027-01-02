/** A browser's storage and a clock for the tests of the panel host. */
import type { Change } from '../types.ts';
import type { UiFrame } from '../../agents/agentLink.ts';
import type { McpSession, McpToolResult, StoredPanel } from '../../minimalBridge/contracts.ts';
import type { Clock } from './panel.ts';
import { createAgentUiHost, type AgentUiHostOptions } from './runtime.ts';

export class FakeClock implements Clock {
  time = 1_000_000;
  private timers: Array<{ at: number; run: () => void }> = [];

  now(): number {
    return this.time;
  }

  setTimeout(run: () => void, ms: number): unknown {
    const timer = { at: this.time + ms, run };
    this.timers.push(timer);
    return timer;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((t) => t !== handle);
  }

  get pending(): number {
    return this.timers.length;
  }

  /** Moves on, running what comes due on the way. */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const next = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.clearTimeout(next);
      this.time = next.at;
      next.run();
    }
    this.time = end;
  }
}

export function fakeStorage() {
  const panels = new Map<string, StoredPanel>();
  return {
    panels,
    get: (_store: string, key: string) => Promise.resolve(structuredClone(panels.get(key)) as never),
    put: (_store: string, key: string, value: unknown) => {
      panels.set(key, structuredClone(value) as StoredPanel);
      return Promise.resolve();
    },
    delete: (_store: string, key: string) => {
      panels.delete(key);
      return Promise.resolve();
    },
  };
}

export const HOSTED: McpSession = { id: 's1', bridge: '', tag: 'c1' };
export const OUTSIDER: McpSession = { id: 's2', bridge: '' };

export function button(id: string, action: Record<string, unknown>) {
  return { type: 'button', id, label: id, action };
}

export const widget = (...children: unknown[]) => ({ root: { type: 'column', children } });

export async function harness(options: Partial<AgentUiHostOptions> = {}) {
  const clock = new FakeClock();
  const storage = options.storage ? (options.storage as ReturnType<typeof fakeStorage>) : fakeStorage();
  const frames: UiFrame[] = [];
  const changes: Array<Change | null> = [];
  const errors: unknown[] = [];
  const host = createAgentUiHost({
    storage,
    clock,
    convo: 'c1',
    convoOf: (session) => session.tag ?? null,
    onUi: (frame) => frames.push(frame),
    onAgentChange: (change) => changes.push(change),
    onError: (error) => errors.push(error),
    ...options,
  });
  await host.flushed();

  const call = async (name: string, args: Record<string, unknown> = {}, session = HOSTED): Promise<McpToolResult> =>
    host.call(session, name, args, new AbortController().signal);
  /** The JSON a tool answered with; a refusal fails the test. */
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    const [first] = result.content;
    if (result.isError || first?.type !== 'text') throw new Error(first?.type === 'text' ? first.text : 'no text');
    return JSON.parse(first.text) as Record<string, any>;
  };
  const refusal = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    const [first] = result.content;
    return result.isError && first?.type === 'text' ? first.text : `not refused: ${JSON.stringify(result)}`;
  };
  const press = (node: string, value?: boolean | number, id = 'w') => {
    const revision = [...frames].reverse().find((f) => 'panel' in f)!.revision;
    return host.sendUiInput({ revision, widget: id, node, ...(value === undefined ? {} : { value }) });
  };
  const state = () => frames.at(-1)!.state as Record<string, unknown>;
  return { host, clock, storage, frames, changes, errors, call, ok, refusal, press, state };
}
