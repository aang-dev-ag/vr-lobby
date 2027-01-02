/** Setup: what is set once. The bridge and the helper on this player's PC; the services are in services.ts. No TURN relay: agents/memory/turn-relay.md. */
import type { AgentLink } from '../../agents/agentLink.ts';
import type { Setting } from '../registry.ts';
import { fill } from './room.ts';

export interface PcAccess {
  el: (id: string) => HTMLElement;
  paired: () => boolean;
  helper: { menuText: () => { helperLabel: string; helperStatus: string }; update: () => Promise<void> };
  link: () => AgentLink;
  on: () => boolean;
}

const value = (el: HTMLElement): string => (el as HTMLInputElement).value;

export function setupSettings(page: PcAccess): Setting[] {
  const at = (key: string, group: string, label: string, keywords: string, help?: string) => ({ key: `pc.${key}`, section: 'setup' as const, group, label, keywords, ...(help ? { help } : {}) });
  /** A field of the page that decides where this browser connects, or holds a key: an agent's change is asked. */
  const field = (key: string, label: string, keywords: string, id: string, why: string, secret = false): Setting => ({
    ...at(key, 'Advanced', label, keywords),
    kind: 'text',
    max: 2000,
    ...(secret ? { secret: true as const } : {}),
    get: () => value(page.el(id)),
    set: (text) => fill(page.el(id), text),
    confirm: () => why,
  });
  const link = page.link();
  const config = page.on() ? link.bridgeConfig : null;
  const note = link.state === 'connected' ? 'Connected; asking it what it offers…' : page.on() ? 'Not connected' : 'Turn Personas on to reach your bridge';
  const helper = page.helper.menuText();
  return [
    { ...at('bridge', 'Bridge', 'Bridge status', 'connected offline lobby bridge pc computer link working'), kind: 'info', get: () => (config ? 'Connected' : note) },
    {
      // Once it is paired, it is only wanted for another bridge.
      ...at('pairing', page.paired() ? 'Advanced' : 'Bridge', 'Bridge pairing link', 'pair connect pc computer token code secret lobby setup', 'Paste the link your bridge prints'),
      kind: 'text',
      max: 2000,
      secret: true,
      get: () => (page.paired() ? 'paired' : ''),
      set: (text) => fill(page.el('ai-pairing'), text),
      confirm: () => 'It decides which computer this page lets run your agents',
    },
    {
      ...at('helper_update', 'Helper', helper.helperLabel, 'desktop install download get upgrade new version games mouse control', helper.helperStatus || 'It lets the room read your games and move your mouse'),
      kind: 'action',
      button: () => 'Update',
      run: () => void page.helper.update(),
      confirm: () => 'It installs a program on your PC',
    },
    ...(config
      ? [
          // The bridge reads its file only as it starts, and this page connects again by itself to one that started anew.
          { ...at('config', 'Advanced', 'After editing config.toml by hand', 'reload reread refresh restart bridge file'), kind: 'info' as const, get: () => 'Restart the bridge from its tray icon. This page follows by itself.' },
          ...config.facts.map((fact, i): Setting => ({ ...at(`fact.${i}`, 'Advanced', `Bridge: ${fact.label.toLowerCase()}`, 'details mcp address'), kind: 'info', get: () => fact.value })),
        ]
      : []),
    field('helper_address', 'Helper address', 'url port host localhost', 'agent-url', 'It decides which program controls your computer'),
    field('helper_token', 'Helper token', 'password secret key', 'agent-token', 'It is a key to control of your computer', true),
  ];
}
