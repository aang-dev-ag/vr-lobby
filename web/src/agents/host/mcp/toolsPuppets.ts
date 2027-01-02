/** The puppets (`toolsWorld.ts` says how these are written; help_read "puppets" holds the rest). */
import { ACTOR_SPEED, CATCH_MAX_ENTITIES, HANDS, THROW_SPEED } from '../../../world/puppets/puppets.ts';
import { SENSE_MAX, SENSE_RADIUS_M } from '../../../world/puppets/senses.ts';
import { CHANGES, LOOKS, PLAYERS, TAKES_AWAY, choice, flag, id, list, number, object, point, text } from './schema.ts';
import type { RoomTool } from './schema.ts';

/** Which puppet; its own body where none is named, as help_read and the room's manual say. */
/** One's own body where none is named: the instructions say so once. */
const puppet = id();
const hand = choice(HANDS);
const speed = { ...number('m/s', ACTOR_SPEED.min, ACTOR_SPEED.max), default: ACTOR_SPEED.default };
const TARGET = { at: point(), entity: id(), player: choice(PLAYERS) };

export const PUPPET_TOOLS: readonly RoomTool[] = [
  {
    name: 'puppet_list',
    title: 'The puppets in the room',
    description: 'Your player\'s puppets, with place, state, voice and what each holds, and yours: the id of your own body. More: help_read "puppets".',
    annotations: LOOKS,
    inputSchema: object({}),
    run: { page: 'puppet_list', caller: 'body' },
  },
  {
    name: 'puppet_spawn',
    title: 'Add a puppet',
    description: 'Adds a puppet besides your own: a floating head with two hands that you move and see from.',
    annotations: CHANGES,
    inputSchema: object({ id: id(), name: text('Shown over its head'), pos: point('[x, y, z] of its eyes'), look_at: point(), color: { ...text('"#rrggbb"'), pattern: '^#[0-9a-fA-F]{6}$' } }, ['pos']),
    run: { page: 'puppet_spawn' },
  },
  {
    name: 'puppet_remove',
    title: 'Remove a puppet',
    description: 'Takes a puppet out of the room. An agent without its body can do nothing until the player calls it back.',
    annotations: TAKES_AWAY,
    inputSchema: object({ id: id() }, ['id']),
    run: { page: 'puppet_remove', moves: true },
  },
  {
    name: 'puppet_move_to',
    title: 'Move a puppet',
    description: 'Glides a puppet there and answers when it has arrived. Stay a metre from players and out of the line to their screens.',
    annotations: CHANGES,
    inputSchema: object({ id: puppet, pos: point('[x, y, z] of its eyes; a standing player\'s are 1.6 up'), speed }, ['pos']),
    run: { page: 'puppet_move', caller: 'body', timeout: 'move', moves: true },
  },
  {
    name: 'puppet_look_at',
    title: 'Turn a puppet\'s head',
    description: 'Turns its head to exactly one of at, entity and player.',
    annotations: CHANGES,
    inputSchema: object({ id: puppet, ...TARGET }),
    run: { page: 'puppet_look', caller: 'body', oneOf: ['at', 'entity', 'player'], moves: true },
  },
  {
    name: 'puppet_sense',
    title: 'What a puppet perceives',
    description: 'What is around a puppet, how far, in which direction and how it moves: cheaper and more exact than a picture.',
    annotations: LOOKS,
    inputSchema: object({
      id: puppet,
      radius: { ...number('Metres', 0.1, SENSE_RADIUS_M.max), default: SENSE_RADIUS_M.default },
      tag: id('Only things with it'),
      max: { type: 'integer', minimum: 1, maximum: SENSE_MAX.max, default: SENSE_MAX.default },
    }),
    run: { page: 'puppet_sense', caller: 'body' },
  },
  {
    name: 'puppet_grab',
    title: 'Take something into a puppet\'s hand',
    description: 'Goes to a grabbable entity and takes it, or says why not.',
    annotations: CHANGES,
    inputSchema: object({ id: puppet, entity: id(), hand }, ['entity']),
    run: { page: 'puppet_grab', caller: 'body', timeout: 'move', moves: true },
  },
  {
    name: 'puppet_release',
    title: 'Let go of what a puppet holds',
    description: 'Lets go of what a hand holds: it falls, or with at is put down there.',
    annotations: CHANGES,
    inputSchema: object({ id: puppet, hand, at: point() }),
    run: { page: 'puppet_release', caller: 'body', timeout: 'move', moves: true },
  },
  {
    name: 'puppet_throw',
    title: 'Throw what a puppet holds',
    description: 'Throws what a hand holds to come down at exactly one of at, entity and player. Gentle without speed; warn a player first.',
    annotations: CHANGES,
    inputSchema: object({ id: puppet, hand, ...TARGET, speed: number('m/s', 0, THROW_SPEED.max) }),
    run: { page: 'puppet_throw', caller: 'body', oneOf: ['at', 'entity', 'player'], moves: true },
  },
  {
    name: 'puppet_reach',
    title: 'Hold a puppet\'s hand out',
    description: 'Holds a hand out to a point, with what it holds: to point, show or offer. at: null takes it back.',
    annotations: CHANGES,
    inputSchema: object({ id: puppet, hand, at: { type: ['array', 'null'], items: { type: 'number' } } }, ['at']),
    run: { page: 'puppet_reach', caller: 'body', moves: true },
  },
  {
    name: 'puppet_catch',
    title: 'Tell a puppet what to catch',
    description: 'A standing order until stop: true: it catches these by itself when they fly within reach; with move: true it also runs for them.',
    annotations: CHANGES,
    inputSchema: object({
      id: puppet,
      entities: { ...list({ type: 'string' }), maxItems: CATCH_MAX_ENTITIES },
      tag: id('All with this tag'),
      hand,
      move: flag(),
      speed,
      stop: flag(),
    }),
    run: { page: 'puppet_catch', caller: 'body', moves: true },
  },
];
