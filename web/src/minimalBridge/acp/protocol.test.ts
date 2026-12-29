import { describe, expect, it } from 'vitest';
import { AcpConnection, ExecChannel, ExecRouter, type Json } from './client.ts';
import { FakeBridge } from './fake.testhelper.ts';
import { askingMode, classifyMode, knownAskMode, SessionModes, wrongMode } from './modes.ts';
import { agentSources, SessionOptions } from './options.ts';
import { firstPrompt, lobbyContext, ownWords, personaPrompt, roomMcpServers, withContext } from './prompts.ts';
import { MANIFEST } from './fake.testhelper.ts';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('the connection', () => {
  const connection = () => {
    const got: string[] = [];
    let read: (line: string) => void = () => {};
    const wrote: Json[] = [];
    const c = new AcpConnection(
      {
        handleId: null,
        cwd: null,
        seq: -1,
        write: (line) => (wrote.push(JSON.parse(line) as Json), true),
        close: () => {},
        detach: () => {},
        listen: (to) => (read = (line) => to.line(line)),
      },
      {
        notification: (method) => got.push(method),
        request: (_id, method) => got.push(`?${method}`),
        stderr: () => {},
        closed: () => {},
      },
    );
    return { c, got, wrote, read: (line: string) => read(line) };
  };

  it('reads leniently', async () => {
    const { c, got, read } = connection();
    const asked = c.request('a', {});
    for (const line of ['npm warn something', '[1, null]', '{"id":99,"result":{}}', '{"method":"x/y"}', '{"id":"s","method":"z","params":3}']) read(line);
    read(`[{"id":${asked.id},"result":{"ok":1},"extra":true}]`);
    await expect(asked.result).resolves.toEqual({ ok: 1 });
    expect(got).toEqual(['x/y', '?z']);
  });

  it('tells an error of the agent', async () => {
    const { c, read } = connection();
    const asked = c.request('a', {});
    read(`{"id":${asked.id},"error":{"code":-32000,"message":"sign in"}}`);
    await expect(asked.result).rejects.toMatchObject({ kind: 'agent', code: -32000, message: 'sign in' });
  });

  it('drops replayed lines it has seen, by their number', async () => {
    const bridge = new FakeBridge();
    const router = new ExecRouter(bridge);
    const channel = await ExecChannel.spawn(router, 'claude');
    const lines: string[] = [];
    channel.listen({ line: (l) => lines.push(l), stderr: () => {}, exited: () => {} });
    bridge.agent.update({ n: 1 });
    bridge.agent.update({ n: 2 });
    await settle();
    await channel.attach();
    await settle();
    expect(lines).toHaveLength(2);
    expect(channel.seq).toBe(1);
    // A later page that saw the first line only is given the second.
    channel.detach();
    const later = ExecChannel.of(router, channel.handleId, 0);
    const again: string[] = [];
    later.listen({ line: (l) => again.push(l), stderr: () => {}, exited: () => {} });
    await later.attach();
    await settle();
    expect(again).toEqual([lines[1]]);
  });
});

describe('modes and options', () => {
  it('fails closed on modes it does not know', () => {
    const class_ = (id: string, name = '') => classifyMode({ id, name });
    expect(class_('default')).toBe('asking');
    expect(class_('read-only')).toBe('asking');
    expect(class_('build', 'Build')).toBe('unknown');
    expect(class_('plan')).toBe('unknown');
    expect(class_('acceptEdits')).toBe('auto');
    expect(class_('x', 'Full Access')).toBe('auto');
  });

  it('recognizes build as OpenCode asking mode without weakening auto or other agents', () => {
    expect(knownAskMode('OpenCode', 'mac-bridge/opencode')).toBe('build');
    expect(knownAskMode('Other', 'other')).toBeUndefined();
    expect(classifyMode({ id: 'build', name: 'Build' })).toBe('unknown');
    expect(classifyMode({ id: 'build', name: 'Build' }, 'build')).toBe('asking');
    expect(classifyMode({ id: 'auto', name: 'Auto' }, 'build')).toBe('auto');
    const modes = new SessionModes();
    modes.absorb({ modes: { currentModeId: 'build', availableModes: [{ id: 'build' }, { id: 'plan' }] } });
    expect(wrongMode(modes)).not.toBeNull();
    expect(wrongMode(modes, 'build')).toBeNull();
    modes.absorb({ modes: { currentModeId: 'plan', availableModes: [{ id: 'build' }, { id: 'plan' }] } });
    const selector = wrongMode(modes, 'build');
    expect(selector && askingMode(selector, 'build')?.id).toBe('build');
  });

  it('takes in both ways of saying a mode', () => {
    const modes = new SessionModes();
    modes.absorb({
      modes: { currentModeId: 'agent', availableModes: [{ id: 'agent' }, { id: 'read-only' }] },
      configOptions: [{ id: 'mode', category: 'mode', currentValue: 'agent', options: [{ options: [{ value: 'manual' }, { value: 'default' }] }] }],
    });
    expect(modes.selectors()).toHaveLength(2);
    const option = modes.selectors().find((s) => s.configId !== null);
    expect(option && askingMode(option)?.id).toBe('default');
    modes.awaiting(null);
    expect(modes.answered(null, 'read-only')).toBe(true);
    modes.awaiting('mode');
    expect(modes.answered('mode', 'default')).toBe(false);
  });

  it('does not take levels of thinking for permission modes', () => {
    const modes = new SessionModes();
    modes.absorb({ modes: { currentModeId: 'medium', availableModes: [{ id: 'low' }, { id: 'high' }] } });
    expect(wrongMode(modes)).toBeNull();
  });

  it('prefers config options over the older models', () => {
    const options = new SessionOptions();
    options.absorb({ models: { currentModelId: 'a', availableModels: [{ modelId: 'a', name: 'A' }, { modelId: 'b' }] } });
    options.setLegacyModel('b');
    expect(options.view('model')?.current).toBe('b');
    options.absorb({ configOptions: [{ id: 'thinking', currentValue: 'low', options: [{ value: 'low' }] }] });
    expect(options.view('effort')?.current).toBe('low');
    expect(options.selector('model')?.configId).toBeNull();
    options.absorb({ configOptions: [{ type: 'select', id: 'm', category: 'model', currentValue: 'x', options: [{ value: 'x' }] }] });
    expect(options.view('effort')).toBeNull();
    options.absorb({ configOptions: [] });
    expect(options.view('model')).toBeNull();
  });

  it('takes an endpoint for an agent only when it was chosen', () => {
    const manifest = { ...MANIFEST, endpoints: [{ id: 'remote', protocol: 'ws' as const }] };
    expect(agentSources(manifest).map((s) => s.id)).toEqual(['claude', 'codex']);
    expect(agentSources(manifest, 'remote').at(-1)).toEqual({ id: 'remote', kind: 'ws' });
  });
});

describe('prompts', () => {
  it('takes off what the lobby put around the words', () => {
    for (const first of [firstPrompt(), personaPrompt('Ada', "Be brief. The player's first request:")]) {
      const sent = `${first}\n\n${withContext('turn the lamp on', lobbyContext({ rules: 'chess' }))}`;
      expect(ownWords(sent)).toBe('turn the lamp on');
    }
    expect(ownWords('just (this)')).toBe('just (this)');
    expect(ownWords('a\n\n(From the lobby: x)\nand more')).toBe('a\n\n(From the lobby: x)\nand more');
  });

  it('tells the agent to build from the reusable components', () => {
    for (const part of ['docs/UI-COMPONENTS.md', 'web/src/ui/', 'web/src/world/prototypes/']) expect(firstPrompt()).toContain(part);
    expect(firstPrompt()).not.toMatch(/desktop/i);
  });

  it('gives the room server in the form the agent takes', () => {
    expect(roomMcpServers(MANIFEST.mcp_ingress, false, 't')).toEqual([
      { name: 'vr-lobby', command: '/bin/bridge', args: ['mcp-stdio', '--url', 'http://127.0.0.1:47815/mcp?tag=t'], env: [] },
    ]);
    expect(roomMcpServers(undefined, true, 't')).toEqual([]);
  });
});
