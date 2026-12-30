import { describe, expect, it } from 'vitest';
import { MAX_INSTRUCTIONS, MAX_NAME } from '../../persona/types.ts';
import type { BridgeSetting } from '../../world/bridgeV2.ts';
import type { McpSession, McpToolResult } from '../contracts.ts';
import { createSettingsTools, type SettingsAccess, type SpeechPrefs } from './settingsTools.ts';
import { ASSISTANT_INSTRUCTIONS, ASSISTANT_NAME, assistantPersona } from './template.ts';

const option = (value: string) => ({ value, name: value });
const setting = (key: string, value: string, ...options: string[]): BridgeSetting => ({ key, label: key, value, options: options.map(option) });

const assistant: McpSession = { id: 'a', bridge: '' };
const other: McpSession = { id: 'b', bridge: '' };

function world(speech: SpeechPrefs = { stt: { protocol: 'deepgram', source: 'ears' } }) {
  const chosen: string[] = [];
  let stored = speech;
  const access: SettingsAccess = {
    menu: () => [
      setting('agent', 'claude', 'claude', 'codex'),
      setting('stt', 'deepgram:ears', 'off', 'deepgram:ears'),
      setting('auto_approve', 'off', 'on', 'off'),
      setting('lend', 'off', 'on', 'off'),
      setting('remote.mac', 'off', 'on', 'off'),
    ],
    choose: (key, value) => {
      chosen.push(`${key}=${value}`);
      return true;
    },
    speech: () => stored,
    setSpeech: (change) => {
      stored = change(stored);
    },
  };
  const tools = createSettingsTools(access, (session) => session === assistant);
  const call = (name: string, args: Record<string, unknown> = {}, session = assistant): Promise<McpToolResult> =>
    tools.call(session, name, args, new AbortController().signal);
  return { tools, call, chosen, speech: () => stored };
}

const textOf = (result: McpToolResult): string => (result.content[0]?.type === 'text' ? result.content[0].text : '');

describe('the assistant’s settings tools', () => {
  it('are offered to nobody else', async () => {
    const { tools, call, chosen } = world();
    expect(tools.tools(assistant).map((t) => t.name)).toEqual(['settings_get', 'settings_set']);
    expect(tools.tools(other)).toEqual([]);
    expect((await call('settings_set', { key: 'stt', value: 'deepgram:ears' }, other)).isError).toBe(true);
    expect(chosen).toEqual([]);
  });

  it('leave out what would widen permissions, switch its own agent or end its hearing', async () => {
    const { call, chosen } = world();
    const listed = JSON.parse(textOf(await call('settings_get'))) as BridgeSetting[];
    expect(listed.map((s) => s.key)).toEqual(['stt', 'stt.language', 'stt.model']);
    for (const [key, value] of [['agent', 'codex'], ['auto_approve', 'on'], ['lend', 'on'], ['remote.mac', 'on'], ['stt', 'off']]) {
      expect((await call('settings_set', { key, value })).isError, key).toBe(true);
    }
    expect(chosen).toEqual([]);
  });

  it('choose an offered option and set the words the menu has no control for', async () => {
    const { call, chosen, speech } = world();
    await call('settings_set', { key: 'stt', value: 'deepgram:ears' });
    expect(chosen).toEqual(['stt=deepgram:ears']);
    await call('settings_set', { key: 'stt.language', value: 'cs' });
    expect(speech().stt?.language).toBe('cs');
    await call('settings_set', { key: 'stt.language', value: '' });
    expect(speech().stt).toEqual({ protocol: 'deepgram', source: 'ears' });
    expect((await call('settings_set', { key: 'stt.language', value: 'Czech please' })).isError).toBe(true);
    expect((await call('settings_set', { key: 'tts.voice', value: 'amy' })).isError).toBe(true);
  });
});

describe('the assistant template', () => {
  it('is a persona within the limits, which never approves for itself', () => {
    expect(ASSISTANT_NAME.length).toBeLessThanOrEqual(MAX_NAME);
    expect(ASSISTANT_INSTRUCTIONS.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS);
    const persona = assistantPersona({ offer: 'claude' }, []);
    expect(persona.auto_approve).toBe(false);
    expect(persona.voice).toBeUndefined();
  });
});
