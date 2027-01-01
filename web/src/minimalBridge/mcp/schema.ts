/** What the tool tables (tools*.ts) are written with. Choices and patterns come from the page's own definitions. */
import type { Place } from '../../ui/windows.ts';
import {
  WORLD_ASSET_PATTERN,
  WORLD_ASSET_TYPES,
  WORLD_COLOR_PATTERN,
  WORLD_ENGINE_PATTERN,
  WORLD_ID_PATTERN,
  type BodyType,
  type ShapeKind,
} from '../../world/types.ts';
import type { PageOps } from '../../world/agentLink.ts';
import type { McpToolDefinition } from '../contracts.ts';

/** The values of a union type: the compiler refuses a list that misses one or has one too many. */
const values = <K extends string>(all: Record<K, true>): K[] => Object.keys(all) as K[];

export const SHAPE_KINDS = values<ShapeKind>({ box: true, sphere: true, cylinder: true, capsule: true, cone: true, torus: true });
export const BODY_TYPES = values<BodyType>({ dynamic: true, fixed: true, kinematic: true });
export const PLAYERS = values<NonNullable<PageOps['puppet_look']['args']['player']>>({ mine: true, friend: true });
export const PLACES = values<Place>({ front: true, left: true, right: true });
export const ASSET_MIMES = Object.keys(WORLD_ASSET_TYPES);
export const RULE_OPERATORS = ['==', '!=', '<', '<=', '>', '>='];

export const ID_PATTERN = WORLD_ID_PATTERN.source;
export const COLOR_PATTERN = WORLD_COLOR_PATTERN.source;
export const ASSET_PATTERN = WORLD_ASSET_PATTERN.source;
export const ENGINE_PATTERN = WORLD_ENGINE_PATTERN.source;

type Schema = Record<string, unknown>;
const described = (description: string | undefined, schema: Schema): Schema =>
  description === undefined ? schema : { description, ...schema };

export const id = (description?: string): Schema => described(description, { type: 'string', pattern: ID_PATTERN });
const numbers = (count: number, description: string | undefined): Schema =>
  described(description, { minItems: count, maxItems: count, type: 'array', items: { type: 'number' } });
export const vec3 = (description?: string): Schema => numbers(3, description);
export const quat = (description?: string): Schema => numbers(4, description);

/** What the lobby page does itself, rather than as one of its ops. */
export type Builtin =
  | 'world_events'
  | 'lobby_next_request'
  | 'lobby_say'
  | 'lobby_voice'
  | 'lobby_set_name'
  | 'lobby_task'
  | 'lobby_lead'
  | 'world_upload_asset'
  | 'lobby_screenshot'
  | 'lobby_get_picture'
  | 'photo_frame'
  | 'photo_send'
  | 'rules_load'
  | 'behavior_list'
  | 'behavior_save'
  | 'behavior_remove';

export interface PageRun {
  /** The page's op that carries the tool out. */
  page: string;
  /** The arguments are sent as the value of this key. */
  under?: string;
  args?: string;
  /** `agent`: `by`, the agent's id. `body`: also `convo`, so that the op means the caller's own body. */
  caller?: string;
  /** `move`: for what a puppet has to walk to first. */
  timeout?: string;
  /** It moves a puppet: another agent's body only with the player's yes. */
  moves?: true;
  /** Exactly one of these arguments has to be given. */
  oneOf?: readonly string[];
}

export interface RoomTool extends McpToolDefinition {
  title?: string;
  annotations?: Record<string, unknown>;
  run: PageRun | { builtin: string };
}
