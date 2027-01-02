import { describe, expect, it } from 'vitest';
import { MAX_INSTRUCTIONS, MAX_NAME } from '../../messages.ts';
import type { AgentSettings, SettingView } from '../../../settings/agentAccess.ts';
import type { McpSession, McpToolResult } from '../../../minimalBridge/contracts.ts';
import { createSettingsTools } from './settingsTools.ts';
import { ASSISTANT_INSTRUCTIONS, ASSISTANT_NAME, assistantPersona } from './template.ts';

const session: McpSession = { id: 'a', bridge: '' };

function world() {
  const changes: string[] = [];
  const view = (key: string, label: string): SettingView => ({ key, section: 'Sound & voice', group: 'Voice', label, kind: 'toggle', value: 'off' });
  const access: AgentSettings = {
    list: () => [view('sound.microphone', 'Your microphone'), view('agents.lend', 'Lend to your friend')],
    change: (key, value, who) => {
      changes.push(`${who}: ${key}=${value}`);
      return Promise.resolve(key === 'sound.microphone' ? { ok: true, text: 'done' } : { ok: false, text: 'not allowed' });
    },
  };
  const tools = createSettingsTools(access, () => 'Scout');
  const call = (name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> => tools.call(session, name, args, new AbortController().signal);
  return { tools, call, changes };
}

const textOf = (result: McpToolResult): string => (result.content[0]?.type === 'text' ? result.content[0].text : '');

describe('the settings tools', () => {
  it('are offered to every agent, and find settings by a word', async () => {
    const { tools, call } = world();
    expect(tools.tools(session).map((t) => t.name)).toEqual(['settings_get', 'settings_set']);
    expect(JSON.parse(textOf(await call('settings_get')))).toHaveLength(2);
    expect((JSON.parse(textOf(await call('settings_get', { find: 'Microphone' }))) as SettingView[]).map((s) => s.key)).toEqual(['sound.microphone']);
  });

  it('pass a change on with who asks, and say when it was not made', async () => {
    const { call, changes } = world();
    expect((await call('settings_set', { key: 'sound.microphone', value: 'on' })).isError).toBeUndefined();
    expect((await call('settings_set', { key: 'agents.lend', value: 'on' })).isError).toBe(true);
    expect((await call('settings_set', { key: 'x', value: 1 })).isError).toBe(true);
    expect(changes).toEqual(['Scout: sound.microphone=on', 'Scout: agents.lend=on']);
  });
});

describe('the assistant template', () => {
  it('is a persona within the limits, which says nothing about permissions', () => {
    expect(ASSISTANT_NAME.length).toBeLessThanOrEqual(MAX_NAME);
    expect(ASSISTANT_INSTRUCTIONS.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS);
    const persona = assistantPersona({ offer: 'claude' }, []);
    expect(persona).not.toHaveProperty('auto_approve');
    expect(persona.voice).toBeUndefined();
  });
});
