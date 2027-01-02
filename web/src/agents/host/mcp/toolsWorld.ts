/**
 * Building in the room: its things, files, physics and rooms. A tool's name is the thing and then what is done with
 * it. A description says what an agent has to know before it calls; the rest is in `help_read` (help.ts).
 */
import { WORLD_MAX_GRAVITY } from '../../../world/types.ts';
import { BODY_TYPES, SHAPE_KINDS, SHAPE_SIZES } from '../../../world/wire/entity.ts';
import { DEFAULT_EVENTS, MAX_EVENTS } from './limits.ts';
import { ASSET_MIMES, CHANGES, LOOKS, TAKES_AWAY, choice, flag, id, list, number, object, point, text } from './schema.ts';
import type { RoomTool } from './schema.ts';

/** "box [x, y, z]; sphere [radius]; ...": what the numbers of each kind are. */
const SIZES = SHAPE_KINDS.map((kind) => `${kind} [${SHAPE_SIZES[kind].join(', ')}]`).join('; ');

const ENTITY = {
  pos: point('[x, y, z] of the centre'),
  rot: point('Quaternion [x, y, z, w]'),
  scale: number(),
  shape: object({ kind: choice(SHAPE_KINDS), size: list({ type: 'number' }, SIZES) }, ['kind', 'size']),
  material: object(undefined, undefined, '{color: "#rrggbb", emissive, opacity, metalness, roughness, texture}'),
  body: object(undefined, undefined, `Physics: {type: ${BODY_TYPES.map((t) => `"${t}"`).join(' | ')}, mass, restitution, friction, sensor, …}`),
  grabbable: flag('Players can pick it up and throw it'),
  label: object(undefined, undefined, '{text, size, color}'),
  tags: list({ type: 'string' }, 'Things that belong together all carry one "g-<name>"'),
  model: object(undefined, undefined, '{asset, scale, offset}'),
  sound: object(undefined, undefined, '{asset, volume, loop, autoplay, ref_distance}'),
};

/** An agent has the fields of world_spawn before it already, so they are not repeated. */
const PATCH = object(undefined, undefined, 'The fields of world_spawn, and linvel and angvel to launch or spin it. What you leave out stays; null removes; shape, material, body, label, tags, model and sound are replaced whole.');

export const WORLD_TOOLS: readonly RoomTool[] = [
  {
    name: 'world_get',
    title: 'Look at the room',
    description: 'Every entity, the physics and its engines, where the players\' heads and hands are now, and the puppets. Call it before you build. local_peer_id is your player.',
    annotations: LOOKS,
    inputSchema: object({}),
    run: { page: 'get', args: 'none' },
  },
  {
    name: 'world_build',
    title: 'Build from prototypes',
    description: 'The first choice for building: tables, balls, blocks, towers, dominoes, pins, lamps, signs, frames and portals, sized and weighted right. Read help_read "build" first. Returns { built, problems }; building a name again sets that thing up anew. Name the Scene when its things belong together.',
    annotations: TAKES_AWAY,
    inputSchema: object({ code: text('openui-lang: root = Scene([...], "name")') }, ['code']),
    run: { page: 'world_build' },
  },
  {
    name: 'world_spawn',
    title: 'Add an entity',
    description: 'Adds one object that world_build has no prototype for. Metres, +Y up, floor at y = 0. All fields: help_read "things". Returns the entity.',
    annotations: CHANGES,
    inputSchema: object({ id: id('Your name for it: lower-case letters, digits, - and _'), ...ENTITY }),
    run: { page: 'spawn', under: 'spec' },
  },
  {
    name: 'world_update',
    title: 'Change an entity',
    description: 'Changes one entity: moves, recolours or launches it. Returns it as it then is.',
    annotations: CHANGES,
    inputSchema: object({ id: id(), patch: PATCH }, ['id', 'patch']),
    run: { page: 'update' },
  },
  {
    name: 'world_remove',
    title: 'Remove entities',
    description: 'Removes one entity, or with all: true everything in the room, the players\' things too: only when a player asks for that. There is no undo.',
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
    description: 'Plays the sound of an entity from its beginning, for both players, or stops it.',
    annotations: CHANGES,
    inputSchema: object({ id: id(), stop: flag() }, ['id']),
    run: { page: 'play_sound' },
  },
  {
    name: 'world_get_events',
    title: 'What happened',
    description: 'What happened in the room since the last call, oldest first, and forgets it: contacts, enter and leave of sensors, grab, release, presses of EventButtons. source: "agent", "local" (your owner) or "friend". Agents share these. To react at once, load rules instead of polling.',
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
      path: text('Absolute, on your player\'s computer, where the lobby may read files'),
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
