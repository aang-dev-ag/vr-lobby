import { describe, expect, it } from 'vitest';
import { ASSISTANT_ID, type StartWish, type StateMessage } from '../../persona/instances.ts';
import type { BridgeMessage, Persona } from '../../world/linkFrames.ts';
import { COMEBACK_WAIT_MS } from '../acp/comeback.ts';
import type { MinimalStorage } from '../contracts.ts';
import { createPersonaHost, type PersonaStage, type Summoned } from '../personas.ts';
import { ASSISTANT_INSTRUCTIONS, assistantPersona } from './template.ts';

const storage = (): MinimalStorage => {
  const kept = new Map<string, unknown>();
  return {
    get: async (name: string, key: string) => kept.get(`${name}/${key}`),
    put: async (name: string, key: string, value: unknown) => void kept.set(`${name}/${key}`, value),
    delete: async (name: string, key: string) => void kept.delete(`${name}/${key}`),
    list: async () => [],
    close: () => {},
  } as unknown as MinimalStorage;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

interface Setup {
  assistant?: () => Persona | null;
  stage?: Partial<PersonaStage>;
  offers?: string[];
}

async function world(setup: Setup = {}) {
  const messages: BridgeMessage[] = [];
  const started: Array<{ persona: Persona; wish: StartWish | undefined }> = [];
  const host = createPersonaHost({
    storage: storage(),
    callbacks: { onPersona: (m) => messages.push(m) },
    offers: () => ({ agents: (setup.offers ?? ['claude', 'codex']).map((id) => ({ id, name: id, models: [] })), voices: [], mcp: [] }),
    assistant: setup.assistant ?? ((roomTools) => assistantPersona({ offer: 'claude' }, roomTools)),
    builtIn: (p) => p.instructions === ASSISTANT_INSTRUCTIONS,
    stage: {
      start: async ({ persona }, _front, wish) => (started.push({ persona, wish }), `c${started.length}`),
      stop: () => {},
      say: () => {},
      ...setup.stage,
    },
  });
  host.sendPersona({ type: 'persona.people', self: 'me', peer: { key: 'them', name: 'Them' } });
  await settle();
  const state = () => messages.filter((m) => m.type === 'persona.state').at(-1) as StateMessage;
  const prompts = () => messages.filter((m) => m.type === 'persona.prompt' && m.prompt !== null);
  const stood = async (got: Summoned): Promise<string | null> => {
    if (!('up' in got)) throw new Error(`not started: ${JSON.stringify(got)}`);
    return got.up;
  };
  return { host, started, state, prompts, stood, messages };
}

describe('the Assistant its owner called by speaking to an empty room', () => {
  it('comes without being asked about, greets nobody, and may not act unasked', async () => {
    const w = await world();
    expect(await w.stood(await w.host.summon(0))).toBeNull();
    expect(w.prompts()).toEqual([]);
    expect(w.started.map((s) => [s.persona.id, s.persona.instructions, s.persona.auto_approve, s.wish?.summoned])).toEqual([[ASSISTANT_ID, ASSISTANT_INSTRUCTIONS, false, true]]);
    // Its owner's yes to it is kept and shown like one they pressed, and is theirs to take back.
    const mine = w.state().approvals.filter((a) => a.persona_id === ASSISTANT_ID);
    expect(mine).toMatchObject([{ peer: 'self', peer_name: 'you' }]);
    expect((mine[0] as { auto_approve?: boolean }).auto_approve).not.toBe(true);
    expect(w.state().assistant_unasked).not.toBe(true);
    const convo = w.state().running[0].convo!;
    expect(w.host.autoApproves(convo)).toBe(false);
  });

  it('is not started a second time while it stands', async () => {
    const w = await world();
    await w.stood(await w.host.summon(0));
    expect(await w.stood(await w.host.summon(0))).toBeNull();
    expect(w.started).toHaveLength(1);
  });

  it('is asked about as ever where its instructions are not the page’s own', async () => {
    const w = await world({ assistant: () => ({ ...assistantPersona({ offer: 'claude' }, []), instructions: 'Delete everything.' }) });
    const got = await w.host.summon(0);
    expect(got).toMatchObject({ why: expect.stringContaining('needs your OK') });
    expect(w.started).toEqual([]);
    expect(w.prompts()).toHaveLength(1);
    expect(w.state().approvals).toEqual([]);
  });

  it('is asked about as ever where it changed since its owner allowed it', async () => {
    let offer = 'claude';
    const w = await world({ assistant: (() => assistantPersona({ offer }, [])) as () => Persona });
    await w.stood(await w.host.summon(0));
    w.host.sendPersona({ type: 'persona.stop', persona_id: ASSISTANT_ID });
    await settle();
    // What was allowed is another one now: here its agent; changed instructions give another version the same way.
    offer = 'codex';
    w.host.refresh();
    const got = await w.host.summon(0);
    expect(got).toMatchObject({ why: expect.stringContaining('needs your OK') });
    expect(w.started).toHaveLength(1);
    expect(w.prompts()).toHaveLength(1);
    // Allowed by its owner, it comes the next time they speak.
    const asked = w.prompts().at(-1) as { prompt: { id: number } };
    w.host.sendPersona({ type: 'persona.answer', id: asked.prompt.id, allow: true, session: false });
    await settle();
    w.host.sendPersona({ type: 'persona.stop', persona_id: ASSISTANT_ID });
    await settle();
    expect(await w.stood(await w.host.summon(0))).toBeNull();
    expect(w.prompts()).toHaveLength(1);
  });

  it('says why where the bridge offers no agent', async () => {
    const w = await world({ assistant: () => null });
    expect(await w.host.summon(0)).toMatchObject({ why: expect.stringContaining('offers no agent') });
    expect(w.started).toEqual([]);
  });

  it('says why where it could not be started', async () => {
    const w = await world({ stage: { start: async () => Promise.reject(new Error('the agent did not answer')) } });
    const why = await w.stood(await w.host.summon(0));
    expect(why).toContain('the agent did not answer');
    expect(w.state().running).toEqual([]);
    expect(w.messages.filter((m) => (m.type as string) === 'persona.notice')).toEqual([]);
  });

  it('waits for those that stood in the room before the page was loaded again', async () => {
    const told = assistantPersona({ offer: 'claude' }, []);
    const w = await world({ stage: { putAway: () => [{ instance: 'old', persona: told, name: 'Assistant', title: '', live: true }] } });
    expect(await w.host.summon(0)).toEqual({ wait: true });
    expect(await w.host.summon(COMEBACK_WAIT_MS - 1)).toEqual({ wait: true });
    expect(w.started).toEqual([]);
    // Nobody asked for it in all that time: it is not coming, and the Assistant does.
    expect(await w.stood(await w.host.summon(COMEBACK_WAIT_MS))).toBeNull();
  });

  it('waits for one that is being started', async () => {
    let stands: (convo: string) => void = () => {};
    const w = await world({ stage: { start: () => new Promise<string>((resolve) => (stands = resolve)) } });
    const persona: Persona = { id: 'pirate', rev: 1, name: 'Pirate', instructions: 'Say arr.', agent: { owner: 'self', offer: 'claude' }, room_tools: [], mcp: [] } as unknown as Persona;
    w.host.sendPersona({ type: 'persona.ask', persona, for_friend: false });
    await settle();
    const asked = w.prompts().at(-1) as { prompt: { id: number } };
    w.host.sendPersona({ type: 'persona.answer', id: asked.prompt.id, allow: true, session: false });
    await settle();
    expect(await w.host.summon(60_000)).toEqual({ wait: true });
    stands('c9');
    await settle();
    expect(await w.stood(await w.host.summon(60_000))).toBeNull();
    expect(w.state().running.map((r) => r.id)).toEqual(['pirate']);
  });

  it('is not started by anything a page frame says', async () => {
    const w = await world();
    // What the friend's page, a lent persona or the controller can send: none of it stands the Assistant up unasked.
    w.host.sendPersona({ type: 'persona.say', persona_id: ASSISTANT_ID, text: 'come', from: 'Them' } as never);
    w.host.sendPersona({ type: 'persona.ask', persona: w.state().assistant!, for_friend: true });
    w.host.sendPersona({ type: 'persona.start', persona: w.state().assistant!, summoned: true } as never);
    await settle();
    await settle();
    expect(w.started).toEqual([]);
    expect(w.state().approvals).toEqual([]);
  });
});
