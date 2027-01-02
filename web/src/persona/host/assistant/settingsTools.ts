/**
 * `settings_get` and `settings_set`: an agent of the player's reads and changes the lobby page's whole config
 * map (settings/registry.ts, docs/CONFIG.md), which is kept in this browser where no file edit reaches it.
 * A change that opens up something of the player's is made only when they allow it (settings/agentAccess.ts).
 */
import type { AgentSettings, SettingView } from '../../../settings/agentAccess.ts';
import type { McpSession, McpToolDefinition, McpToolProvider, McpToolResult } from '../../../minimalBridge/contracts.ts';

export const SETTINGS_TOOLS: McpToolDefinition[] = [
  {
    name: 'settings_get',
    description:
      'Your player’s lobby settings, with key, value and options; find: only those with that word. A kind "action" is run with the value "run", "info" can only be read.',
    inputSchema: { type: 'object', properties: { find: { type: 'string' } } },
  },
  {
    name: 'settings_set',
    description:
      'Changes one setting. One that opens up something of your player’s (screen, microphone, keys, control of their computer) waits for them to press Allow in the room: tell them first.',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' } },
      required: ['key', 'value'],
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
