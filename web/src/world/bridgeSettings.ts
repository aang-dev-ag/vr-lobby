/** The configuration of the player's bridge, as the page shows it (minimalBridge/bridgeConfigView.ts). */
import type { BridgeFact, BridgeSetting } from './linkFrames.ts';

export interface BridgeConfig {
  facts: readonly BridgeFact[];
  settings: readonly BridgeSetting[];
  /** Why the last change of a setting was not made or kept, or what is wrong with what was chosen. */
  problem: string;
}
