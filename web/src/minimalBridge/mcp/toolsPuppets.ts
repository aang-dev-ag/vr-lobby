/**
 * The puppets. Their names, descriptions and argument schemas, and how each is carried out (`run`).
 * The descriptions are the whole reference an agent is sure to see. Limits and choices come from
 * where the page enforces them.
 */
import { MAX_VOLUME } from '../../ui/soundOptions.ts';
import { ACTOR_SPEED, CATCH_MAX_ENTITIES, HANDS, THROW_SPEED } from '../../world/actors.ts';
import { SENSE_MAX, SENSE_RADIUS_M } from '../../world/senses.ts';
import { WORLD_MAX_ACTOR_NAME_CHARS } from '../../world/types.ts';
import { PLAYERS, id, vec3 } from './schema.ts';
import type { RoomTool } from './schema.ts';

export const PUPPET_TOOLS: readonly RoomTool[] = [
  {
    name: 'puppet_list',
    title: 'The puppets in the room',
    description: 'Returns { puppets, yours }. puppets: those of your player, each with id, name, pos (its eyes, metres), rot (a quaternion; it looks along its -Z), state, speaking, voice, holding (what is in its left and right hand, where one is full) and, on an agent\'s body, agent: true. yours: the id of your own body, which the room makes for you when you join and takes away when you leave; null only for a moment after joining, or where there are too many puppets. Without your own body you can do nothing in the room: every tool but lobby_set_name is refused. What you say shows over its head and is heard from there, and the player talks to you by facing it. speaking is true from when what its agent said is taken to be spoken until its last sound is over, the gaps between sentences included; voice says more: "silent", "queued" (it has not begun: the voice is being made, or it waits its turn), "speaking" or "paused" (a player holds it). state does not say it: a body is "idle" again while its answer is still spoken. The friend\'s puppets are in world_get, under players.puppets, with the same two fields. Another agent\'s body (agent: true, not yours) you move, turn or use the hands of only with your player\'s yes: they are asked when you first try.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: { page: 'puppet_list', caller: 'body' },
  },
  {
    name: 'puppet_spawn',
    title: 'Add a puppet',
    description: 'Puts a puppet in the room: a small floating head with two hands that both players see, which you move and see from. It is not an entity: nothing collides with it, and world_update does not reach it. It stays until it is removed, also after you leave, so remove those you no longer need. At most 32 for one player. Returns { puppet }.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Your own name for it. Default: p1, p2, …'),
        name: { description: 'Shown over its head. Default: its id.', type: 'string', minLength: 1, maxLength: WORLD_MAX_ACTOR_NAME_CHARS },
        pos: vec3('[x, y, z] of its eyes in metres. y is kept between 0.3 and 2.5.'),
        look_at: vec3('A point to face from the start. Default: towards -Z.'),
        color: { description: 'The colour of its shell, such as a team\'s: "#rrggbb". Default: grey.', type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
      },
      required: ['pos'],
      additionalProperties: false,
    },
    run: { page: 'puppet_spawn' },
  },
  {
    name: 'puppet_move_to',
    title: 'Move a puppet',
    description: 'Glides a puppet to where its eyes are to be, turned the way it goes; it passes through things. Answers when it is there, with { id, pos, arrived: true }; after 12 seconds on the way with arrived: false and eta_s; and with arrived: false if it was sent elsewhere meanwhile. Stay about a metre from a player, and out of the line between the players and their screens. Then puppet_look_at what you came for, and lobby_screenshot with view "puppet" to see it. For a puppet that has to react by itself, steer it from a script instead (rules_load: world.puppet).',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the puppet, from puppet_spawn or puppet_list. Without it, your own body, if the player gave you one.'),
        pos: vec3('[x, y, z] of its eyes in metres. y is kept between 0.3 and 2.5; a seated player\'s eyes are about 1.2 up, a standing one\'s 1.6.'),
        speed: {
          default: ACTOR_SPEED.default,
          description: 'Metres a second. Walking pace is about 1.',
          type: 'number',
          minimum: ACTOR_SPEED.min,
          maximum: ACTOR_SPEED.max,
        },
      },
      required: ['pos'],
      additionalProperties: false,
    },
    run: { page: 'puppet_move', caller: 'body', timeout: 'move', moves: true },
  },
  {
    name: 'puppet_look_at',
    title: 'Turn a puppet\'s head',
    description: 'Turns the head of a puppet towards one thing: a point (at), an entity (entity), or a player\'s head (player). Give exactly one. It turns within half a second; players read from it what is attended to. Returns { puppet }.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the puppet, from puppet_spawn or puppet_list. Without it, your own body, if the player gave you one.'),
        at: vec3('[x, y, z] in metres.'),
        entity: id('Id of an entity, from world_get.'),
        player: { description: 'mine: the player you belong to. friend: the other one.', type: 'string', enum: PLAYERS },
      },
      additionalProperties: false,
    },
    run: { page: 'puppet_look', caller: 'body', oneOf: ['at', 'entity', 'player'], moves: true },
  },
  {
    name: 'puppet_remove',
    title: 'Remove a puppet',
    description: 'Takes a puppet of your player\'s out of the room, also an agent\'s body: yours, or with your player\'s yes another agent\'s. Such a body stays away until the player calls it back with the Body button, or its agent connects anew, and until then that agent can do nothing in the room.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { id: id('Id of the puppet, from puppet_spawn or puppet_list.') },
      required: ['id'],
      additionalProperties: false,
    },
    run: { page: 'puppet_remove', moves: true },
  },
  {
    name: 'puppet_volume',
    title: 'How loud your own voice is',
    description: `How loud your voice is in the room, for both players: what you say with lobby_say and your written answers. Without volume it changes nothing. volume: 1 is as your voice is made, 0.5 half as loud, 2 twice as loud, 0 silent. It is kept, also after a reload, until you change it. Each player can still turn you down or mute you in your puppet's menu, which you cannot undo. Returns { volume }.`,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { volume: { type: 'number', minimum: 0, maximum: MAX_VOLUME } },
      additionalProperties: false,
    },
    run: { page: 'puppet_volume', caller: 'body' },
  },
  {
    name: 'puppet_grab',
    title: 'Take something into a puppet\'s hand',
    description: 'A puppet has two hands. This takes a grabbable entity into one: the puppet goes to it if it is more than about 0.6 m away, holds the hand out, and takes it, as a player would. Answers when it has it, with { id, hand, holding }; or says why not: the player holds it, the friend has it, it is not grabbable, both hands are full, or it took more than 12 seconds. What is held goes where the puppet goes, and rule sets hear a grab event with data.puppet. A player can take the thing out of its hand at any time.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the puppet, from puppet_spawn or puppet_list. Without it, your own body, if the player gave you one.'),
        entity: id('Id of the entity to take. It must have grabbable set.'),
        hand: { description: 'Default: a free one, the right first.', type: 'string', enum: [...HANDS] },
      },
      required: ['entity'],
      additionalProperties: false,
    },
    run: { page: 'puppet_grab', caller: 'body', timeout: 'move', moves: true },
  },
  {
    name: 'puppet_release',
    title: 'Let go of what a puppet holds',
    description: 'Without at: the hand opens where it is, and the thing falls from there. With at: the puppet puts it down at that point, going there first if it is out of reach, and lets go without a push; give the point where the middle of the thing is to be. Returns { id, hand, holding: null, released }.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the puppet, from puppet_spawn or puppet_list. Without it, your own body, if the player gave you one.'),
        hand: { description: 'Default: the one that holds something, the right first.', type: 'string', enum: [...HANDS] },
        at: vec3('[x, y, z] in metres to put it down at.'),
      },
      additionalProperties: false,
    },
    run: { page: 'puppet_release', caller: 'body', timeout: 'move', moves: true },
  },
  {
    name: 'puppet_throw',
    title: 'Throw what a puppet holds',
    description: 'Throws what a hand holds so that it comes down at one target: a point (at), an entity (entity), or a player\'s head (player). Give exactly one. The page works out the arc for the gravity of the room. Without speed it is thrown as gently as gets there; with more speed the arc is flatter. Returns { id, hand, released, velocity, reaches }; reaches is false when the target is further than 10 m/s carries, and it was thrown as far as it goes. Throw gently towards a player, and say so first.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the puppet, from puppet_spawn or puppet_list. Without it, your own body, if the player gave you one.'),
        hand: { description: 'Default: the one that holds something, the right first.', type: 'string', enum: [...HANDS] },
        at: vec3('[x, y, z] in metres.'),
        entity: id('Id of an entity, from world_get.'),
        player: { type: 'string', enum: PLAYERS },
        speed: { description: 'Metres a second as it leaves the hand.', type: 'number', exclusiveMinimum: 0, maximum: THROW_SPEED.max },
      },
      additionalProperties: false,
    },
    run: { page: 'puppet_throw', caller: 'body', oneOf: ['at', 'entity', 'player'], moves: true },
  },
  {
    name: 'puppet_reach',
    title: 'Hold a puppet\'s hand out',
    description: 'Holds a hand out to a point, as far as it reaches (0.7 m from its shoulders), and what it holds with it: to point at something for the players, to hold a thing up, or to offer it. It stays there, and goes along when the puppet moves, until at is null, which takes it back to its side. Hands touch nothing: they pass through things, and only puppet_grab takes hold. Returns { puppet } at once; the hand takes a moment to get there.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the puppet, from puppet_spawn or puppet_list. Without it, your own body, if the player gave you one.'),
        hand: { description: 'Default: right.', type: 'string', enum: [...HANDS] },
        at: { anyOf: [vec3(), { type: 'null' }], description: '[x, y, z] in metres, or null for back to its side.' },
      },
      required: ['at'],
      additionalProperties: false,
    },
    run: { page: 'puppet_reach', caller: 'body', moves: true },
  },
  {
    name: 'puppet_catch',
    title: 'Tell a puppet what to catch',
    description: 'A standing order: from now on the puppet catches these things by itself. When one of them flies within reach of a free hand (0.7 m from its shoulders), that hand goes to meet it and takes it; you are not asked, as you would be too slow. Give entities, a tag, or both. With move: true it also goes to where a thing comes down, if it gets there in time at speed; otherwise it stays where it is. It does not catch with full hands, out of anybody\'s hand, what lies or rolls slowly, or what bounces off the floor first. The order stays until stop: true. You hear of a catch only when you look: puppet_list shows holding. A rule script hears a grab event with data.caught. Returns { id, catches }.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the puppet, from puppet_spawn or puppet_list. Without it, your own body, if the player gave you one.'),
        entities: { description: 'Ids of the entities to catch.', maxItems: CATCH_MAX_ENTITIES, type: 'array', items: id() },
        tag: id('Catch every entity with this tag, also those made later.'),
        hand: { description: 'Only with this hand. Default: whichever free one gets there first.', type: 'string', enum: [...HANDS] },
        move: { default: false, description: 'It may leave its place to get under a thing.', type: 'boolean' },
        speed: {
          default: ACTOR_SPEED.default,
          description: 'How fast it may go for that, in metres a second.',
          type: 'number',
          minimum: ACTOR_SPEED.min,
          maximum: ACTOR_SPEED.max,
        },
        stop: { description: 'true: it catches nothing any more.', type: 'boolean' },
      },
      additionalProperties: false,
    },
    run: { page: 'puppet_catch', caller: 'body', moves: true },
  },
  {
    name: 'puppet_sense',
    title: 'What a puppet perceives',
    description: 'What is around a puppet, from where it stands: cheaper and more exact than a picture, and it knows how things move. Returns { id, pos, rot, facing, holding?, things, more, players, puppets }. Each of things, players and puppets has pos, dist (metres from its eyes) and bearing (degrees to the side of where it faces: 0 ahead, 90 to its right, -90 to its left, 180 behind). A thing also has in_reach (a hand gets to it from here: puppet_grab would not have to walk), grabbable, tags, held_by ({ player: "mine" | "friend" } or { puppet: id }), and while it moves vel and speed in metres a second. One that flies has nearest: { in_s, at, dist, in_reach }, where and when it comes closest to the puppet. things are the nearest first, without what the puppet holds; more counts those left out. facing is [x, z] on the floor. Takes a moment longer the first time, while it learns the speeds. In a rule script: world.puppet.sense(id, { radius, tag, max }).',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: id('Id of the puppet, from puppet_spawn or puppet_list. Without it, your own body, if the player gave you one.'),
        radius: {
          default: SENSE_RADIUS_M.default,
          description: 'How far it perceives, in metres from its eyes.',
          type: 'number',
          minimum: 0.1,
          maximum: SENSE_RADIUS_M.max,
        },
        tag: id('Only things with this tag.'),
        max: { default: SENSE_MAX.default, description: 'At most this many things.', type: 'integer', minimum: 1, maximum: SENSE_MAX.max },
      },
      additionalProperties: false,
    },
    run: { page: 'puppet_sense', caller: 'body' },
  },
];
