/** The configuration of the player's bridge, as the page shows it (minimalBridge/bridgeConfigView.ts). */
import type { BridgeFact, BridgeSetting } from './linkFrames.ts';

export interface BridgeConfig {
  facts: readonly BridgeFact[];
  settings: readonly BridgeSetting[];
  /** Why the bridge did not take `config.toml`, or the last change to it. */
  problem: string;
}

/** What the wrist menu's Bridge tab has of the bridge: its configuration, or why there is none. */
export interface BridgeMenu {
  note: string;
  config: BridgeConfig | null;
}

export function bridgeMenu(link: { state: string; hasSettings: boolean; bridgeConfig: BridgeConfig | null } | null): BridgeMenu {
  if (!link || link.state !== 'connected') return { note: 'Turn your agent on to reach your bridge', config: null };
  if (!link.hasSettings) return { note: 'Update your lobby bridge to see its settings here', config: null };
  return { note: link.bridgeConfig ? '' : 'Asking your bridge…', config: link.bridgeConfig };
}
