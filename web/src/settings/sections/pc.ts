/** This PC and the connection: the lobby bridge, the desktop helper and the relay for a hard network. */
import type { AgentLink } from '../../world/agentLink.ts';
import type { Setting } from '../registry.ts';
import { fill } from './together.ts';

export interface PcAccess {
  el: (id: string) => HTMLElement;
  paired: () => boolean;
  helper: { menuText: () => { helperLabel: string; helperStatus: string }; update: () => Promise<void> };
  link: () => AgentLink;
  on: () => boolean;
}

const value = (el: HTMLElement): string => (el as HTMLInputElement).value;

export function pcSettings(page: PcAccess): Setting[] {
  const at = (key: string, group: string, label: string, help?: string) => ({ key: `pc.${key}`, section: 'pc' as const, group, label, ...(help ? { help } : {}) });
  /** A field of the page that decides where this browser connects, or holds a key: an agent's change is asked. */
  const field = (key: string, group: string, label: string, id: string, why: string, secret = false, help?: string): Setting => ({
    ...at(key, group, label, help),
    kind: 'text',
    max: 2000,
    ...(secret ? { secret: true as const } : {}),
    get: () => value(page.el(id)),
    set: (text) => fill(page.el(id), text),
    confirm: () => why,
  });
  const link = page.link();
  const config = page.on() ? link.bridgeConfig : null;
  const note = link.state === 'connected' ? 'Asking your bridge…' : 'Turn your agents on to reach your bridge';
  const helper = page.helper.menuText();
  return [
    {
      ...at('pairing', 'Lobby bridge', 'Pairing link', 'Paste what your bridge prints'),
      kind: 'text',
      max: 2000,
      secret: true,
      get: () => (page.paired() ? 'paired' : ''),
      set: (text) => fill(page.el('ai-pairing'), text),
      confirm: () => 'It decides which computer this page lets run your agents',
    },
    ...(config
      ? [
          ...config.facts.map((fact, i): Setting => ({ ...at(`fact.${i}`, 'Lobby bridge', fact.label), kind: 'info', get: () => fact.value })),
          { ...at('reload', 'Lobby bridge', 'Read config.toml again'), kind: 'action' as const, button: () => 'Reload', run: () => void page.link().reloadBridge() },
        ]
      : [{ ...at('bridge', 'Lobby bridge', 'Lobby bridge'), kind: 'info' as const, get: () => note }]),
    {
      ...at('helper_update', 'Desktop helper', helper.helperLabel, helper.helperStatus || undefined),
      kind: 'action',
      button: () => 'Update',
      run: () => void page.helper.update(),
      confirm: () => 'It installs a program on your PC',
    },
    field('helper_address', 'Desktop helper', 'Helper address', 'agent-url', 'It decides which program controls your computer'),
    field('helper_token', 'Desktop helper', 'Helper token', 'agent-token', 'It is a key to control of your computer', true),
    field('turn_urls', 'Relay (TURN)', 'Relay addresses', 'turn-urls', 'Your voice and screens go through it', false, 'Until the page is reloaded; used at the next connect'),
    field('turn_user', 'Relay (TURN)', 'Relay user', 'turn-user', 'Your voice and screens go through it'),
    field('turn_password', 'Relay (TURN)', 'Relay password', 'turn-pass', 'It is a key to your relay', true),
  ];
}
