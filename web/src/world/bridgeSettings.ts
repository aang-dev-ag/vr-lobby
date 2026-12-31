/** The configuration of the player's bridge, as the page shows it (minimalBridge/bridgeConfigView.ts). */
import type { BridgeFact, BridgeSetting } from './linkFrames.ts';

export interface BridgeConfig {
  facts: readonly BridgeFact[];
  settings: readonly BridgeSetting[];
  /** Why the bridge did not take `config.toml`, or the last change to it. */
  problem: string;
}
