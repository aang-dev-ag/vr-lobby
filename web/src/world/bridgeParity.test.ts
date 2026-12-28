import { describe, expect, it } from 'vitest';
import agentUiSpec from '../../../protocol/agent-ui.md?raw';
import bridgeProtocol from '../../../tools/lobby-bridge/src/protocol.js?raw';
import bridgeTools from '../../../tools/lobby-bridge/src/tools.js?raw';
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
import * as types from './types.ts';

function readNumberConst(source: string, name: string): number {
  const match = new RegExp(`export const ${name} = ([\\d_]+);`).exec(source);
  expect(match, `missing numeric constant ${name}`).not.toBeNull();
  return Number(match![1].replace(/_/g, ''));
}

function readStringConst(source: string, name: string): string {
  const match = new RegExp(`export const ${name} = '([^']+)';`).exec(source);
  expect(match, `missing string constant ${name}`).not.toBeNull();
  return match![1];
}

function extractOpsFromProtocol(source: string): string[] {
  const start = source.indexOf('@typedef {object} PageOps');
  expect(start, 'PageOps typedef in protocol.js').toBeGreaterThan(-1);
  const block = source.slice(start, source.indexOf('\n *\n', start));
  return Array.from(block.matchAll(/^ \* @property \{.*\} ([a-z_]+)(?:\s|$)/gm), (m) => m[1]);
}

function extractEventsFromSection7(markdown: string): { bridgeToPage: string[]; pageToBridge: string[] } {
  const s7Start = markdown.indexOf('## 7. Bridge');
  expect(s7Start, '§7 heading in protocol/agent-ui.md').toBeGreaterThan(-1);
  const s7 = markdown.slice(s7Start);

  const b2pMatch = /Bridge → page:\s*\n\n\|[\s\S]*?\n\n/.exec(s7);
  expect(b2pMatch, 'Bridge → page table in §7').not.toBeNull();
  const bridgeToPage = Array.from(b2pMatch![0].matchAll(/"event":\s*"([a-z_]+)"/g), (m) => m[1]);

  const p2bMatch = /Page → bridge:\s*\n\n\|[\s\S]*?\n\n/.exec(s7);
  expect(p2bMatch, 'Page → bridge table in §7').not.toBeNull();
  const pageToBridge = Array.from(p2bMatch![0].matchAll(/"event":\s*"([a-z_]+)"/g), (m) => m[1]);

  // Also capture conversation events defined in the prose paragraphs of §7.
  for (const name of ['sessions']) {
    expect(s7).toContain(`"event": "${name}"`);
    bridgeToPage.push(name);
  }
  for (const name of ['session_open', 'session_browse', 'session_archive', 'session_desktop']) {
    expect(s7).toContain(name);
    pageToBridge.push(name);
  }

  return {
    bridgeToPage: [...new Set(bridgeToPage)],
    pageToBridge: [...new Set(pageToBridge)],
  };
}

describe('bridge parity: types.ts & captureTypes.ts vs tools/lobby-bridge/src/tools.js', () => {
  const compactTools = bridgeTools.replace(/\s+/g, ' ');

  it('matches regex patterns', () => {
    expect(compactTools).toContain(`.regex(${types.WORLD_ID_PATTERN})`);
    expect(compactTools).toContain(`.regex(${types.WORLD_COLOR_PATTERN})`);
    expect(compactTools).toContain(`.regex(${types.WORLD_ENGINE_PATTERN})`);
    expect(compactTools).toContain(`.regex(${types.WORLD_ASSET_PATTERN})`);
  });

  it('matches entity, physics, and screenshot numeric limits and enums', () => {
    const num = (n: number): string => (n >= 10_000 ? n.toLocaleString('en-US').replace(/,/g, '_') : String(n));
    for (const expected of [
      `At most ${types.WORLD_MAX_ENTITIES} entities`,
      `±${types.WORLD_BOUNDS_M}.`,
      `.min(-${types.WORLD_BOUNDS_M}).max(${types.WORLD_BOUNDS_M})`,
      `.min(${types.WORLD_MIN_SCALE}).max(${types.WORLD_MAX_SCALE})`,
      `.min(${types.WORLD_MIN_SIZE_M}).max(${types.WORLD_MAX_SIZE_M})`,
      `.min(${types.WORLD_MIN_MASS_KG}).max(${num(types.WORLD_MAX_MASS_KG)})`,
      `.max(${types.WORLD_MAX_LABEL_CHARS})`,
      `.max(${types.WORLD_MAX_TAGS})`,
      `.min(-${types.WORLD_MAX_GRAVITY}).max(${types.WORLD_MAX_GRAVITY})`,
      `at most ${types.WORLD_MAX_PARAMS}.`,
      `.min(${CAPTURE_MIN_WIDTH}).max(${CAPTURE_MAX_WIDTH}).default(${CAPTURE_DEFAULT_WIDTH})`,
      `.enum([${CAPTURE_VIEWS.map((v) => `'${v}'`).join(', ')}])`,
      ".enum(['box', 'sphere', 'cylinder', 'capsule', 'cone', 'torus'])",
      ".enum(['dynamic', 'fixed', 'kinematic'])",
    ]) {
      expect(compactTools, expected).toContain(expected);
    }
  });
});

describe('bridge parity: tools/lobby-bridge/src/protocol.js vs agentLink.ts & agentChat.ts', () => {
  it('matches shared protocol constants', () => {
    const port = readNumberConst(bridgeProtocol, 'DEFAULT_PORT');
    const path = readStringConst(bridgeProtocol, 'PAGE_PATH');
    expect(agentLink.DEFAULT_BRIDGE_URL).toBe(`ws://127.0.0.1:${port}${path}`);
    expect(agentLink.CLOSE_BAD_TOKEN).toBe(readNumberConst(bridgeProtocol, 'CLOSE_BAD_TOKEN'));
    expect(agentLink.CLOSE_REPLACED).toBe(readNumberConst(bridgeProtocol, 'CLOSE_REPLACED'));
    expect(agentLink.MAX_REQUEST_CHARS).toBe(readNumberConst(bridgeProtocol, 'MAX_REQUEST_CHARS'));
    expect(agentLink.MAX_SAY_CHARS).toBe(readNumberConst(bridgeProtocol, 'MAX_SAY_CHARS'));
    expect(agentChat.MAX_AGENT_NAME_CHARS).toBe(readNumberConst(bridgeProtocol, 'MAX_AGENT_NAME_CHARS'));
    expect(agentChat.HOSTED_AGENT_ID).toBe(readStringConst(bridgeProtocol, 'HOSTED_AGENT_ID'));
    expect(agentChat.MAX_CHAT_MESSAGES).toBe(readNumberConst(bridgeProtocol, 'MAX_CHAT_MESSAGES'));

    const widthMatch = /UI_SCREENSHOT_WIDTH = Object\.freeze\(\{ min: (\d+), max: (\d+), default: (\d+) \}\);/.exec(
      bridgeProtocol,
    );
    expect(widthMatch).not.toBeNull();
    expect([Number(widthMatch![1]), Number(widthMatch![2]), Number(widthMatch![3])]).toEqual([
      CAPTURE_MIN_WIDTH,
      CAPTURE_MAX_WIDTH,
      CAPTURE_DEFAULT_WIDTH,
    ]);
  });

  it('implements every PageOps entry declared in protocol.js', () => {
    const ops = extractOpsFromProtocol(bridgeProtocol);
    expect(ops.length).toBeGreaterThanOrEqual(20);
    for (const op of ops) {
      expect(agentLinkSource, `PageOps.${op} in agentLink.ts`).toMatch(new RegExp(`^\\s*${op}:`, 'm'));
      const handledInLink =
        agentLinkSource.includes(`case '${op}':`) ||
        agentLinkSource.includes(`op === '${op}'`) ||
        agentLinkSource.includes(`op !== '${op}'`);
      const handledInMain =
        mainSource.includes(`${op}:`) ||
        (mainSource.includes('...createAssetOps') && ['asset_put', 'asset_list', 'play_sound'].includes(op));
      expect(handledInLink || handledInMain, `handler for op "${op}"`).toBe(true);
    }
  });

  it('covers all Bridge → Page and Page → Bridge events in agentLink.ts', () => {
    const bridgeToPage = [
      'agents',
      'chat_history',
      'chat',
      'transcript',
      'providers',
      'agent',
      'agent_reply',
      'agent_change',
      'ui',
      'sessions',
    ];
    for (const ev of bridgeToPage) {
      expect(bridgeProtocol, `protocol.js typedef for ${ev}`).toContain(`event: '${ev}'`);
      expect(agentLinkSource, `BridgeMessage union for ${ev}`).toContain(`event: '${ev}'`);
      expect(agentLinkSource, `receive() branch for ${ev}`).toContain(`msg.event === '${ev}'`);
    }

    const pageToBridge = [
      'request',
      'wake',
      'world',
      'speech',
      'ui_input',
      'agent_cancel',
      'permission_answer',
      'change_action',
      'agent_restart',
      'agent_auto_approve',
      'session_open',
      'session_archive',
      'session_desktop',
      'provider_select',
      'agent_config',
    ];
    for (const ev of pageToBridge) {
      expect(bridgeProtocol, `protocol.js typedef/reader for ${ev}`).toMatch(new RegExp(`['\`]${ev}['\`]`));
      expect(agentLinkSource, `PageMessage union for ${ev}`).toContain(`event: '${ev}'`);
    }
  });
});

describe('hosted-agent parity: protocol/agent-ui.md §7 vs protocol.js & agentLink.ts', () => {
  it('defines every §7 event in both bridge protocol.js and web agentLink.ts', () => {
    const { bridgeToPage, pageToBridge } = extractEventsFromSection7(agentUiSpec);
    expect(bridgeToPage.length).toBeGreaterThanOrEqual(6);
    expect(pageToBridge.length).toBeGreaterThanOrEqual(10);

    for (const ev of bridgeToPage) {
      expect(bridgeProtocol, `protocol.js missing Bridge→Page event "${ev}"`).toContain(`event: '${ev}'`);
      expect(agentLinkSource, `agentLink.ts BridgeMessage missing "${ev}"`).toContain(`event: '${ev}'`);
      expect(agentLinkSource, `agentLink.ts receive() missing "${ev}"`).toContain(`msg.event === '${ev}'`);
    }
    for (const ev of pageToBridge) {
      expect(bridgeProtocol, `protocol.js missing Page→Bridge event "${ev}"`).toMatch(new RegExp(`['\`]${ev}['\`]`));
      if (ev === 'session_browse') continue; // Optional re-list trigger; not currently emitted by web/
      expect(agentLinkSource, `agentLink.ts PageMessage missing "${ev}"`).toContain(`event: '${ev}'`);
    }
  });
});
