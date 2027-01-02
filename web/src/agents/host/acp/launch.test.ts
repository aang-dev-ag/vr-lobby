import { describe, expect, it } from 'vitest';
import type { Manifest } from '../../../minimalBridge/wire.ts';
import { launchOf } from './launch.ts';

const manifest = (id: string, page_env: boolean): Manifest => ({
  executables: [{ id, kind: 'stdio-lines', ...(page_env ? { page_env } : {}) }],
  endpoints: [],
  video: [],
  features: { web_fetch: false, open_url: false, file_read: false },
});

describe('launchOf', () => {
  it('sends nothing to a bridge that does not take it', () => {
    expect(launchOf('opencode', manifest('opencode', false))).toEqual({});
    expect(launchOf('opencode', null)).toEqual({});
  });

  it('isolates OpenCode and Claude Code, also on another bridge', () => {
    const open = launchOf('mac/opencode', manifest('mac/opencode', true));
    expect(open.env_dirs?.HOME).toBe('opencode-isolated/home');
    const permission = (JSON.parse(open.env!.OPENCODE_CONFIG_CONTENT!) as { permission: Record<string, string> }).permission;
    // Wildcards first: OpenCode goes by the last rule that matches.
    expect(Object.keys(permission)[0]).toBe('*');
    expect(permission['vr-lobby_*']).toBe('ask');
    expect(permission['vr-lobby_world_spawn']).toBe('allow');
    expect(permission['vr-lobby_asset_upload']).toBeUndefined();
    expect(launchOf('claude', manifest('claude', true)).env_dirs?.CLAUDE_CONFIG_DIR).toBe('claude-isolated/config');
  });

  it('leaves other programs as they are', () => {
    expect(launchOf('pi', manifest('pi', true))).toEqual({});
  });
});
