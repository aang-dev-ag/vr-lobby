/**
 * The page's ops as the room tools call them. The MCP server is in the page, so they are called
 * directly.
 */
import { CAPTURE_DEFAULT_WIDTH, CAPTURE_MAX_WIDTH, CAPTURE_MIN_WIDTH, CAPTURE_VIEWS, type CaptureView } from '../../scene/captureTypes.ts';
import { readAgentRef } from '../../world/agentChat.ts';
import { MAX_SAY_CHARS, SCREENSHOT_INTERVAL_MS, type AgentLinkOptions, type Screenshot, type UiScreenshot } from '../../world/agentLink.ts';
import { gizmoNote } from '../../world/sets.ts';
import type { RulesLoadArgs } from '../../world/rules/types.ts';
import { WorldError, type EntityPatch, type EntitySpec, type PhysicsConfig } from '../../world/types.ts';
import type { RoomPage } from './mcp/tools.ts';

type Rules = NonNullable<AgentLinkOptions['rules']>;

/** Said where a game is to be forgotten that cannot be. */
const IS_FILE = "is files in the games folder on your player's computer, so it stays on their wrist menu: only they can take it away, by deleting its folder there";

const CONVO_KEY = /^c\d{1,9}$/;

export interface PageOpsRunner extends RoomPage {
  /** An op is being carried out: store changes made now are the agent's. */
  readonly inOp: boolean;
}

export type PageOpsOptions = Pick<
  AgentLinkOptions,
  'store' | 'getPlayers' | 'listEngines' | 'asyncOps' | 'requireAssets' | 'takeScreenshot' | 'rules' | 'takeUiScreenshot' | 'onSay'
>;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const object = (value: unknown, name: string): Record<string, unknown> => {
  if (!isObject(value)) throw new WorldError('invalid', `${name} must be an object`);
  return value;
};

function checkWidth(width: unknown): number {
  if (!Number.isInteger(width) || (width as number) < CAPTURE_MIN_WIDTH || (width as number) > CAPTURE_MAX_WIDTH) {
    throw new WorldError('invalid', `width must be a whole number from ${CAPTURE_MIN_WIDTH} to ${CAPTURE_MAX_WIDTH}`);
  }
  return width as number;
}

export function createPageOps(opts: PageOpsOptions): PageOpsRunner {
  const { store } = opts;
  let inOp = false;
  let shooting = false;
  let lastShotMs = -Infinity;

  const screenshot = async (args: Record<string, unknown>): Promise<Screenshot> => {
    const { view = 'player' } = args;
    if (!CAPTURE_VIEWS.includes(view as CaptureView)) {
      throw new WorldError('invalid', `view must be one of ${CAPTURE_VIEWS.join(', ')}`);
    }
    const width = checkWidth(args.width ?? CAPTURE_DEFAULT_WIDTH);
    if (shooting || Date.now() - lastShotMs < SCREENSHOT_INTERVAL_MS) {
      throw new WorldError('limit', 'at most 3 screenshots a second, one at a time: try again in a moment');
    }
    shooting = true;
    lastShotMs = Date.now();
    try {
      return await opts.takeScreenshot!(view as CaptureView, width, args);
    } finally {
      shooting = false;
    }
  };

  const uiScreenshot = (width: unknown): UiScreenshot => {
    const shot = opts.takeUiScreenshot!(checkWidth(width));
    if (!shot) throw new WorldError('unavailable', 'this page cannot take a picture of the panel');
    return shot;
  };

  const listRules = async (rules: Rules): Promise<Record<string, unknown>> => {
    const saved = await rules.saved?.();
    const problems = rules.problems?.() ?? [];
    // When the page or its sandboxes were slow, which is not the fault of a script that stopped then.
    const stalls = rules.pageStalls?.() ?? [];
    return {
      sets: rules.list(),
      friend: rules.friendSets(),
      ...(saved ? { saved } : {}),
      ...(problems.length ? { games_folder_problems: problems } : {}),
      ...(stalls.length ? { page_stalls: stalls } : {}),
    };
  };

  const unloadRules = async (rules: Rules, name: string, forget: boolean): Promise<Record<string, unknown>> => {
    const forgotten = forget && rules.forget?.(name) === true;
    const unloaded = rules.unload(name);
    const isFile = forget && ((await rules.saved?.()) ?? []).some((game) => game.name === name && game.folder);
    if (!unloaded && !forgotten) {
      if (isFile) throw new WorldError('invalid', `the game "${name}" ${IS_FILE}`);
      throw new WorldError('not_found', `there is no rule set "${name}"; rules_list names them`);
    }
    return { unloaded: name, ...(isFile ? { note: `The game "${name}" ${IS_FILE}` } : {}) };
  };

  /** The rule set ops; undefined for any other. */
  const runRulesOp = (op: string, args: Record<string, unknown>): unknown => {
    const { rules } = opts;
    if (!rules) return undefined;
    if (op === 'rules_load') return rules.load(args as RulesLoadArgs);
    if (op === 'rules_list') return listRules(rules);
    if (op !== 'rules_unload') return undefined;
    return unloadRules(rules, String(args.name), args.forget === true);
  };

  const caption = (args: Record<string, unknown>): Record<string, never> => {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (!text || text.length > MAX_SAY_CHARS) throw new WorldError('invalid', `text must be 1 to ${MAX_SAY_CHARS} characters`);
    const who = readAgentRef(args.agent) ?? undefined;
    if (typeof args.convo === 'string' && CONVO_KEY.test(args.convo)) opts.onSay(text, who, { convo: args.convo, reply: false });
    else opts.onSay(text, who);
    return {};
  };

  const carryOut = (op: string, args: Record<string, unknown>): unknown => {
    const ruled = runRulesOp(op, args);
    if (ruled !== undefined) return ruled;
    if (op === 'ui_screenshot' && opts.takeUiScreenshot) return uiScreenshot(args.width ?? CAPTURE_DEFAULT_WIDTH);
    switch (op) {
      case 'spawn': {
        const spec = object(args.spec, 'spec');
        opts.requireAssets?.(spec);
        const entity = store.spawn(spec as unknown as EntitySpec);
        return { entity, ...gizmoNote(entity) };
      }
      case 'update': {
        const patch = object(args.patch, 'patch');
        opts.requireAssets?.(patch);
        return { entity: store.update(String(args.id), patch as EntityPatch) };
      }
      case 'remove': {
        const id = String(args.id);
        if (!store.remove(id)) throw new WorldError('not_found', `there is no entity "${id}"`);
        return { removed: id };
      }
      case 'clear': {
        const removed = store.size;
        store.clear();
        return { removed };
      }
      case 'get':
        return {
          local_peer_id: store.localPeerId,
          entities: [...store.entities()],
          physics: store.physics,
          engines: opts.listEngines(),
          players: opts.getPlayers(),
        };
      case 'set_physics':
        store.setPhysics(object(args.physics, 'physics') as unknown as PhysicsConfig);
        return { physics: store.physics };
      case 'room_caption':
        return caption(args);
      default:
        throw Object.assign(new Error(`this lobby page does not know "${op}"; it may need a reload`), { code: 'unknown_op' });
    }
  };

  return {
    get inOp() {
      return inOp;
    },
    async run(op, args) {
      if (op === 'screenshot' && opts.takeScreenshot) return screenshot(args);
      let result: unknown;
      // Only what an op changes before it first waits counts as the agent's.
      inOp = true;
      try {
        result = opts.asyncOps && Object.hasOwn(opts.asyncOps, op) ? opts.asyncOps[op](args) : carryOut(op, args);
      } finally {
        inOp = false;
      }
      return result;
    },
  };
}
