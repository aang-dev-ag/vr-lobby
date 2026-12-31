/**
 * `settings_get` and `settings_set`: an agent of the player's reads and changes the lobby page's whole config
 * map (settings/registry.ts, docs/CONFIG.md), which is kept in this browser where no file edit reaches it.
 * A change that opens up something of the player's is made only when they allow it (settings/agentAccess.ts).
 */
import type { AgentSettings, SettingView } from '../../settings/agentAccess.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult } from '../contracts.ts';

export const SETTINGS_TOOLS: McpToolDefinition[] = [
  {
    name: 'settings_get',
    description:
      'Your player’s lobby settings, all of them: each with its key, section, value and, where only some values are possible, the options. "on"/"off" are switches; kind "action" is run with the value "run"; kind "info" can only be read. With `find`, only those whose key, section, group or label has that word.',
    inputSchema: { type: 'object', properties: { find: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'settings_set',
    description:
      'Changes one setting from settings_get. A change that opens up something of your player’s (their screen, microphone, keys, control of their computer, what runs unasked) waits for them to press Allow in the room: say so to them first. An empty value clears a text setting.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' } },
      required: ['key', 'value'],
      additionalProperties: false,
    },
  },
];

const answer = (text: string): McpToolResult => ({ content: [{ type: 'text', text }] });
const refuse = (text: string): McpToolResult => ({ ...answer(text), isError: true });

const has = (s: SettingView, word: string): boolean => [s.key, s.section, s.group, s.label].some((text) => text.toLowerCase().includes(word));

export const isSettingsTool = (name: string): boolean => SETTINGS_TOOLS.some((t) => t.name === name);

/** `who`: what the player is told is asking. */
export function createSettingsTools(access: AgentSettings, who: (session: McpSession) => string): McpToolProvider {
  return {
    tools: () => SETTINGS_TOOLS,
    async call(session, name, args): Promise<McpToolResult> {
      if (name === 'settings_get') {
        const word = typeof args.find === 'string' ? args.find.trim().toLowerCase() : '';
        const list = access.list();
        return answer(JSON.stringify(word ? list.filter((s) => has(s, word)) : list));
      }
      if (name !== 'settings_set') return refuse('there is no such tool');
      const { key, value } = args;
      if (typeof key !== 'string' || typeof value !== 'string') return refuse('key and value are both text');
      const done = await access.change(key, value, who(session));
      return done.ok ? answer(done.text) : refuse(done.text);
    },
  };
}
