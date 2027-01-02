import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Persona } from '../../../persona/messages.ts';
import { memoryBackend } from '../../../store/db.ts';
import { createStore } from '../../../store/store.ts';
import type { Manifest } from '../../../minimalBridge/wire.ts';
import { createAgentSetup } from './inspect.ts';
import { closeSetup, launchSetup, openSetup, record, wire } from './setup.ts';

const scout: Persona = { id: 'scout', rev: 2, name: 'Scout', instructions: 'Be curious.', agent: { owner: 'me', offer: 'claude' }, room_tools: ['world'], mcp: [] };
const setupOf = (pageEnv: boolean) =>
  createAgentSetup({
    manifest: () => ({ executables: [{ id: 'claude', kind: 'stdio-lines', ...(pageEnv ? { page_env: true } : {}) }], endpoints: [], video: [] }) as unknown as Manifest,
    sourceOf: (offer) => (offer === 'claude' ? 'claude' : null),
    about: (convo) => `notes of ${convo}`,
  });
const told = (setup: ReturnType<typeof setupOf>, from: string, convo?: string) => setup.inspect(scout, convo).told.find((p) => p.from.includes(from))?.text;

describe('what a persona is given', () => {
  beforeEach(() => openSetup(createStore(memoryBackend())));
  afterEach(() => closeSetup());

  it('is told in parts, with what the player wrote and what the instance has', () => {
    const setup = setupOf(true);
    setup.setInstruction('all', 'claude', 'Prefer warm light.');
    setup.setInstruction('program', 'claude', 'Short answers.');
    expect(told(setup, 'all your agents')).toBe('Prefer warm light.');
    expect(told(setup, 'agents on claude')).toBe('Short answers.');
    expect(told(setup, 'character')).toBe('Be curious.');
    expect(told(setup, 'each instance', 'c3')).toBe('notes of c3');
    expect(told(setup, 'Files')).toMatch(/^None/);
    expect(told(setupOf(false), 'Files')).toMatch(/cannot keep/);
  });

  it('has the tools of its groups, those that run unasked apart from those that ask', () => {
    const tools = setupOf(true).inspect(scout).tools;
    const world = tools.find((s) => s.group === 'Change the room')!;
    expect(world.free).toContain('world_spawn');
    expect(world.asked).toContain('asset_upload');
    expect(tools.find((s) => s.group === 'Puppets')).toMatchObject({ on: false, free: [] });
  });

  it('never gives out the value of a variable that authenticates', () => {
    const setup = setupOf(true);
    setup.setVariable('claude', 'ANTHROPIC_API_KEY', 'sk-very-secret');
    setup.setVariable('claude', 'PLAIN', 'yes');
    const of = setup.inspect(scout);
    expect(of.variables).toContainEqual({ name: 'ANTHROPIC_API_KEY', value: '', by: 'secret' });
    expect(of.variables).toContainEqual({ name: 'PLAIN', value: 'yes', by: 'yours' });
    expect(JSON.stringify(of)).not.toContain('sk-very-secret');
    expect(launchSetup('claude')).toEqual({ ANTHROPIC_API_KEY: 'sk-very-secret', PLAIN: 'yes' });
    setup.removeVariable('claude', 'ANTHROPIC_API_KEY');
    expect(launchSetup('claude')).toEqual({ PLAIN: 'yes' });
  });

  it('keeps the log and the wire, and says when something was done', async () => {
    const setup = setupOf(true);
    let heard = 0;
    setup.onActivity(() => heard++);
    record({ who: 'Scout', program: 'claude', convo: 'c1', what: 'asked', text: 'Warmer.' });
    wire('Scout', true, 'x'.repeat(5000));
    await expect.poll(() => heard).toBe(1);
    expect(await setup.activity(10)).toMatchObject([{ who: 'Scout', what: 'asked', text: 'Warmer.' }]);
    expect(setup.wire()[0]!.text.length).toBeLessThan(1600);
  });
});
