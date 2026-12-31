import { describe, expect, it } from 'vitest';
import bridgeProtoLib from '../../../bridge/crates/bridge-proto/src/lib.rs?raw';
import bridgeAssetsRs from '../../../bridge/crates/vr-lobby-bridge/src/assets.rs?raw';
import bridgeToolsJson from '../../../bridge/crates/vr-lobby-bridge/assets/tools.json?raw';
import agentUiSpec from '../../../protocol/agent-ui.md?raw';
import mainSource from '../main.ts?raw';
import {
  CAPTURE_DEFAULT_WIDTH,
  CAPTURE_MAX_WIDTH,
  CAPTURE_MIN_WIDTH,
  CAPTURE_VIEWS,
} from '../scene/captureTypes.ts';
import * as agentChat from './agentChat.ts';
import * as agentLink from './agentLink.ts';
import agentLinkSource from './agentLink.ts?raw';
import { BRIDGE_PAGE_PATH } from './bridgeV2.ts';
import bridgeTypes from './bridgeV2.ts?raw';
import * as types from './types.ts';

interface JsonProp {
  description?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  default?: number;
  maxLength?: number;
  maxItems?: number;
  enum?: string[];
  items?: { minimum?: number; maximum?: number };
  properties?: Record<string, JsonProp>;
}

interface ToolEntry {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, JsonProp> };
}

interface ToolsManifest {
  room: ToolEntry[];
}

function evalConstExpr(expression: string): number {
  return expression.split('*').reduce((acc, factor) => acc * Number(factor.trim()), 1);
}

function checkAssetsRs(assetsRsText: string): void {
  const maxMatch = /pub const MAX_ASSET_BYTES: usize = ([\d *]+);/.exec(assetsRsText);
  expect(maxMatch, 'MAX_ASSET_BYTES in assets.rs').not.toBeNull();
  expect(evalConstExpr(maxMatch![1])).toBe(types.WORLD_MAX_ASSET_BYTES);

  const mimes = Array.from(
    assetsRsText.matchAll(/^\s*\("([a-z-]+\/[a-z-]+)",\s*&\[/gm),
    (m) => m[1],
  );
  expect(mimes).toEqual(Object.keys(types.WORLD_ASSET_TYPES));
}

function propsOf(tools: ToolsManifest, name: string): Record<string, JsonProp> {
  const entry = tools.room.find((t) => t.name === name);
  expect(entry, `missing tool "${name}" in tools.json`).toBeDefined();
  return entry!.inputSchema?.properties ?? {};
}

function checkSpawnTool(tools: ToolsManifest): void {
  const spawn = tools.room.find((t) => t.name === 'world_spawn');
  expect(spawn?.description ?? '').toContain(`At most ${types.WORLD_MAX_ENTITIES} entities`);
  const sp = propsOf(tools, 'world_spawn');
  const shape = sp.shape?.properties ?? {};
  const body = sp.body?.properties ?? {};
  expect(sp.id?.pattern).toBe(types.WORLD_ID_PATTERN.source);
  expect(sp.pos?.description ?? '').toContain(`±${types.WORLD_BOUNDS_M}.`);
  expect([sp.scale?.minimum, sp.scale?.maximum]).toEqual([types.WORLD_MIN_SCALE, types.WORLD_MAX_SCALE]);
  expect(shape.kind?.enum).toEqual(['box', 'sphere', 'cylinder', 'capsule', 'cone', 'torus']);
  expect([shape.size?.items?.minimum, shape.size?.items?.maximum]).toEqual([
    types.WORLD_MIN_SIZE_M,
    types.WORLD_MAX_SIZE_M,
  ]);
  expect(body.type?.enum).toEqual(['dynamic', 'fixed', 'kinematic']);
  expect([body.mass?.minimum, body.mass?.maximum]).toEqual([types.WORLD_MIN_MASS_KG, types.WORLD_MAX_MASS_KG]);
  expect(sp.label?.properties?.text?.maxLength).toBe(types.WORLD_MAX_LABEL_CHARS);
  expect(sp.tags?.maxItems).toBe(types.WORLD_MAX_TAGS);
  expect(sp.material?.properties?.color?.pattern).toBe(types.WORLD_COLOR_PATTERN.source);
  expect(sp.model?.properties?.asset?.pattern).toBe(types.WORLD_ASSET_PATTERN.source);
}

function checkPhysicsAndShotTools(tools: ToolsManifest): void {
  const phys = propsOf(tools, 'world_set_physics');
  expect(phys.engine?.pattern).toBe(types.WORLD_ENGINE_PATTERN.source);
  expect([phys.gravity?.items?.minimum, phys.gravity?.items?.maximum]).toEqual([
    -types.WORLD_MAX_GRAVITY,
    types.WORLD_MAX_GRAVITY,
  ]);
  expect(phys.params?.description ?? '').toContain(`at most ${types.WORLD_MAX_PARAMS}.`);

  const shot = propsOf(tools, 'lobby_screenshot');
  expect([shot.width?.minimum, shot.width?.maximum, shot.width?.default]).toEqual([
    CAPTURE_MIN_WIDTH,
    CAPTURE_MAX_WIDTH,
    CAPTURE_DEFAULT_WIDTH,
  ]);
  expect(shot.view?.enum).toEqual([...CAPTURE_VIEWS]);
}

/**
 * Checks Rust bridge `assets.rs` and `assets/tools.json` against `web/src/world/types.ts`
 * and `web/src/scene/captureTypes.ts`. Exported so tests can verify drift detection directly.
 */
export function checkRustBridgeParity(assetsRsText: string, toolsJsonText: string): void {
  checkAssetsRs(assetsRsText);
  const tools = JSON.parse(toolsJsonText) as ToolsManifest;
  checkSpawnTool(tools);
  checkPhysicsAndShotTools(tools);
}

function sampleAssetsRs(mimes = Object.keys(types.WORLD_ASSET_TYPES)): string {
  const rows = mimes.map((m) => `    ("${m}", &["x"]),`).join('\n');
  return `pub const MAX_ASSET_BYTES: usize = 4 * 1024 * 1024;\npub const ASSET_TYPES: [(&str, &[&str]); ${mimes.length}] = [\n${rows}\n];\n`;
}

function sampleToolsJson(views: readonly string[] = CAPTURE_VIEWS): string {
  return JSON.stringify({
    room: [
      {
        name: 'world_spawn',
        description: `At most ${types.WORLD_MAX_ENTITIES} entities can exist.`,
        inputSchema: {
          properties: {
            id: { pattern: types.WORLD_ID_PATTERN.source },
            pos: { description: `Each within ±${types.WORLD_BOUNDS_M}.` },
            scale: { minimum: types.WORLD_MIN_SCALE, maximum: types.WORLD_MAX_SCALE },
            shape: {
              properties: {
                kind: { enum: ['box', 'sphere', 'cylinder', 'capsule', 'cone', 'torus'] },
                size: { items: { minimum: types.WORLD_MIN_SIZE_M, maximum: types.WORLD_MAX_SIZE_M } },
              },
            },
            body: {
              properties: {
                type: { enum: ['dynamic', 'fixed', 'kinematic'] },
                mass: { minimum: types.WORLD_MIN_MASS_KG, maximum: types.WORLD_MAX_MASS_KG },
              },
            },
            label: { properties: { text: { maxLength: types.WORLD_MAX_LABEL_CHARS } } },
            tags: { maxItems: types.WORLD_MAX_TAGS },
            material: { properties: { color: { pattern: types.WORLD_COLOR_PATTERN.source } } },
            model: { properties: { asset: { pattern: types.WORLD_ASSET_PATTERN.source } } },
          },
        },
      },
      {
        name: 'world_set_physics',
        inputSchema: {
          properties: {
            engine: { pattern: types.WORLD_ENGINE_PATTERN.source },
            gravity: { items: { minimum: -types.WORLD_MAX_GRAVITY, maximum: types.WORLD_MAX_GRAVITY } },
            params: { description: `Settings particular to the engine, at most ${types.WORLD_MAX_PARAMS}.` },
          },
        },
      },
      {
        name: 'lobby_screenshot',
        inputSchema: {
          properties: {
            width: {
              minimum: CAPTURE_MIN_WIDTH,
              maximum: CAPTURE_MAX_WIDTH,
              default: CAPTURE_DEFAULT_WIDTH,
            },
            view: { enum: [...views] },
          },
        },
      },
    ],
  });
}

describe('Rust bridge v2 parity', () => {
  it('detects matching and drifted assets.rs / tools.json contracts', () => {
    expect(() => checkRustBridgeParity(sampleAssetsRs(), sampleToolsJson())).not.toThrow();
    expect(() => checkRustBridgeParity(sampleAssetsRs(['image/png']), sampleToolsJson())).toThrow();
    expect(() => checkRustBridgeParity(sampleAssetsRs(), sampleToolsJson(['player', 'overview', 'top']))).toThrow();
  });

  it('matches live bridge/ files', () => {
    checkRustBridgeParity(bridgeAssetsRs, bridgeToolsJson);
  });
});

function readRustNumberConst(source: string, name: string): number {
  const match = new RegExp(`pub const ${name}: (?:u16|u32|usize) = ([\\d_]+);`).exec(source);
  expect(match, `missing Rust numeric constant ${name}`).not.toBeNull();
  return Number(match![1].replace(/_/g, ''));
}

function readRustStringConst(source: string, name: string): string {
  const match = new RegExp(`pub const ${name}: &str = "([^"]+)";`).exec(source);
  expect(match, `missing Rust string constant ${name}`).not.toBeNull();
  return match![1];
}

function extractOpsFromPageOps(source: string): string[] {
  const start = source.indexOf('export interface PageOps {');
  expect(start, 'PageOps interface in agentLink.ts').toBeGreaterThan(-1);
  const block = source.slice(start, source.indexOf('\n}', start));
  return Array.from(block.matchAll(/^ {2}([a-z_]+):/gm), (m) => m[1]);
}

/** The frames `protocol/agent-ui.md` §7 names: those of its two tables, and the conversation ones of its prose. */
function framesOfSection7(markdown: string): { bridgeToPage: string[]; pageToBridge: string[] } {
  const s7Start = markdown.indexOf('## 7. Bridge');
  expect(s7Start, '§7 heading in protocol/agent-ui.md').toBeGreaterThan(-1);
  const s7 = markdown.slice(s7Start);
  const table = (heading: string): string[] => {
    const match = new RegExp(`${heading}:\\s*\n\n\\|[\\s\\S]*?\n\n`).exec(s7);
    expect(match, `${heading} table in §7`).not.toBeNull();
    return Array.from(match![0].matchAll(/"type":\s*"([a-z_.]+)"/g), (m) => m[1]);
  };
  const inProse = (names: string[]): string[] => {
    for (const name of names) expect(s7, `§7 names ${name}`).toContain(name);
    return names;
  };
  return {
    bridgeToPage: [...new Set([...table('Bridge → page'), ...inProse(['acp.sessions'])])],
    pageToBridge: [
      ...new Set([
        ...table('Page → bridge'),
        ...inProse(['acp.session_open', 'acp.session_browse', 'acp.session_archive', 'acp.session_desktop']),
      ]),
    ],
  };
}

describe('Rust bridge v2 protocol constants & PageOps', () => {
  it('matches bridge-proto constants against agentLink.ts, agentChat.ts & captureTypes.ts', () => {
    const port = readRustNumberConst(bridgeProtoLib, 'DEFAULT_NODE_PORT');
    expect(agentLink.DEFAULT_BRIDGE_URL).toBe(`ws://127.0.0.1:${port}${BRIDGE_PAGE_PATH}`);
    expect(agentLink.CLOSE_PROTOCOL).toBe(readRustNumberConst(bridgeProtoLib, 'CLOSE_PROTOCOL'));
    expect(agentLink.CLOSE_BAD_TOKEN).toBe(readRustNumberConst(bridgeProtoLib, 'CLOSE_BAD_TOKEN'));
    expect(agentLink.CLOSE_REPLACED).toBe(readRustNumberConst(bridgeProtoLib, 'CLOSE_REPLACED'));
    expect(agentLink.MAX_REQUEST_CHARS).toBe(readRustNumberConst(bridgeProtoLib, 'MAX_REQUEST_CHARS'));
    expect(agentLink.MAX_SAY_CHARS).toBe(readRustNumberConst(bridgeProtoLib, 'MAX_SAY_CHARS'));
    expect(agentChat.MAX_AGENT_NAME_CHARS).toBe(readRustNumberConst(bridgeProtoLib, 'MAX_AGENT_NAME_CHARS'));
    expect(agentChat.HOSTED_AGENT_ID).toBe(readRustStringConst(bridgeProtoLib, 'HOSTED_AGENT_ID'));
    expect(agentChat.MAX_CHAT_MESSAGES).toBe(readRustNumberConst(bridgeProtoLib, 'MAX_CHAT_MESSAGES'));
    expect([
      readRustNumberConst(bridgeProtoLib, 'UI_SCREENSHOT_MIN_WIDTH'),
      readRustNumberConst(bridgeProtoLib, 'UI_SCREENSHOT_MAX_WIDTH'),
      readRustNumberConst(bridgeProtoLib, 'UI_SCREENSHOT_DEFAULT_WIDTH'),
    ]).toEqual([CAPTURE_MIN_WIDTH, CAPTURE_MAX_WIDTH, CAPTURE_DEFAULT_WIDTH]);
  });

  it('implements every PageOps entry declared in agentLink.ts', () => {
    const ops = extractOpsFromPageOps(agentLinkSource);
    expect(ops.length).toBeGreaterThanOrEqual(20);
    for (const op of ops) {
      const handledInLink =
        agentLinkSource.includes(`case '${op}':`) ||
        agentLinkSource.includes(`op === '${op}'`) ||
        agentLinkSource.includes(`op !== '${op}'`);
      const handledInMain =
        mainSource.includes(`${op}:`) ||
        (mainSource.includes('...createAssetOps') && ['asset_put', 'asset_list', 'play_sound'].includes(op)) ||
        (mainSource.includes('...roomVoices.ops') && ['speak', 'puppet_volume'].includes(op));
      expect(handledInLink || handledInMain, `handler for op "${op}"`).toBe(true);
    }
  });
});

describe('hosted-agent parity: protocol/agent-ui.md §7 vs bridgeV2.ts & agentLink.ts', () => {
  it('has every §7 frame in the protocol types, and handles or sends it', () => {
    const { bridgeToPage, pageToBridge } = framesOfSection7(agentUiSpec);
    expect(bridgeToPage.length).toBeGreaterThanOrEqual(6);
    expect(pageToBridge.length).toBeGreaterThanOrEqual(10);

    for (const type of bridgeToPage) {
      expect(bridgeTypes, `bridgeV2.ts BridgeMessage missing "${type}"`).toContain(`"type": "${type}"`);
      expect(agentLinkSource, `agentLink.ts handles no "${type}"`).toContain(`'${type}': (msg)`);
    }
    for (const type of pageToBridge) {
      expect(bridgeTypes, `bridgeV2.ts PageMessage missing "${type}"`).toContain(`"type": "${type}"`);
      if (type === 'acp.session_browse') continue; // Optional re-list trigger; not currently emitted by web/
      expect(agentLinkSource, `agentLink.ts never sends "${type}"`).toContain(`type: '${type}'`);
    }
  });
});
