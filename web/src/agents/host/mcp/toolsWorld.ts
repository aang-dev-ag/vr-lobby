/**
 * Building in the room: its things, files, physics and rooms. A tool's name is the thing and then what is done with
 * it. A description says what an agent has to know before it calls; the rest is in `help_read` (help.ts).
 */
import { WORLD_MAX_GRAVITY } from '../../../world/types.ts';
import { BODY_TYPES, SHAPE_KINDS, SHAPE_SIZES } from '../../../world/wire/entity.ts';
import { MAX_LOOK_ENTITIES } from '../worldLook.ts';
import { DEFAULT_EVENTS, MAX_EVENTS } from './limits.ts';
import { ASSET_MIMES, CHANGES, LOOKS, TAKES_AWAY, choice, flag, id, list, number, object, point, text } from './schema.ts';
import type { RoomTool } from './schema.ts';

const numbersOf = (kind: (typeof SHAPE_KINDS)[number]): string => `[${SHAPE_SIZES[kind].join(', ')}]`;
/** "box [x, y, z]; cylinder, cone [radius, height]; ...": what the numbers of each kind are. */
const SIZES = [...new Set(SHAPE_KINDS.map(numbersOf))].map((numbers) => `${SHAPE_KINDS.filter((kind) => numbersOf(kind) === numbers).join(', ')} ${numbers}`).join('; ');

const ENTITY = {
  pos: point('[x,y,z] centre'),
  rot: point('[x,y,z,w] quat'),
  scale: number(),
  shape: object({ kind: choice(SHAPE_KINDS), size: list({ type: 'number' }, SIZES) }, ['kind', 'size']),
  material: object(undefined, undefined, '{color,emissive,opacity,metalness,roughness,texture}'),
  body: object(undefined, undefined, `{type:${BODY_TYPES.map((t) => `"${t}"`).join('|')},mass,restitution,friction,sensor,…}`),
  grabbable: flag('Can be picked up and thrown'),
  label: object(undefined, undefined, '{text,size,color}'),
  tags: list({ type: 'string' }, 'Group with "g-<name>"'),
  model: object(undefined, undefined, '{asset,scale,offset}'),
  sound: object(undefined, undefined, '{asset,volume,loop,autoplay,ref_distance}'),
  audio_zone: object(undefined, undefined, '{profile,gain,priority,targets,…}'),
};

/** An agent has the fields of world_spawn before it already, so they are not repeated. */
const PATCH = object(undefined, undefined, 'world_spawn fields plus linvel/angvel. Omitted stays; null removes; objects/tags replace whole.');

export const WORLD_TOOLS: readonly RoomTool[] = [
  {
    name: 'world_get',
    title: 'Look at the room',
    description: `Entities (at most ${MAX_LOOK_ENTITIES}; more: left), physics and its engines, the players' heads and hands, puppets. local_peer_id is your player.`,
    annotations: LOOKS,
    inputSchema: object({ tag: text(), near: list(number(), 'Nearest first'), skip: number() }),
    run: { page: 'get' },
  },
  {
    name: 'world_build',
    title: 'Build from prototypes',
    description: 'First choice for tables, balls, blocks, towers, dominoes, pins, lamps, signs, frames, portals, audio zones. Read help_read "build". Rebuilding a name replaces it. Name Scene to group.',
    annotations: TAKES_AWAY,
    inputSchema: object({ code: text('openui-lang: root = Scene([...], "name")') }, ['code']),
    run: { page: 'world_build' },
  },
  {
    name: 'world_spawn',
    title: 'Add an entity',
    description: 'Adds one entity world_build lacks. Fields: help_read "things".',
    annotations: CHANGES,
    inputSchema: object({ id: id('a-z, 0-9, - and _'), ...ENTITY }),
    run: { page: 'spawn', under: 'spec' },
  },
  {
    name: 'world_update',
    title: 'Change an entity',
    description: 'Moves, recolours or launches one entity. Returns it as it then is.',
    annotations: CHANGES,
    inputSchema: object({ id: id(), patch: PATCH }, ['id', 'patch']),
    run: { page: 'update' },
  },
  {
    name: 'world_remove',
    title: 'Remove entities',
    description: 'Removes one entity, or with all: true everything in the room, the players\' things too: only when a player asks for that. No undo.',
    annotations: TAKES_AWAY,
    inputSchema: object({ id: id(), all: flag() }),
    run: { builtin: 'world_remove' },
  },
  {
    name: 'world_set_physics',
    title: 'Choose the physics',
    description: 'Replaces the physics of the whole room, so repeat what you want to keep. "none" for board games and scenery, "simple" for a ball and a few blocks, "rapier" for stacks and many contacts.',
    annotations: CHANGES,
    inputSchema: object(
      {
        engine: text('One that world_get lists'),
        gravity: list(number(undefined, -WORLD_MAX_GRAVITY, WORLD_MAX_GRAVITY), 'm/s²; Earth is [0, -9.81, 0]'),
        time_scale: number('0.3 is slow motion, 0 freezes', 0, 4),
        floor: flag('Default true'),
        params: object(),
      },
      ['engine', 'gravity'],
    ),
    run: { page: 'set_physics', under: 'physics' },
  },
  {
    name: 'world_play_sound',
    title: 'Play or stop a sound',
    description: 'Plays the sound of an entity from its start, for both players, or stops it.',
    annotations: CHANGES,
    inputSchema: object({ id: id(), stop: flag() }, ['id']),
    run: { page: 'play_sound' },
  },
  {
    name: 'world_get_events',
    title: 'What happened',
    description: 'What happened in the room since the last call, oldest first, and forgets it: contacts, enter and leave of sensors, grab, release, presses of EventButtons. source: "agent", "local" (your owner) or "friend". Agents share these.',
    annotations: CHANGES,
    inputSchema: object({ max: { type: 'integer', minimum: 1, maximum: MAX_EVENTS, default: DEFAULT_EVENTS } }),
    run: { builtin: 'world_get_events' },
  },
  {
    name: 'asset_upload',
    title: 'Upload a file',
    description: 'Brings a model (.glb), picture or sound into the room and returns its hash, for model.asset, material.texture or sound.asset, with a model\'s size in metres. Give path or data_b64 with mime. At most 4 MiB.',
    annotations: CHANGES,
    inputSchema: object({
      path: text('Absolute, on your player\'s computer'),
      data_b64: text(),
      mime: choice(ASSET_MIMES),
    }),
    run: { builtin: 'asset_upload' },
  },
  {
    name: 'asset_list',
    title: 'The uploaded files',
    description: 'The files the room holds, with used_by and state ("ready", "loading", "missing", "failed", …). Look here when a model does not show.',
    annotations: LOOKS,
    inputSchema: object({}),
    run: { page: 'asset_list', args: 'none' },
  },
  {
    name: 'room_list',
    title: 'List the rooms',
    description: 'The players\' rooms: the lobby and those that portals lead to, each with its own things, physics and rules. The world_ tools work in the one they are in (here: true).',
    annotations: LOOKS,
    inputSchema: object({}),
    run: { page: 'room_list', args: 'none' },
  },
  {
    name: 'room_go',
    title: 'Go to another room',
    description: 'Takes both players to another room; what is in this one is kept. A new name makes an empty room. For when a player asks, or to build there; say so first. To let them go by themselves, world_build a Portal.',
    annotations: CHANGES,
    inputSchema: object({ room: text('Name or id, or "Lobby"') }, ['room']),
    run: { page: 'room_go' },
  },
];
