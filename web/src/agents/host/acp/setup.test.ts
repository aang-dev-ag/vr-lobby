import { afterEach, describe, expect, it } from 'vitest';
import { memoryBackend } from '../../../store/db.ts';
import { createStore } from '../../../store/store.ts';
import type { Manifest } from '../../../minimalBridge/wire.ts';
import { launchOf } from './launch.ts';
import { activity, closeSetup, instructionKind, launchKind, launchSecretKind, openSetup, playerInstructions, record } from './setup.ts';

const manifest = { executables: [{ id: 'opencode', kind: 'stdio-lines', page_env: true }] } as unknown as Manifest;

afterEach(() => closeSetup());

describe('what the player sets for their agents', () => {
  it('says nothing until there is something', async () => {
    await openSetup(createStore(memoryBackend()));
    expect(playerInstructions('opencode')).toBe('');
  });

  it('tells all agents the one and a program its own', async () => {
    const store = createStore(memoryBackend());
    const c = await store.collection(instructionKind);
    c.put('all', { text: 'Be brief.' });
    c.put('program:opencode', { text: 'Never use the shell.' });
    await openSetup(store);
    expect(playerInstructions('desk/opencode')).toContain('Be brief.');
    expect(playerInstructions('desk/opencode')).toContain('Never use the shell.');
    expect(playerInstructions('claude')).not.toContain('Never use the shell.');
  });

  it('adds variables and OpenCode settings to the built-in ones, secrets too', async () => {
    const store = createStore(memoryBackend());
    (await store.collection(launchKind)).put('opencode', { env: { OPENCODE_CONFIG_CONTENT: '{"model":"a/b"}' } });
    (await store.collection(launchSecretKind)).put('opencode', { env: { API_KEY: 'k' } });
    await openSetup(store);
    const env = launchOf('opencode', manifest).env!;
    expect(env.API_KEY).toBe('k');
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as { model: string; permission: Record<string, string> };
    expect(config.model).toBe('a/b');
    expect(config.permission['*']).toBe('deny');
  });

  it('keeps a log, newest first', async () => {
    await openSetup(createStore(memoryBackend()));
    record({ who: 'Scout', program: 'opencode', convo: 'c1', what: 'asked', text: 'first' });
    record({ who: 'Scout', program: 'opencode', convo: 'c1', what: 'said', text: 'second' });
    record({ who: 'Scout', program: 'opencode', convo: 'c1', what: 'said', text: '  ' });
    expect((await activity()).map((e) => e.value.text)).toEqual(['second', 'first']);
  });
});
