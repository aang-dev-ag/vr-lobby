/** The configuration the player's lobby bridge tells the page about (protocol/bridge-v2.md §3.1). */
import type { BridgeFact, BridgeSetting } from './bridgeV2.ts';
import { cleanText } from '../agentUi/types.ts';

export interface BridgeConfig {
  facts: readonly BridgeFact[];
  settings: readonly BridgeSetting[];
  /** Why the bridge did not take `config.toml`, or the last change to it. */
  problem: string;
}

const MAX_ITEMS = 100;

const list = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? v.slice(0, MAX_ITEMS).filter((e): e is Record<string, unknown> => typeof e === 'object' && e !== null) : [];

const word = (v: unknown): string => cleanText(v, 120);

/** `sys.settings`, keeping only what is sound. Keys and values are sent back, so they are taken as they are or not at all. */
export function readBridgeConfig(msg: Record<string, unknown>): BridgeConfig {
  const token = (v: unknown): v is string => typeof v === 'string' && v.length <= 120;
  return {
    facts: list(msg.facts).map((f) => ({ label: word(f.label), value: word(f.value) })),
    settings: list(msg.settings).flatMap(({ key, label, value, options }) =>
      token(key) && /^[\w.-]+$/.test(key) && token(value)
        ? [{ key, label: word(label), value, options: list(options).flatMap((o) => (token(o.value) ? [{ value: o.value, name: word(o.name) }] : [])) }]
        : [],
    ),
    problem: cleanText(msg.problem, 200),
  };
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
