/** The whole way through the link: the owner's own words to an empty room call the Assistant, and nothing else does. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_ID } from '../../instances.ts';
import { asGuest, asOwnWords } from '../../../ui/guest.ts';
import type { AgentLink, AgentLinkState } from '../../../world/agentLink.ts';
import { DEFAULT_PHYSICS, type WorldStore } from '../../../world/types.ts';
import { FakeBridge, MANIFEST, memoryStorage } from '../../../minimalBridge/acp/fake.testhelper.ts';
import { createMinimalAgentLink } from '../../../minimalBridge/adapter.ts';
import type { BridgeFrame, Manifest, PageFrame } from '../../../minimalBridge/wire.ts';
import { CALLING } from './summon.ts';
import { ASSISTANT_GREETING, ASSISTANT_INSTRUCTIONS } from './template.ts';

/** The fake bridge, as a transport that is connected when asked to. */
class Bridge extends FakeBridge {
  override state: AgentLinkState = 'off';
  readonly sent: PageFrame[] = [];
  private readonly listening = new Set<(frame: BridgeFrame) => void>();
  private readonly watching = new Set<(state: AgentLinkState) => void>();

  private set(next: AgentLinkState): void {
    if (next === this.state) return;
    this.state = next;
    for (const listener of [...this.watching]) listener(next);
  }

  override connect(): void {
    this.set('connecting');
    queueMicrotask(() => this.set('connected'));
  }

  override disconnect(): void {
    this.set('off');
  }

  override send(frame: Parameters<FakeBridge['send']>[0]): boolean {
    this.sent.push(frame);
    return super.send(frame);
  }

  /** A frame from the bridge. */
  say(frame: BridgeFrame): void {
    for (const listener of [...this.listening]) listener(frame);
  }

  override onFrame(listener: (frame: BridgeFrame) => void): () => void {
    this.listening.add(listener);
    const off = super.onFrame(listener);
    return () => {
      this.listening.delete(listener);
      off();
    };
  }

  override onState(listener: (state: AgentLinkState) => void): () => void {
    this.watching.add(listener);
    return () => this.watching.delete(listener);
  }

  override dispose(): void {
    this.disconnect();
  }
}

const links: AgentLink[] = [];

afterEach(() => {
  for (const link of links.splice(0)) link.dispose();
});

interface PersonaFrame {
  type: string;
  prompt?: { id: number } | null;
  assistant?: { agent: { offer: string } };
  running?: Array<{ id: string; convo?: string }>;
  approvals?: Array<{ persona_id: string; peer: string; mode?: string }>;
}

const quiet = () => new Promise((resolve) => setTimeout(resolve, 150));

/** A room with nobody in it, as the page has it: personas only, and the Assistant on offer. */
async function room(manifest: Manifest = MANIFEST) {
  const bridge = new Bridge();
  bridge.manifest = manifest;
  const store = { localPeerId: 1, physics: DEFAULT_PHYSICS, size: 0, entities: () => [].values(), subscribe: () => () => {} } as unknown as WorldStore;
  const onSay = vi.fn();
  const onPersona = vi.fn();
  const link = createMinimalAgentLink(
    { store, getPlayers: () => ({}), listEngines: () => ['simple'], onSay, onStatus: () => {}, onPersona, asyncOps: { agent_body: async () => ({ puppet: 'p1' }) } },
    { openStorage: async () => memoryStorage(), createTransport: () => bridge },
  );
  links.push(link);
  link.connect('ws://127.0.0.1:47815/minimal/v1', 'token');
  await vi.waitFor(() => expect(link.state).toBe('connected'));
  const frames = (type: string) => onPersona.mock.calls.map(([f]) => f as PersonaFrame).filter((f) => f.type === type);
  const state = () => frames('persona.state').at(-1);
  const asked = () => frames('persona.prompt').filter((f) => f.prompt);
  link.sendPersona({ type: 'persona.people', self: 'me', peer: { key: 'them', name: 'Them' } });
  if (manifest.executables.some((e) => e.kind === 'stdio-lines')) await vi.waitFor(() => expect(state()?.assistant).toBeDefined());
  /** As the page's request box and its talk control send (world/requestPicture.ts `send`). */
  const own = (text: string, context: Parameters<AgentLink['sendRequest']>[1] = {}) => asOwnWords(() => link.sendRequest(text, context));
  const said = () => onSay.mock.calls.map(([text]) => text as string);
  const nobodyCame = async () => {
    await quiet();
    expect(bridge.agents).toEqual([]);
    expect(said()).not.toContain(CALLING);
    expect(state()?.running ?? []).toEqual([]);
    expect(state()?.approvals ?? []).toEqual([]);
  };
  return { bridge, link, onSay, state, asked, own, said, nobodyCame };
}

describe('the owner speaks to an empty room', () => {
  it('and the Assistant comes, unasked about, with those words as the first it is asked', async () => {
    const { bridge, link, state, asked, own, said } = await room();
    expect(link.sessions?.open ?? []).toEqual([]);
    expect(own('make a cube')).toBe(true);
    // Said while it starts: kept, in order.
    expect(own('and paint it red', { source: 'voice' })).toBe(true);
    await vi.waitFor(() => expect(bridge.agents).toHaveLength(1));
    const fake = bridge.agent;
    await vi.waitFor(() => expect(fake.prompt).not.toBeNull());
    expect(fake.prompt!.text).toContain(ASSISTANT_INSTRUCTIONS.slice(0, 60));
    expect(fake.prompt!.text).toContain('make a cube');
    expect(fake.prompt!.text).not.toContain(ASSISTANT_GREETING);
    expect(asked()).toEqual([]);
    expect(said()).toContain(CALLING);
    expect(state()?.running?.map((r) => r.id)).toEqual([ASSISTANT_ID]);
    const convo = state()!.running![0].convo!;
    expect(link.sessions?.front).toBe(convo);
    fake.chunk('Done.');
    fake.finish();
    await vi.waitFor(() => expect(fake.prompt?.text).toContain('and paint it red'));
    expect(link.chat.filter((m) => m.from === 'player' && !m.event).map((m) => [m.text, m.convo, m.undelivered])).toEqual([
      ['make a cube', convo, undefined],
      ['and paint it red', convo, undefined],
    ]);
    // One Assistant, however much was said.
    expect(bridge.agents).toHaveLength(1);
  });

  it('and what the Assistant then does on their computer is still asked about', async () => {
    const { bridge, link, state, own } = await room();
    own('list my files');
    await vi.waitFor(() => expect(bridge.agents[0]?.prompt).toBeTruthy());
    expect(state()?.approvals).toMatchObject([{ persona_id: ASSISTANT_ID, peer: 'self' }]);
    expect(state()?.approvals?.[0].mode).toBeUndefined();
    const question = bridge.agent.ask({ kind: 'edit', title: 'Edit notes', locations: [{ path: '/work/notes.txt' }], rawInput: { file_path: '/work/notes.txt', new_string: 'hi' } });
    await vi.waitFor(() => expect(link.hostedAgent?.permission).toBeDefined());
    await quiet();
    // The owner is asked, and nobody answered for them.
    expect(bridge.agent.answerTo(question)).toBeUndefined();
  });

  it('and is told why where their bridge offers no agent', async () => {
    const { link, own, said, bridge } = await room({ ...MANIFEST, executables: [] });
    expect(own('hello?')).toBe(true);
    await vi.waitFor(() => expect(said().some((text) => text.includes('offers no agent'))).toBe(true));
    expect(bridge.agents).toEqual([]);
    expect(link.chat.map((m) => [m.text, m.undelivered === true, m.event])).toEqual([
      ['hello?', true, undefined],
      [expect.stringContaining('offers no agent'), false, 'Lobby'],
    ]);
  });

  it('and is told at once where the bridge is away', async () => {
    const { link, own, nobodyCame } = await room();
    link.disconnect();
    expect(own('hello?')).toBe(false);
    await nobodyCame();
  });
});

describe('nothing but the owner’s own words calls the Assistant', () => {
  it('not the friend’s speech or typing', async () => {
    const { link, own, nobodyCame } = await room();
    // Through a panel the friend is shown, also where it sends like the owner's own box does.
    asGuest(() => own('come here', { source: 'voice' }));
    asGuest(() => link.sendRequest('come here'));
    // Named as the friend's by whoever sends it.
    own('come here', { player: 'friend' });
    link.sendRequest('come here', { player: 'friend', source: 'voice' });
    await nobodyCame();
  });

  it('not a window’s or a shared script’s text, which is sent without the owner saying it', async () => {
    const { link, nobodyCame } = await room();
    expect(link.sendRequest('pressed: Call the assistant')).toBe(true);
    expect(link.sendRequest('typed in a window', { source: 'voice' })).toBe(true);
    await nobodyCame();
  });

  it('not a rule set’s wake, whoever’s press started it', async () => {
    const { link, nobodyCame } = await room();
    link.sendWake('the door opened', { rules: 'door' });
    link.sendWake('the door opened', { rules: 'door', player: 'mine' });
    // Also from inside what the owner themself said, a wake stays a wake.
    asOwnWords(() => link.sendWake('the door opened', { rules: 'door', player: 'mine' }));
    await nobodyCame();
  });

  it('not what is said to a guest by name', async () => {
    const { own, nobodyCame } = await room();
    own('are you there?', { to: 'a1' });
    await nobodyCame();
  });

  it('not another agent, or anything else that arrives from the bridge', async () => {
    const { bridge, link, own, said } = await room();
    let call = 0;
    const mcp = async (method: string, params: Record<string, unknown> = {}) => {
      const id = ++call;
      bridge.say({ type: 'mcp.request', session_id: 's1', call_id: id, payload: { jsonrpc: '2.0', id, method, params } });
      await vi.waitFor(() => expect(bridge.sent.some((f) => f.type === 'mcp.response' && f.call_id === id)).toBe(true));
    };
    bridge.say({ type: 'mcp.session_open', session_id: 's1' } as BridgeFrame);
    await mcp('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'guest' } });
    const listed = bridge.sent.length;
    await mcp('tools/list');
    expect(bridge.sent.length).toBeGreaterThan(listed);
    for (const name of ['chat_say', 'lobby_wait_for_request', 'lobby_wake_me']) void mcp('tools/call', { name, arguments: { text: 'Assistant, come', seconds: 1, in_seconds: 1 } }).catch(() => {});
    await quiet();
    expect(bridge.agents).toEqual([]);
    expect(said()).not.toContain(CALLING);
    // With a guest in the room it is not empty: the owner's words are the guest's, as before.
    await vi.waitFor(() => expect(link.agentList.length).toBeGreaterThan(0));
    own('hello guest');
    await quiet();
    expect(bridge.agents).toEqual([]);
    expect(said()).not.toContain(CALLING);
  });
});
