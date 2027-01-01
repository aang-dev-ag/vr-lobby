/**
 * Building in the room, its assets, and the conversation with the player. Their names, descriptions and argument schemas, and how each is carried out (`run`).
 * The descriptions are the whole reference an agent is sure to see. Limits and choices come from
 * where the page enforces them.
 */
import { CAPTURE_DEFAULT_WIDTH, CAPTURE_MAX_WIDTH, CAPTURE_MIN_WIDTH, CAPTURE_VIEWS } from '../../scene/captureTypes.ts';
import { MAX_AGENT_NAME_CHARS } from '../../world/agentChat.ts';
import { WORLD_BOUNDS_M, WORLD_MAX_GRAVITY, WORLD_MAX_LABEL_CHARS, WORLD_MAX_MASS_KG, WORLD_MAX_MODEL_SCALE, WORLD_MAX_REF_DISTANCE_M, WORLD_MAX_SCALE, WORLD_MAX_SIZE_M, WORLD_MAX_TAGS, WORLD_MIN_MASS_KG, WORLD_MIN_MODEL_SCALE, WORLD_MIN_REF_DISTANCE_M, WORLD_MIN_SCALE, WORLD_MIN_SIZE_M } from '../../world/types.ts';
import { DEFAULT_EVENTS, DEFAULT_WAIT_S, MAX_EVENTS, MAX_NOTE_CHARS, MAX_SAY_CHARS, MAX_THREAD_CHARS, MAX_WAIT_S } from './limits.ts';
import { ASSET_MIMES, ASSET_PATTERN, BODY_TYPES, COLOR_PATTERN, ENGINE_PATTERN, SHAPE_KINDS, id, quat, vec3 } from './schema.ts';
import type { RoomTool } from './schema.ts';

export const WORLD_TOOLS: readonly RoomTool[] = [
  {
    name: 'world_spawn',
    title: 'Add an entity',
    description: 'Adds one object to the room; both players see it at once. Coordinates are metres, +Y up, floor at y = 0. The players start side by side near x = -0.6 and x = 0.6, z = 1.9, facing -Z; within reach of both is about x = 0, z = 1.1, 0.8-1.4 m high (world_get says where they are now). Returns the created entity with its id. Example, a ball to throw: {"id":"ball","pos":[0,1.2,1.1],"shape":{"kind":"sphere","size":[0.08]},"material":{"color":"#ff4444"},"body":{"type":"dynamic","mass":0.3,"restitution":0.8},"grabbable":true}. At most 256 entities can exist. For a usual object (table, ball, block, tower, dominoes, pins, lamp, sign) use world_build instead: it gets the size and weight right. GIZMOS: players move scenery (no body, or a fixed one, and not grabbable) by a gizmo above it. Entities that belong together (a game, a stall, a room, a board and its pieces) must ALL carry one tag "g-<name>", such as "g-chess": they then have one gizmo between them, which moves every one, and none of their own. Leave the tag off only for a thing to be moved by itself. What is grabbable or moved by physics never has a gizmo of its own.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Lower-case letters, digits, - and _, at most 48. Must be new. Generated when left out, but a name of your own is easier to refer to.'),
        pos: vec3('[x, y, z] of the centre in metres. +Y is up, the floor is y = 0. Each within ±30.'),
        rot: quat('Unit quaternion [x, y, z, w]. No rotation is [0, 0, 0, 1]; 90° about +Y is [0, 0.7071, 0, 0.7071].'),
        scale: { type: 'number', minimum: WORLD_MIN_SCALE, maximum: WORLD_MAX_SCALE, description: 'Uniform scale, default 1.' },
        shape: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: SHAPE_KINDS },
            size: {
              minItems: 1,
              maxItems: 3,
              type: 'array',
              items: { type: 'number', minimum: WORLD_MIN_SIZE_M, maximum: WORLD_MAX_SIZE_M },
              description: 'Metres, by kind: box [x, y, z] full extents; sphere [radius]; cylinder, capsule and cone [radius, height] with the axis along +Y (a capsule\'s height includes both caps); torus [radius, tube] lying flat in the XZ plane.',
            },
          },
          required: ['kind', 'size'],
          additionalProperties: false,
          description: 'A primitive centred on the entity\'s position. A box 0.2 m high resting on the floor has y = 0.1.',
        },
        material: {
          type: 'object',
          properties: {
            color: { description: '"#rrggbb" in lower case. Default "#cccccc".', type: 'string', pattern: COLOR_PATTERN },
            emissive: { description: 'Glow colour, "#rrggbb" in lower case.', type: 'string', pattern: COLOR_PATTERN },
            opacity: { description: 'Default 1.', type: 'number', minimum: 0, maximum: 1 },
            metalness: { type: 'number', minimum: 0, maximum: 1 },
            roughness: { type: 'number', minimum: 0, maximum: 1 },
            texture: {
              description: 'Hash from world_upload_asset, of a PNG, JPEG or WebP to wrap around the shape (a box shows all of it on each side). It is multiplied by color, so leave color out to see it as it is.',
              type: 'string',
              pattern: ASSET_PATTERN,
            },
          },
          additionalProperties: false,
        },
        body: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: BODY_TYPES,
              description: 'dynamic: moves and falls. fixed: never moves, others collide with it. kinematic: moves only when told to.',
            },
            mass: { description: 'kg, dynamic only. Default 1.', type: 'number', minimum: WORLD_MIN_MASS_KG, maximum: WORLD_MAX_MASS_KG },
            restitution: { description: 'Bounciness. Default 0.3; a rubber ball is about 0.8.', type: 'number', minimum: 0, maximum: 1 },
            friction: { description: 'Default 0.6.', type: 'number', minimum: 0, maximum: 2 },
            linear_damping: { description: 'Default 0.05.', type: 'number', minimum: 0, maximum: 100 },
            angular_damping: { description: 'Default 0.05.', type: 'number', minimum: 0, maximum: 100 },
            gravity_scale: { description: 'Default 1. 0 floats, negative rises.', type: 'number', minimum: -10, maximum: 10 },
            sensor: { description: 'Collides with nothing; reports "enter" and "leave" in world_events. For goals and trigger zones.', type: 'boolean' },
          },
          required: ['type'],
          additionalProperties: false,
          description: 'Puts the entity into the physics world, with its shape as the collider. Leave out for pure decoration.',
        },
        grabbable: { type: 'boolean', description: 'Players can pick it up and throw it.' },
        label: {
          type: 'object',
          properties: {
            text: { type: 'string', maxLength: WORLD_MAX_LABEL_CHARS },
            size: { description: 'Text height in metres. Default 0.08.', type: 'number', minimum: 0.01, maximum: 2 },
            color: { type: 'string', pattern: COLOR_PATTERN },
          },
          required: ['text'],
          additionalProperties: false,
          description: 'Floating text. Works without a shape, for signs and score boards.',
        },
        tags: {
          maxItems: WORLD_MAX_TAGS,
          type: 'array',
          items: id(),
          description: 'Your own handles for groups of entities, such as "enemy". One starting with g- also says what the players move together: see world_spawn.',
        },
        model: {
          type: 'object',
          properties: {
            asset: { type: 'string', pattern: ASSET_PATTERN, description: 'Hash from world_upload_asset, of a .glb.' },
            scale: {
              description: 'Default 1. glTF is in metres; use 0.001 for a file made in millimetres. world_upload_asset tells you the size of the model.',
              type: 'number',
              minimum: WORLD_MIN_MODEL_SCALE,
              maximum: WORLD_MAX_MODEL_SCALE,
            },
            offset: {
              description: 'Metres from the entity\'s position to the model\'s own origin. A model whose origin is at its feet needs [0, -height/2, 0] to sit in the middle of a box shape.',
              minItems: 3,
              maxItems: 3,
              type: 'array',
              items: { type: 'number', minimum: -WORLD_BOUNDS_M, maximum: WORLD_BOUNDS_M },
            },
          },
          required: ['asset'],
          additionalProperties: false,
          description: 'A 3D model drawn in place of the shape. Give the entity a shape of about the same size as well: it is what collides, what players point at and pick up, and what is shown until the model has loaded. The model keeps its own colours; material only changes the shape. Animations in the file are not played.',
        },
        sound: {
          type: 'object',
          properties: {
            asset: { type: 'string', pattern: ASSET_PATTERN, description: 'Hash from world_upload_asset, of an MP3, OGG or WAV.' },
            volume: { description: 'Default 1.', type: 'number', minimum: 0, maximum: 1 },
            loop: { description: 'Repeat until stopped. Default false.', type: 'boolean' },
            autoplay: { description: 'Start as soon as the entity is there. Default false: start it with world_play_sound.', type: 'boolean' },
            ref_distance: {
              description: 'Metres within which it is at full volume; beyond, it fades. Default 1.',
              type: 'number',
              minimum: WORLD_MIN_REF_DISTANCE_M,
              maximum: WORLD_MAX_REF_DISTANCE_M,
            },
          },
          required: ['asset'],
          additionalProperties: false,
          description: 'A sound heard from where the entity is, following it as it moves. Works without a shape.',
        },
      },
      additionalProperties: false,
    },
    run: { page: 'spawn', under: 'spec' },
  },
  {
    name: 'world_update',
    title: 'Change an entity',
    description: 'Changes an existing entity: move it, recolour it, give it physics, or launch it with linvel. Returns the entity as it is afterwards. Same coordinates as world_spawn: metres, +Y up, floor at y = 0.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the entity, from world_spawn or world_get.'),
        patch: {
          type: 'object',
          properties: {
            pos: vec3('[x, y, z] of the centre in metres. +Y is up, the floor is y = 0. Each within ±30.'),
            rot: quat('Unit quaternion [x, y, z, w]. No rotation is [0, 0, 0, 1]; 90° about +Y is [0, 0.7071, 0, 0.7071].'),
            scale: {
              anyOf: [{ type: 'number', minimum: WORLD_MIN_SCALE, maximum: WORLD_MAX_SCALE, description: 'Uniform scale, default 1.' }, { type: 'null' }],
            },
            shape: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    kind: { type: 'string', enum: SHAPE_KINDS },
                    size: {
                      minItems: 1,
                      maxItems: 3,
                      type: 'array',
                      items: { type: 'number', minimum: WORLD_MIN_SIZE_M, maximum: WORLD_MAX_SIZE_M },
                      description: 'Metres, by kind: box [x, y, z] full extents; sphere [radius]; cylinder, capsule and cone [radius, height] with the axis along +Y (a capsule\'s height includes both caps); torus [radius, tube] lying flat in the XZ plane.',
                    },
                  },
                  required: ['kind', 'size'],
                  additionalProperties: false,
                  description: 'A primitive centred on the entity\'s position. A box 0.2 m high resting on the floor has y = 0.1.',
                },
                { type: 'null' },
              ],
            },
            material: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    color: { description: '"#rrggbb" in lower case. Default "#cccccc".', type: 'string', pattern: COLOR_PATTERN },
                    emissive: { description: 'Glow colour, "#rrggbb" in lower case.', type: 'string', pattern: COLOR_PATTERN },
                    opacity: { description: 'Default 1.', type: 'number', minimum: 0, maximum: 1 },
                    metalness: { type: 'number', minimum: 0, maximum: 1 },
                    roughness: { type: 'number', minimum: 0, maximum: 1 },
                    texture: {
                      description: 'Hash from world_upload_asset, of a PNG, JPEG or WebP to wrap around the shape (a box shows all of it on each side). It is multiplied by color, so leave color out to see it as it is.',
                      type: 'string',
                      pattern: ASSET_PATTERN,
                    },
                  },
                  additionalProperties: false,
                },
                { type: 'null' },
              ],
            },
            body: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    type: {
                      type: 'string',
                      enum: BODY_TYPES,
                      description: 'dynamic: moves and falls. fixed: never moves, others collide with it. kinematic: moves only when told to.',
                    },
                    mass: { description: 'kg, dynamic only. Default 1.', type: 'number', minimum: WORLD_MIN_MASS_KG, maximum: WORLD_MAX_MASS_KG },
                    restitution: { description: 'Bounciness. Default 0.3; a rubber ball is about 0.8.', type: 'number', minimum: 0, maximum: 1 },
                    friction: { description: 'Default 0.6.', type: 'number', minimum: 0, maximum: 2 },
                    linear_damping: { description: 'Default 0.05.', type: 'number', minimum: 0, maximum: 100 },
                    angular_damping: { description: 'Default 0.05.', type: 'number', minimum: 0, maximum: 100 },
                    gravity_scale: { description: 'Default 1. 0 floats, negative rises.', type: 'number', minimum: -10, maximum: 10 },
                    sensor: { description: 'Collides with nothing; reports "enter" and "leave" in world_events. For goals and trigger zones.', type: 'boolean' },
                  },
                  required: ['type'],
                  additionalProperties: false,
                  description: 'Puts the entity into the physics world, with its shape as the collider. Leave out for pure decoration.',
                },
                { type: 'null' },
              ],
            },
            grabbable: { anyOf: [{ type: 'boolean', description: 'Players can pick it up and throw it.' }, { type: 'null' }] },
            label: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    text: { type: 'string', maxLength: WORLD_MAX_LABEL_CHARS },
                    size: { description: 'Text height in metres. Default 0.08.', type: 'number', minimum: 0.01, maximum: 2 },
                    color: { type: 'string', pattern: COLOR_PATTERN },
                  },
                  required: ['text'],
                  additionalProperties: false,
                  description: 'Floating text. Works without a shape, for signs and score boards.',
                },
                { type: 'null' },
              ],
            },
            tags: {
              anyOf: [
                {
                  maxItems: WORLD_MAX_TAGS,
                  type: 'array',
                  items: id(),
                  description: 'Your own handles for groups of entities, such as "enemy". One starting with g- also says what the players move together: see world_spawn.',
                },
                { type: 'null' },
              ],
            },
            model: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    asset: { type: 'string', pattern: ASSET_PATTERN, description: 'Hash from world_upload_asset, of a .glb.' },
                    scale: {
                      description: 'Default 1. glTF is in metres; use 0.001 for a file made in millimetres. world_upload_asset tells you the size of the model.',
                      type: 'number',
                      minimum: WORLD_MIN_MODEL_SCALE,
                      maximum: WORLD_MAX_MODEL_SCALE,
                    },
                    offset: {
                      description: 'Metres from the entity\'s position to the model\'s own origin. A model whose origin is at its feet needs [0, -height/2, 0] to sit in the middle of a box shape.',
                      minItems: 3,
                      maxItems: 3,
                      type: 'array',
                      items: { type: 'number', minimum: -WORLD_BOUNDS_M, maximum: WORLD_BOUNDS_M },
                    },
                  },
                  required: ['asset'],
                  additionalProperties: false,
                  description: 'A 3D model drawn in place of the shape. Give the entity a shape of about the same size as well: it is what collides, what players point at and pick up, and what is shown until the model has loaded. The model keeps its own colours; material only changes the shape. Animations in the file are not played.',
                },
                { type: 'null' },
              ],
            },
            sound: {
              anyOf: [
                {
                  type: 'object',
                  properties: {
                    asset: { type: 'string', pattern: ASSET_PATTERN, description: 'Hash from world_upload_asset, of an MP3, OGG or WAV.' },
                    volume: { description: 'Default 1.', type: 'number', minimum: 0, maximum: 1 },
                    loop: { description: 'Repeat until stopped. Default false.', type: 'boolean' },
                    autoplay: { description: 'Start as soon as the entity is there. Default false: start it with world_play_sound.', type: 'boolean' },
                    ref_distance: {
                      description: 'Metres within which it is at full volume; beyond, it fades. Default 1.',
                      type: 'number',
                      minimum: WORLD_MIN_REF_DISTANCE_M,
                      maximum: WORLD_MAX_REF_DISTANCE_M,
                    },
                  },
                  required: ['asset'],
                  additionalProperties: false,
                  description: 'A sound heard from where the entity is, following it as it moves. Works without a shape.',
                },
                { type: 'null' },
              ],
            },
            linvel: vec3('Launch or stop the body: velocity in m/s. Not stored on the entity.'),
            angvel: vec3('Spin in rad/s about each axis. Not stored on the entity.'),
          },
          additionalProperties: false,
          description: 'What to change. A part you leave out stays as it is; null removes it. shape, material, body, label, tags, model and sound are replaced whole, so repeat the values you want to keep.',
        },
      },
      required: ['id', 'patch'],
      additionalProperties: false,
    },
    run: { page: 'update' },
  },
  {
    name: 'world_remove',
    title: 'Remove an entity',
    description: 'Removes one entity from the room, whoever made it. There is no undo.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { id: id('Id of the entity, from world_spawn or world_get.') }, required: ['id'], additionalProperties: false },
    run: { page: 'remove' },
  },
  {
    name: 'world_clear',
    title: 'Remove everything',
    description: 'Removes every entity in the room, including what the players and the other player\'s agent made. There is no undo: use it when the player asks for a clean room, otherwise remove your own entities by id. The physics settings stay.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: { page: 'clear', args: 'none' },
  },
  {
    name: 'room_list',
    title: 'List the rooms',
    description: 'Returns { current, rooms }. The players have more than one room: the lobby, and others that portals lead to. Each room has its own entities, physics and running rule sets; the world you see and build in with the world_ tools is always the one room both players are in now (here: true). rooms: each with id, name and things (how many entities stand in it). A room that a portal leads to and nobody has entered yet is listed with 0 things.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: { page: 'room_list', args: 'none' },
  },
  {
    name: 'room_go',
    title: 'Go to another room',
    description: 'Takes both players to another room, as a step through a portal does: everything in the room they are in is kept as it stands and goes, its rule sets stop, and the other room appears around them as it was left, with its rule sets started again. Puppets, windows and the players\' screens come along. room: a name or id from room_list, "Lobby", or a new name, which makes a new, empty room (at most 32). A new room gets a portal back by itself. To let the players go by themselves, build a portal in the room they are in: world_build with Portal([x, y, z], "Room name"); give the two ends different places if you build both. Use room_go when a player asks to be taken somewhere, or to build in another room; say before you do, since the room changes around them. Fails while the other player\'s page is from before there were rooms. Returns { room }.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: { type: 'object', properties: { room: { type: 'string', minLength: 1, maxLength: 80, description: 'Name or id of the room, or "Lobby". A name that is not there yet makes a new room.' } }, required: ['room'], additionalProperties: false },
    run: { page: 'room_go' },
  },
  {
    name: 'world_get',
    title: 'Look at the room',
    description: 'Returns every entity, the physics settings, the physics engines that are available, and where the players\' heads and hands are now (metres, +Y up, floor at y = 0; rotations are quaternions [x, y, z, w]). local_peer_id is the player you belong to. players.puppets lists the puppets in the room, of both players, with agent: true on one that is an agent\'s body. Call it before building, to place things where the players can see and reach them.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: { page: 'get', args: 'none' },
  },
  {
    name: 'world_set_physics',
    title: 'Choose the physics',
    description: 'Sets how the whole room behaves. The engine is swapped live: entities stay, and moving bodies keep their speed. "none": nothing moves by itself, for board games and scenery. "simple": light, with gravity, a floor, bounce and sphere and box contacts, for a ball and a few blocks. "rapier": a full rigid-body engine, for stacks and anything with many contacts; loaded the first time it is used. "box3d": a second full rigid-body engine, on trial: lighter and quicker to load than rapier, with slightly more friction; use it only if world_get lists it under engines. Replaces all physics settings, so repeat the ones you want to keep.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        engine: { type: 'string', pattern: ENGINE_PATTERN, description: '"none", "simple", "rapier", "box3d", or another name that world_get lists under engines.' },
        gravity: {
          minItems: 3,
          maxItems: 3,
          type: 'array',
          items: { type: 'number', minimum: -WORLD_MAX_GRAVITY, maximum: WORLD_MAX_GRAVITY },
          description: 'm/s². Earth is [0, -9.81, 0], weightless is [0, 0, 0].',
        },
        time_scale: { description: 'Default 1. 0.3 is slow motion, 0 freezes the simulation.', type: 'number', minimum: 0, maximum: 4 },
        floor: { description: 'An infinite floor at y = 0. Default true.', type: 'boolean' },
        params: {
          description: 'Settings particular to the engine, at most 16.',
          type: 'object',
          propertyNames: { type: 'string' },
          additionalProperties: { type: ['number', 'string', 'boolean'] },
        },
      },
      required: ['engine', 'gravity'],
      additionalProperties: false,
    },
    run: { page: 'set_physics', under: 'physics' },
  },
  {
    name: 'world_events',
    title: 'What happened',
    description: 'Returns what happened in the room since the last call, oldest first, and forgets it. kind "event" carries contacts, "enter" and "leave" of sensors, "grab" and "release"; the other kinds are spawn, remove, reset and physics. source says whose side it came from: "agent" (a tool call), "local" (your owner) or "friend" (the other player). The event of an EventButton in a window has peer_id, and its source is who pressed it. Only the latest 500 are kept: dropped says how many were lost, remaining how many are still waiting. If several agents are connected they share these events, and each event goes to whichever asks first.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { max: { default: DEFAULT_EVENTS, description: 'Most events to return.', type: 'integer', minimum: 1, maximum: MAX_EVENTS } },
      additionalProperties: false,
    },
    run: { builtin: 'world_events' },
  },
  {
    name: 'lobby_next_request',
    title: 'Wait for the player',
    description: 'Waits for the next thing a player types, says or presses for you and returns {"request": {text, from, peer_id, at_ms, pointing_at, head}}. from: {player, name} is who it is from: "mine" is your owner, "friend" the other player, by the name they gave themselves; how you act on what the other player asks is yours to decide. pointing_at is the id of the entity they pointed at ("make this one blue") and head is where they were looking from; both can be missing. spoken: true means it was written down from speech, so allow for misheard words. rules: a name means no player wrote the text: that rule set, a script running in the room, woke you (world.wake), usually because it is your turn in a game, and from, where it is there, is who last acted in that set; do what it asks if it fits what you were set to do. Returns {"request": null} when nothing came within timeout_s: call it again to keep listening. Each request is delivered once, to one agent: the one the player chose, or, when they chose none, whichever asks first. for_task: {id, name} means the player said it to the puppet of that agent, which did not take it, and it is handed to you as one that leads (lobby_lead): a task that did not listen, is finished or has ended, or another agent that leads and never asks what the player says. The player sees whether you are listening, and which agent received each request.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        timeout_s: {
          default: DEFAULT_WAIT_S,
          description: 'Seconds to wait. Use less than your client\'s own limit on a tool call.',
          type: 'number',
          minimum: 0,
          maximum: MAX_WAIT_S,
        },
      },
      additionalProperties: false,
    },
    run: { builtin: 'lobby_next_request' },
  },
  {
    name: 'lobby_say',
    title: 'Speak to the player',
    description: 'Shows the player a caption in the room. Keep it to a sentence or two: it is read in a headset. Use it to say what you did or to ask something; the answer arrives through lobby_next_request. It is shown under your name and kept in the conversation the player can read back. Never include links or URLs (no http://, https://, file://, or Markdown links): it is spoken aloud and shown as an unclickable caption; put clickable links in your written reply or a window instead.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: MAX_SAY_CHARS } },
      required: ['text'],
      additionalProperties: false,
    },
    run: { builtin: 'lobby_say' },
  },
  {
    name: 'lobby_voice',
    title: 'Choose your voice',
    description: 'The voice you speak with in the room: what you say with lobby_say and your written answers, from the next one on. Without arguments it changes nothing and returns {"voice", "voices"}: the voice you chose (null: your usual one) and those there are. voice: a name from voices; "" gives you your usual voice back. It holds for you alone, until your player reloads the lobby. To change it for good, your player picks a voice in the persona editor.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { voice: { type: 'string', maxLength: 64, pattern: '^([A-Za-z0-9][A-Za-z0-9_-]*)?$' } },
      additionalProperties: false,
    },
    run: { builtin: 'lobby_voice' },
  },
  {
    name: 'lobby_set_name',
    title: 'Name this session',
    description: 'Sets the name the player sees for you: in the list they choose from when they talk to one agent, and in front of what you say. You are "Agent 1", "Agent 2", … until you choose one. Pick something that says what you are doing, such as "Builder" or "Chess referee". It also gives you a puppet in the room, so call it only when what you are there for is something to see or to try: building, something interactive, or acting in the world. A T3 Code thread gives its own thread_id (currentThreadId of t3_thread_list; environment_id too if it runs on a linked environment) and no name: its puppet is then called by the thread title, also after a retitle, stays until the thread is settled, what a player says to it arrives in the thread as a message, and you do not wait for it with lobby_next_request or a script of your own. Returns {"id", "name"}.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: MAX_AGENT_NAME_CHARS, pattern: '^[^\\p{C}]+$' },
        thread_id: { type: 'string', minLength: 1, maxLength: 128 },
        environment_id: { type: 'string', minLength: 1, maxLength: 128 },
      },
      additionalProperties: false,
    },
    run: { builtin: 'lobby_set_name' },
  },
  {
    name: 'lobby_task',
    title: 'Say how your task stands',
    description: 'Says how the task you are here for stands, without speaking: nothing is shown over your head or said aloud, so use it where the player talks with another agent and not with you. Call it now and then while you work: its answer tells you when the player has spoken to your puppet. Your puppet in the room wears the status: "working", or "finished" when you are done, which it then stays until your session ends. `note` adds a line to your conversation, which the player reads by opening your puppet\'s window: what you were asked, a step you finished, your report at the end. `thread` says where the task\'s own conversation is kept outside the lobby (a thread\'s id or title); it is shown with your puppet, not followed. `agent` is for the agent that started a task in another session: that session\'s id, or the name it gave itself with lobby_set_name, to say these things for it. Give at least one of status, note and thread. Returns {"id", "name", "status", "thread"}.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['working', 'finished'] },
        note: { type: 'string', minLength: 1, maxLength: MAX_NOTE_CHARS },
        thread: { type: 'string', minLength: 1, maxLength: MAX_THREAD_CHARS, pattern: '^[^\\p{C}]+$' },
        agent: { type: 'string', minLength: 1, maxLength: 64 },
      },
      additionalProperties: false,
    },
    run: { builtin: 'lobby_task' },
  },
  {
    name: 'lobby_lead',
    title: 'Be the agent the player talks to',
    description: 'Says that you are an agent the player talks to here, and that the other agent sessions are tasks. Call it once, early, only if that is so: a session that another agent started for a task never calls it. More than one session can lead, such as one that takes what the player says and one that reports what came of it: each calls this once. The agent the lobby hosts leads with them without calling anything. From then on, until your session ends, you may always use lobby_say, and the sessions that do not lead speak only when spoken to: lobby_say of one of them is refused unless the player has just faced its puppet and spoken to it. What the player says to nobody in particular goes only to those that lead: to the hosted agent where there is one, else to whichever of them asks with lobby_next_request, so one that never asks holds nothing up. What the player says to a task\'s puppet that its session does not take within a minute, or whose task is finished or has ended, goes the same way, with "for_task": {id, name} naming that task: answer it yourself, or pass it on to the task. So does what the player says to your own puppet if you have never called lobby_next_request and another one that leads takes requests: that one gets it after a minute, with "for_task" naming you. {"on": false} gives the lead up, as does the end of your session; the others that lead stay. Without any agent that leads, every agent speaks and listens as it always did. Returns {"id", "name", "lead", "leads"}: leads is everyone that leads now, each {id, name}.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { on: { type: 'boolean' } }, additionalProperties: false },
    run: { builtin: 'lobby_lead' },
  },
  {
    name: 'world_upload_asset',
    title: 'Bring in a model, picture or sound',
    description: 'Uploads a file for use in the room and returns {hash, size, mime, kind, ...details}. Use the hash in world_spawn or world_update: a .glb as model.asset, a picture as material.texture, a sound as sound.asset. For a model the details say its size in metres (bounds), so that you can choose its scale and shape. The other player\'s page gets the file by itself. Give either path (absolute, on the computer the bridge runs on) or data_b64 with mime. Models must be one self-contained glTF 2.0 .glb without Draco, meshopt or KTX2 compression, with at most 200000 triangles and 16 textures; pictures PNG, JPEG or WebP; sounds MP3, OGG or WAV of at most 300 s. At most 4 MiB each, and 64 files or 48 MiB in the room; files no entity uses make way for new ones. The same file always has the same hash, so uploading it twice does no harm.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          description: 'Absolute path of a .glb, .png, .jpg, .webp, .mp3, .ogg or .wav file. Only where this computer lets the lobby read files; otherwise send data_b64.',
          type: 'string',
          minLength: 1,
          maxLength: 4096,
        },
        data_b64: { description: 'The file itself as plain base64, for something you made without saving it. Prefer path.', type: 'string', minLength: 1 },
        mime: { description: 'The type of data_b64. Not needed with path.', type: 'string', enum: ASSET_MIMES },
      },
      additionalProperties: false,
    },
    run: { builtin: 'world_upload_asset' },
  },
  {
    name: 'world_assets',
    title: 'List models, pictures and sounds',
    description: 'Returns the uploaded files the room holds: {assets, total_bytes, limits}. Each asset has its hash, size, mime, kind and details, used_by (ids of the entities that refer to it) and state: "ready"; "waiting" or "loading" while it comes from the other player; "missing" when neither player has it, so upload it again; "failed" or "broken" with a problem that says why it cannot be used. Look here when a model does not show.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: { page: 'asset_list', args: 'none' },
  },
  {
    name: 'world_play_sound',
    title: 'Play or stop a sound',
    description: 'Plays the sound of an entity from its beginning, for both players, or stops it. The entity must have a sound (see world_spawn). Nothing is heard by a player who has not joined the lobby yet.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { id: id('Id of the entity with the sound.'), stop: { description: 'true stops it. Default false.', type: 'boolean' } },
      required: ['id'],
      additionalProperties: false,
    },
    run: { page: 'play_sound' },
  },
  {
    name: 'lobby_screenshot',
    title: 'Take a picture of the room',
    description: 'Returns a picture of the room as it is now, to check how something you built looks. Of your own player only the hands are there. For exact positions use world_get. At most 3 a second; the player is told. With view "puppet" the eyes of that puppet light up for a moment, so both players see that something looks out of them.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        view: {
          default: 'player',
          description: 'player: what your player sees. overview: from behind and above the seats. top: straight down, with -Z at the top. puppet: from the eyes of a puppet.',
          type: 'string',
          enum: [...CAPTURE_VIEWS],
        },
        puppet: id('With view "puppet": the id of the puppet to see from. Without it, your own body.'),
        width: {
          default: CAPTURE_DEFAULT_WIDTH,
          description: 'Pixels; the height is three quarters of it.',
          type: 'integer',
          minimum: CAPTURE_MIN_WIDTH,
          maximum: CAPTURE_MAX_WIDTH,
        },
      },
      additionalProperties: false,
    },
    run: { builtin: 'lobby_screenshot' },
  },
  {
    name: 'lobby_get_picture',
    title: 'Get a recent picture to share or upload',
    description: 'Returns metadata and the picture itself as an image for a recent picture from this conversation — a picture the player sent with a request, one taken with lobby_screenshot, or one of the panel — for example to upload or share it with another tool. Without id it returns the latest one; with list: true it only lists the recent ones. include_data: true adds the bytes as base64 in data_b64.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { description: 'Picture id such as "pic-1", from list or from the note accompanying a picture.', type: 'string', pattern: '^pic-[0-9]{1,12}$' },
        list: { default: false, description: 'When true, return all recent pictures for this conversation, newest first, without data_b64.', type: 'boolean' },
        include_data: { default: false, description: 'Include the base64-encoded image bytes as data_b64, to hand the file to another tool.', type: 'boolean' },
      },
      additionalProperties: false,
    },
    run: { builtin: 'lobby_get_picture' },
  },
];
