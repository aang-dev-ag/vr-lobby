import { describe, expect, it } from 'vitest';
import type { AgentLink } from '../../world/agentLink.ts';
import { configContent, configKey, type ConfigActions, type ConfigModel } from '../configContent.ts';
import { setupSettings } from './setup.ts';

const page = (connected: boolean) => ({
  el: () => ({ value: '' }) as unknown as HTMLElement,
  paired: () => true,
  helper: { menuText: () => ({ helperLabel: 'Desktop helper', helperStatus: '' }), update: async () => {} },
  link: () => ({ state: connected ? 'connected' : 'off', bridgeConfig: connected ? { facts: [{ label: 'Programs', value: 'claude' }], settings: [], problem: '' } : null }) as unknown as AgentLink,
  on: () => true,
});

describe('the bridge on the Setup tab', () => {
  it('has nothing to press to make settings hold: only what to do after editing its file by hand', () => {
    const settings = setupSettings(page(true));
    expect(settings.filter((s) => s.kind === 'action').map((s) => s.key)).toEqual(['pc.helper_update']);
    expect(settings.find((s) => s.key === 'pc.reload')).toBeUndefined();
    const config = settings.find((s) => s.key === 'pc.config');
    expect(config).toMatchObject({ kind: 'info', group: 'Advanced' });
    expect(config?.kind === 'info' && config.get()).toContain('Restart the bridge');
  });

  it('says only that there is no bridge while there is none', () => {
    expect(setupSettings(page(false)).map((s) => s.key)).not.toContain('pc.config');
  });
});

describe('the line that says what a changed setting waits for', () => {
  const model = (note: string, problem = ''): ConfigModel => ({ services: { list: [], friend: null, open: null }, layout: { version: 1, wrist: 'settings' }, section: 'setup', settings: [], editing: null, problem, note, query: '' });
  const actions = {} as ConfigActions;

  /** The lines at the top of the menu, under its search field. */
  const lines = (m: ConfigModel) => (configContent(m, actions).header ?? []).filter((h) => h.type === 'Text');

  it('stands at the top of the menu while there is one, under what went wrong', () => {
    expect(lines(model(''))).toEqual([]);
    expect(lines(model('Starting mac again with your new setting.'))).toEqual([{ type: 'Text', text: 'Starting mac again with your new setting.', tone: 'plain' }]);
    expect(lines(model('Waiting.', 'Not changed: why')).map((h) => (h as { text: string }).text)).toEqual(['Not changed: why', 'Waiting.']);
  });

  it('makes the menu draw again when it comes and goes', () => {
    expect(configKey(model('Waiting.'))).not.toBe(configKey(model('')));
  });
});
