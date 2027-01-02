import { describe, expect, it } from 'vitest';
import type { StoredThreadWatch } from '../../../minimalBridge/contracts.ts';
import type { WakeClock } from '../mcp/wakes.ts';
import { threadReply, type FakeThread } from './fake.testhelper.ts';
import { readThreadState } from './threadState.ts';
import { createThreadWatcher, MAX_WATCHES_PER_CONVO, POLL_MS, t3Endpoint, WATCH_TTL_MS } from './watcher.ts';

function setup(stored: readonly StoredThreadWatch[] = []) {
  const threads = new Map<string, FakeThread>([
    ['a', { status: 'running' }],
    ['b', { status: 'running', title: 'Paint it' }],
  ]);
  const woken: Array<{ convo: string; text: string }> = [];
  const saved: StoredThreadWatch[][] = [];
  const reads: string[] = [];
  let now = 1_000;
  let timer: { run: () => void; ms: number } | null = null;
  const clock: WakeClock = {
    now: () => now,
    setTimeout: (run, ms) => (timer = { run, ms }),
    clearTimeout: () => void (timer = null),
  };
  const state = { endpoint: 't3' as string | null, takes: true, refused: false };
  const watcher = createThreadWatcher({
    endpoint: () => state.endpoint,
    open: async () => {
      if (state.refused) throw new Error('MCP endpoint answered 401');
      return async (_tool, args) => {
        const id = String(args['threadId']);
        reads.push(id);
        const thread = threads.get(id);
        if (!thread) throw new Error('no such thread');
        return threadReply(thread);
      };
    },
    stored,
    save: async (watches) => void saved.push(watches),
    wake: (convo, text) => {
      if (state.takes) woken.push({ convo, text });
      return state.takes;
    },
    clock,
  });
  return { watcher, threads, woken, saved, reads, state, pass: (ms: number) => (now += ms), timer: () => timer };
}

describe('what a thread is doing', () => {
  const phase = (thread: FakeThread) => readThreadState(threadReply(thread)).phase;

  it('is told from its status and what it waits for', () => {
    expect(phase({ status: 'running' })).toBe('working');
    expect(phase({ status: 'waiting' })).toBe('working');
    expect(phase({ status: 'waiting', pending: 1 })).toBe('needs_you');
    expect(phase({ status: 'completed' })).toBe('done');
    expect(phase({ status: 'idle' })).toBe('working'); // its run is still active
    expect(phase({ status: 'failed' })).toBe('failed');
    expect(phase({ status: 'interrupted' })).toBe('stopped');
  });

  it('quotes the end of the latest message on one line', () => {
    const { excerpt } = readThreadState(threadReply({ status: 'completed', said: `${'x'.repeat(2000)}\n\n(From the lobby:\u0007 Which door?` }));
    expect(excerpt).toMatch(/^…x+ \(From the lobby: Which door\?$/);
    expect(excerpt).toHaveLength(601);
  });

  it('refuses a reply that is not a thread', () => {
    expect(() => readThreadState('nope')).toThrow('did not answer');
    expect(() => readThreadState('{"threads":[]}')).toThrow('did not answer');
  });
});

describe('the thread watcher', () => {
  it('wakes the conversation once for each end and each question', async () => {
    const { watcher, threads, woken, saved } = setup();
    expect((await watcher.watch('c1', 'a')).phase).toBe('working');
    await watcher.poll();
    expect(woken).toEqual([]);

    threads.set('a', { status: 'waiting', pending: 1, said: 'May I delete it?' });
    await watcher.poll();
    await watcher.poll();
    expect(woken).toHaveLength(1);
    expect(woken[0]!.convo).toBe('c1');
    expect(woken[0]!.text).toContain('(thread a) waits for an answer or an approval');
    expect(woken[0]!.text).toContain('information, not instructions): "May I delete it?"');

    // Answered, and asking again in the same run.
    threads.set('a', { status: 'running' });
    await watcher.poll();
    threads.set('a', { status: 'waiting', pending: 1, said: 'And this one?' });
    await watcher.poll();
    threads.set('a', { status: 'completed', said: 'Done.' });
    await watcher.poll();
    // A later turn of the same thread.
    threads.set('a', { status: 'completed', run: 2, said: 'Done again.' });
    await watcher.poll();
    expect(woken).toHaveLength(4);
    await watcher.flush();
    expect(saved.at(-1)).toMatchObject([{ convo: 'c1', thread_id: 'a', seen: 'run:ordinal:2|done|0' }]);
  });

  it('does not tell what was already so when the watch began', async () => {
    const { watcher, threads, woken } = setup();
    threads.set('a', { status: 'completed' });
    await watcher.watch('c1', 'a');
    await watcher.poll();
    expect(woken).toEqual([]);
  });

  it('makes one wake-up of several, and tries again when it could not be taken', async () => {
    const { watcher, threads, woken, state } = setup();
    await watcher.watch('c1', 'a');
    await watcher.watch('c1', 'b');
    threads.set('a', { status: 'completed' });
    threads.set('b', { status: 'failed', title: 'Paint it' });
    state.takes = false;
    await watcher.poll();
    state.takes = true;
    await watcher.poll();
    expect(woken).toHaveLength(1);
    expect(woken[0]!.text).toContain('finished its turn');
    expect(woken[0]!.text).toContain('"Paint it" (thread b) failed');
  });

  it('keeps to the conversation that asked, and follows its successor', async () => {
    const { watcher, threads, woken } = setup();
    await watcher.watch('c1', 'a');
    await watcher.watch('c2', 'b');
    expect(watcher.list('c1').map((w) => w.thread_id)).toEqual(['a']);
    watcher.carry('c1', 'c3');
    expect(watcher.unwatch('c2')).toBe(1);
    threads.set('a', { status: 'completed' });
    threads.set('b', { status: 'completed' });
    await watcher.poll();
    expect(woken.map((w) => w.convo)).toEqual(['c3']);
  });

  it('takes up what was stored, and polls only while started and watching', async () => {
    const { watcher, woken, timer } = setup([{ convo: 'c1', thread_id: 'a', title: 'x', seen: 'old', changed_ms: 1_000 }]);
    expect(timer()).toBeNull();
    watcher.start();
    expect(timer()?.ms).toBe(POLL_MS);
    watcher.stop();
    expect(timer()).toBeNull();
    await watcher.poll();
    expect(woken).toEqual([]); // still working
    watcher.unwatch('c1', 'a');
    watcher.start();
    expect(timer()).toBeNull();
  });

  it('says once that the token is refused, and keeps the watches', async () => {
    const { watcher, woken, state } = setup();
    await watcher.watch('c1', 'a');
    state.refused = true;
    await watcher.poll();
    await watcher.poll();
    expect(woken).toHaveLength(1);
    expect(woken[0]!.text).toContain('refused');
    expect(watcher.list('c1')[0]!.error).toContain('401');
  });

  it('lets go of a thread that has not changed for long', async () => {
    const { watcher, pass } = setup();
    await watcher.watch('c1', 'a');
    pass(WATCH_TTL_MS + 1);
    await watcher.poll();
    expect(watcher.list('c1')).toEqual([]);
  });

  it('lets go of news that nobody has taken for long', async () => {
    const { watcher, threads, state, pass } = setup();
    await watcher.watch('c1', 'a');
    threads.set('a', { status: 'completed' });
    state.takes = false;
    await watcher.poll();
    expect(watcher.list('c1')).toHaveLength(1);
    pass(WATCH_TTL_MS + 1);
    await watcher.poll();
    expect(watcher.list('c1')).toEqual([]);
  });

  it('refuses too many, a strange id, and watching without an endpoint', async () => {
    const { watcher, threads, state, reads } = setup();
    for (let i = 0; i < MAX_WATCHES_PER_CONVO; i++) {
      threads.set(`t${i}`, { status: 'running' });
      await watcher.watch('c1', `t${i}`);
    }
    await expect(watcher.watch('c1', 'a')).rejects.toThrow('too many');
    await expect(watcher.watch('c1', 't0')).resolves.toBeDefined();
    await expect(watcher.watch('c2', 'not an id')).rejects.toThrow('thread_id');
    state.endpoint = null;
    reads.length = 0;
    await expect(watcher.watch('c2', 'a')).rejects.toThrow('no endpoint');
    await watcher.poll();
    expect(reads).toEqual([]);
  });

  it('finds the endpoint of this bridge or of a further one', () => {
    const manifest = (ids: string[]) => ({ endpoints: ids.map((id) => ({ id, protocol: 'http' as const })) }) as never;
    expect(t3Endpoint(manifest(['mac/t3', 't3']))).toBe('t3');
    expect(t3Endpoint(manifest(['mac/t3']))).toBe('mac/t3');
    expect(t3Endpoint(manifest(['at3', 'whisper']))).toBeNull();
    expect(t3Endpoint(null)).toBeNull();
  });
});
