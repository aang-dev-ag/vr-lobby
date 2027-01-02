import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_ID, type InstanceState, type StateMessage } from '../../instances.ts';
import type { BridgeMessage, PageMessage } from '../../../agents/linkFrames.ts';
import type { Persona } from '../../messages.ts';
import { FakeBridge, memoryStorage } from '../../../agents/host/acp/fake.testhelper.ts';
import type { MinimalAcpHost } from '../../../agents/host/acp/hostContract.ts';
import { createAcpHost } from '../../../agents/host/acp/slots.ts';
import { createPersonaHost } from '../personas.ts';
import { createPersonaStage } from '../personaStage.ts';
import { assistantPersona } from './template.ts';

const hosts: MinimalAcpHost[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.dispose();
});

/** The persona host on the real stage and agent host, with a page whose Assistant may change. */
async function world() {
  const messages: BridgeMessage[] = [];
  const storage = memoryStorage();
  const acp = createAcpHost({ transport: new FakeBridge(), storage, callbacks: { onSay: () => {} }, personasOnly: true });
  hosts.push(acp);
  await acp.attach();
  /** What an update of the page, or the owner's choice of agent, changes. */
  const page = { offer: 'claude', more: '' };
  const host = createPersonaHost({
    storage,
    callbacks: { onPersona: (m) => messages.push(m) },
    offers: () => ({ agents: [{ id: 'claude', name: 'claude', models: [] }, { id: 'codex', name: 'codex', models: [] }], voices: [], mcp: [] }),
    assistant: (roomTools) => {
      const own = assistantPersona({ offer: page.offer }, roomTools);
      return { ...own, instructions: own.instructions + page.more };
    },
    stage: createPersonaStage({ acp, heard: () => 0, lost: () => {} }),
  });
  const state = () => messages.filter((m) => m.type === 'persona.state').at(-1) as StateMessage & InstanceState;
  const send = (frame: unknown): void => void host.sendPersona(frame as PageMessage);
  /** Says yes where the owner is asked. */
  const allow = (): void => {
    const last = messages.filter((m) => m.type === 'persona.prompt').at(-1);
    if (last?.type === 'persona.prompt' && last.prompt) send({ type: 'persona.answer', id: last.prompt.id, allow: true, session: false });
  };
  const until = (check: () => void) =>
    vi.waitFor(
      () => {
        allow();
        check();
      },
      { interval: 5, timeout: 2000 },
    );
  send({ type: 'persona.people', self: 'me' });
  await until(() => expect(state()?.assistant).toBeDefined());

  /** Stands the Assistant up and puts it away again: what the page lists to be brought back. */
  const putAway = async (): Promise<{ instance: string; persona: Persona }> => {
    send({ type: 'persona.start', persona: state().assistant });
    await until(() => expect(state().running[0]).toMatchObject({ id: ASSISTANT_ID, convo: expect.any(String) }));
    const convo = state().running[0]!.convo!;
    await vi.waitFor(() => expect(acp.hostedAgent?.status).not.toBe('starting'));
    send({ type: 'persona.stop', persona_id: ASSISTANT_ID, instance: convo });
    await until(() => expect(state().put_away?.map((p) => p.instance)).toEqual([convo]));
    return state().put_away![0]!;
  };
  const notices = () => messages.flatMap((m) => ((m.type as string) === 'persona.notice' ? [(m as unknown as { text: string }).text] : []));
  const bringBack = async (away: { instance: string; persona: Persona }): Promise<void> => {
    send({ type: 'persona.start', persona: away.persona, instance: away.instance });
    await until(() => expect(notices().length > 0 || acp.agentOf(away.instance) !== null).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { acp, page, state, putAway, bringBack, notices };
}

describe('a put-away Assistant', () => {
  it('comes back after an update of the page changed what it is told', async () => {
    const w = await world();
    const away = await w.putAway();
    w.page.more = ' And one thing more.';
    await w.bringBack(away);
    expect(w.notices()).toEqual([]);
    expect(w.state().running).toMatchObject([{ id: ASSISTANT_ID, convo: away.instance }]);
  });

  it('comes back on the agent it was on, after the owner chose another for the Assistant', async () => {
    const w = await world();
    const away = await w.putAway();
    w.page.offer = 'codex';
    await w.bringBack(away);
    expect(w.notices()).toEqual([]);
    expect(w.state().running).toMatchObject([{ id: ASSISTANT_ID, convo: away.instance }]);
    await vi.waitFor(() => expect(w.acp.hostedAgent).toMatchObject({ provider_id: 'claude', status: 'idle' }));
  });
});
