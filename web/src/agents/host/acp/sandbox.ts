/**
 * Default sandbox configuration sent to Claude Code over ACP (`_meta.claudeCode.options`).
 *
 * Keeps only workspace-confined file tools alongside the room MCP server and any MCP servers added
 * inside the isolated `CLAUDE_CONFIG_DIR`, while disabling shell, web, subagents, skills, hooks,
 * auto-memory, project/local settings, the bypass permission mode, and Chrome integration.
 *
 * Auto mode is left available (no `disableAutoMode`), because the adapter decides once, when the session
 * opens, which modes it offers (claude-agent-acp 0.120.1, v1/acp-agent.js `allowAuto`), and its owner
 * chooses among them while it runs. The session still starts in `default`, and session.ts keeps it in the
 * mode its owner chose. The bypass mode stays off, so the adapter does not offer it: that would take
 * both `allowDangerouslySkipPermissions` and `disableBypassPermissionsMode` away (`allowBypass` there).
 */
import type { Json } from '../../../shared/json.ts';
import { plain } from './modes.ts';

/** Built-in Claude Code tools whitelisted inside the sandbox. */
export const SANDBOX_CLAUDE_TOOLS: readonly string[] = ['Read', 'Write', 'Edit', 'Glob', 'Grep'];

/** Whether an ACP agent is Claude Code (`@agentclientprotocol/claude-agent-acp`). */
export function isClaudeAgent(agentName: string, agentTitle: string, providerId: string): boolean {
  if (plain(agentName).includes('claude') || plain(agentTitle).includes('claude')) return true;
  const base = plain(providerId.split('/').pop() ?? providerId);
  return base === 'claude' || base.startsWith('claude');
}

/**
 * `_meta` for `session/new` and `session/load` on Claude Code, or `undefined` for other agents.
 *
 * Does NOT pass `--safe-mode` (which drops dynamic `--mcp-config` / `vr-lobby`) and does NOT pass
 * `--restricted` or `strictMcpConfig: true` (which drop sandbox `$CLAUDE_CONFIG_DIR/.claude.json`
 * MCP servers such as `t3-code`).
 */
export function claudeSessionMeta(agentName: string, agentTitle: string, providerId: string): Json | undefined {
  if (!isClaudeAgent(agentName, agentTitle, providerId)) return undefined;
  return {
    claudeCode: {
      options: {
        tools: [...SANDBOX_CLAUDE_TOOLS],
        settingSources: ['user'],
        skills: [],
        allowDangerouslySkipPermissions: false,
        extraArgs: { 'disable-slash-commands': null, 'no-chrome': null },
        settings: {
          disableAllHooks: true,
          autoMemoryEnabled: false,
          enableAllProjectMcpServers: false,
          permissions: {
            defaultMode: 'default',
            disableBypassPermissionsMode: 'disable',
            blockReadsOutsideWorkingDirectories: true,
            blockWritesOutsideWorkingDirectories: true,
          },
        },
      },
    },
  };
}
