/** After the page was loaded again there is one Assistant, the one that stood there: never a second, numbered one. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstanceState, StateMessage } from '../../instances.ts';
import type { BridgeMessage, PageMessage } from '../../../agents/linkFrames.ts';
import { FakeBridge, memoryStorage } from '../../../agents/host/acp/fake.testhelper.ts';
import type { AcpRecord } from '../../../agents/host/acp/records.ts';
import type { MinimalAcpHost } from '../../../agents/host/acp/hostContract.ts';
import { PREFS_KEY, createAcpHost } from '../../../agents/host/acp/slots.ts';
import { createPersonaHost } from '../personas.ts';
import { createPersonaStage } from '../personaStage.ts';
import { assistantPersona } from './template.ts';

const hosts: MinimalAcpHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});

const made = (instance: string): number => Number(instance.replace(/\D/g, '')) || 0;

/** A browser with a bridge, and the pages that are loaded in it one after the other. */
function browser() {
  const storage = memoryStorage();
  const bridge = new FakeBridge();
  /** What an update of the page changes of the Assistant. */
  const words = { more: '' };

  /** A page: the persona host on the real stage and agent host. */
  const load = async () => {
    const messages: BridgeMessage[] = [];
    const acp = createAcpHost({ transport: bridge, storage, callbacks: { onSay: () => {} }, personasOnly: true });
    hosts.push(acp);
    await acp.attach();
    const host = createPersonaHost({
      storage,
      callbacks: { onPersona: (m) => messages.push(m) },
      offers: () => ({ agents: [{ id: 'claude', name: 'claude', models: [] }], voices: [], mcp: [] }),
      assistant: (roomTools) => {
        const own = assistantPersona({ offer: 'claude' }, roomTools);
        return { ...own, instructions: own.instructions + words.more };
      },
      builtIn: () => true,
      stage: createPersonaStage({ acp, heard: () => 0, lost: () => {} }),
    });
    const state = () => messages.filter((m) => m.type === 'persona.state').at(-1) as StateMessage & InstanceState;
    const send = (frame: unknown): void => void host.sendPersona(frame as PageMessage);
    /** Says yes where the owner is asked. */
    const allow = (): void => {
      const last = messages.filter((m) => m.type === 'persona.prompt').at(-1);
      if (last?.type === 'persona.prompt' && last.prompt) send({ type: 'persona.answer', id: last.prompt.id, allow: true, session: false });
    };
    send({ type: 'persona.people', self: 'me' });
    await vi.waitFor(() => expect(state()?.assistant).toBeDefined());
    /** As the page's panel does when it is told what stood there (persona/controller.ts `takeUp`). */
    const comeBack = (): void => {
      for (const x of [...(state().put_away ?? [])].sort((a, b) => made(a.instance) - made(b.instance))) {
        if (x.live) send({ type: 'persona.start', persona: x.persona, instance: x.instance, quiet: true });
      }
    };
    /** The owner's own words to an empty room. */
    const speak = async (): Promise<string | null> => {
      for (let waited = 0; ; waited += 5000) {
        const got = await host.summon(waited);
        if ('why' in got) return got.why;
        if ('up' in got) return got.up;
        if (waited > 20_000) return 'still waiting';
      }
    };
    const names = (): string[] => (acp.sessions?.open ?? []).map((o) => o.name ?? '');
    const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
    return { acp, host, state, send, allow, comeBack, speak, names, settle, leave: () => (acp.dispose(), host.dispose?.()) };
  };
  return { bridge, storage, words, load };
}

/** The Assistant was called by its owner's words and stands in the room of a first page, which is then left. */
async function stoodOnce() {
  const b = browser();
  const first = await b.load();
  expect(await first.speak()).toBeNull();
  await vi.waitFor(() => expect(first.names()).toEqual(['Assistant']));
  const convo = first.state().running[0]!.convo!;
  await vi.waitFor(() => expect(b.bridge.agent.sessionId).not.toBe(''));
  // What its owner said is its first request: from then on there is a conversation to go on with.
  first.acp.prompt('hello', { convo });
  await vi.waitFor(() => expect(b.bridge.agent.prompt).not.toBeNull());
  b.bridge.agent.finish();
  await vi.waitFor(() => expect(first.acp.hostedAgent?.status).toBe('idle'));
  first.leave();
  return { b, convo };
}

const standing = async (storage: ReturnType<typeof memoryStorage>): Promise<string[]> =>
  ((await storage.list('sessions')) as AcpRecord[]).filter((r) => r.standing === true || r.live !== undefined).map((r) => r.key ?? '');

describe('the Assistant, after the page was loaded again', () => {
  it('is the one that stood there, and its owner speaking calls no second one', async () => {
    const { b, convo } = await stoodOnce();
    const next = await b.load();
    next.comeBack();
    await next.settle();
    expect(next.names()).toEqual(['Assistant']);
    expect(next.state().running.map((r) => r.convo)).toEqual([convo]);
    expect(await next.speak()).toBeNull();
    await next.settle();
    expect(next.names()).toEqual(['Assistant']);
    expect(b.bridge.agents).toHaveLength(1);
  });

  it('is the one that stood there when its owner speaks before it was asked back', async () => {
    const { b, convo } = await stoodOnce();
    const next = await b.load();
    expect(await next.speak()).toBeNull();
    next.comeBack();
    await next.settle();
    expect(next.names()).toEqual(['Assistant']);
    expect(next.state().running.map((r) => r.convo)).toEqual([convo]);
    expect(b.bridge.agents).toHaveLength(1);
  });

  it('is one, in its conversation, after the bridge was started again and lost its process', async () => {
    const { b, convo } = await stoodOnce();
    const session = b.bridge.agent.sessionId;
    b.bridge.exit('h1');
    const next = await b.load();
    next.comeBack();
    await vi.waitFor(() => expect(next.acp.hostedAgent?.status).toBe('idle'));
    expect(next.names()).toEqual(['Assistant']);
    expect(next.state().running.map((r) => r.convo)).toEqual([convo]);
    // The new process opened the session of before.
    expect(b.bridge.agents).toHaveLength(1);
    expect(b.bridge.agent.sessionId).toBe(session);
  });

  // What failed: an update of the page changes what the Assistant is told, so it needs its owner's yes and does
  // not come back by itself. Called again, it used to be a second one, and both came back from then on.
  it('is the same one after an update changed its words, and one again after the next reload', async () => {
    const { b, convo } = await stoodOnce();
    b.words.more = ' And one thing more.';
    const second = await b.load();
    second.comeBack();
    await second.settle();
    expect(second.names()).toEqual([]);
    expect(second.state().put_away).toMatchObject([{ instance: convo, live: true, why: 'Needs your OK' }]);
    // Its owner speaks, is asked, says yes.
    expect(await second.speak()).toMatch(/needs your OK/);
    second.allow();
    await vi.waitFor(() => expect(second.names()).toEqual(['Assistant']));
    await second.settle();
    expect(second.state().running.map((r) => r.convo)).toEqual([convo]);
    expect(second.state().put_away).toEqual([]);
    second.leave();
    expect(await standing(b.storage)).toEqual([convo]);

    const third = await b.load();
    third.comeBack();
    await third.settle();
    expect(third.names()).toEqual(['Assistant']);
    expect(third.state().running.map((r) => r.convo)).toEqual([convo]);
    expect(b.bridge.agents).toHaveLength(1);
  });

  it('puts away what a page from before left standing beside it, and deletes nothing', async () => {
    const { b, convo } = await stoodOnce();
    // As that page left it: a second one, started while the first could not come back, with the same number.
    const [first] = (await b.storage.list('sessions')) as AcpRecord[];
    const { live: _live, ...rest } = first!;
    await b.storage.put('sessions', 'later', { ...rest, id: 'later', key: 'c2', updated_ms: first!.updated_ms + 1 } as AcpRecord);
    await b.storage.put('prefs', PREFS_KEY, { ...(await b.storage.get('prefs', PREFS_KEY))!, conversations: 2 });

    const next = await b.load();
    expect(next.state().put_away?.map((p) => [p.instance, p.live === true])).toEqual([
      ['c2', true],
      [convo, false],
    ]);
    next.comeBack();
    await vi.waitFor(() => expect(next.names()).toEqual(['Assistant']));
    await next.settle();
    expect(next.state().running.map((r) => r.convo)).toEqual(['c2']);
    expect(await standing(b.storage)).toEqual(['c2']);
  });

  it('keeps a second one its owner added, with its number', async () => {
    const { b, convo } = await stoodOnce();
    const second = await b.load();
    second.comeBack();
    await vi.waitFor(() => expect(second.names()).toEqual(['Assistant']));
    second.send({ type: 'persona.start', persona: second.state().assistant, fresh: true });
    await vi.waitFor(() => expect(second.names()).toEqual(['Assistant', 'Assistant 2']));
    await vi.waitFor(() => expect(b.bridge.agent.sessionId).not.toBe(''));
    await second.settle();
    second.leave();

    const third = await b.load();
    third.comeBack();
    await vi.waitFor(() => expect(third.names()).toEqual(['Assistant', 'Assistant 2']));
    expect(third.state().running.map((r) => r.convo)).toContain(convo);
  });
});
