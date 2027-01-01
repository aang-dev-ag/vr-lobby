/** What the tool tables (tools*.ts) are written with. Choices and patterns come from the page's own definitions. */
import type { Place } from '../../ui/windows.ts';
import {
  WORLD_ASSET_TYPES,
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

type Schema = Record<string, unknown>;
const described = (schema: Schema, description: string | undefined): Schema => (description === undefined ? schema : { ...schema, description });

/**
 * What the tables are written with. An agent reads every word of a schema in each conversation, so they hold the
 * types, choices and ranges that help it write a call. The page checks the rest (an id's letters, the count of
 * numbers in a point, each field of an entity) and says what was wrong (world/messages.ts).
 */
export const text = (description?: string): Schema => described({ type: 'string' }, description);
export const id = text;
export const choice = (values: readonly string[], description?: string): Schema => described({ type: 'string', enum: [...values] }, description);
export const flag = (description?: string): Schema => described({ type: 'boolean' }, description);
export const number = (description?: string, minimum?: number, maximum?: number): Schema =>
  described({ type: 'number', ...(minimum !== undefined ? { minimum } : {}), ...(maximum !== undefined ? { maximum } : {}) }, description);
export const point = (description = '[x, y, z]'): Schema => described({ type: 'array', items: { type: 'number' } }, description);
export const list = (items: Schema, description?: string): Schema => described({ type: 'array', items }, description);
/** With `properties`, any other is refused (validate.ts); without, the page looks at what is in it. */
export const object = (properties?: Record<string, Schema>, required?: readonly string[], description?: string): Schema =>
  described({ type: 'object', ...(properties ? { properties } : {}), ...(required?.length ? { required: [...required] } : {}) }, description);

/** What the lobby page does itself, rather than as one of its ops. */
export type Builtin =
  | 'help_read'
  | 'world_remove'
  | 'world_get_events'
  | 'chat_next'
  | 'chat_say'
  | 'voice_set'
  | 'agent_set_name'
  | 'agent_set_task'
  | 'agent_set_lead'
  | 'asset_upload'
  | 'picture_take'
  | 'picture_get'
  | 'picture_frame'
  | 'picture_send'
  | 'rules_load'
  | 'behavior_list'
  | 'behavior_save'
  | 'behavior_remove';

/** How a client may treat a tool: only looks, or takes something away for good. */
export const LOOKS = { readOnlyHint: true, openWorldHint: false };
export const CHANGES = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const TAKES_AWAY = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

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
  run: PageRun | { builtin: Builtin };
}
