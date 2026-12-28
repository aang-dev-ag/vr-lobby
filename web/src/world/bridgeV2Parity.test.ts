import { describe, expect, it } from 'vitest';
import {
  CAPTURE_DEFAULT_WIDTH,
  CAPTURE_MAX_WIDTH,
  CAPTURE_MIN_WIDTH,
  CAPTURE_VIEWS,
} from '../scene/captureTypes.ts';
import * as types from './types.ts';

interface JsonProp {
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

  it('matches live bridge/ files once rust-bridge is merged', () => {
    // Same optional-file pattern as src/agentUi/vectors.test.ts (keeps web/ free of @types/node).
    const assetsFiles = import.meta.glob<string>(
      '../../../bridge/crates/vr-lobby-bridge/src/assets.rs',
      { eager: true, query: '?raw', import: 'default' },
    );
    const toolsFiles = import.meta.glob<string>(
      '../../../bridge/crates/vr-lobby-bridge/assets/tools.json',
      { eager: true, query: '?raw', import: 'default' },
    );
    const assetsRs = Object.values(assetsFiles)[0];
    const toolsJson = Object.values(toolsFiles)[0];
    if (assetsRs === undefined || toolsJson === undefined) {
      expect(assetsRs).toBeUndefined();
      expect(toolsJson).toBeUndefined();
      return;
    }
    checkRustBridgeParity(assetsRs, toolsJson);
  });
});
