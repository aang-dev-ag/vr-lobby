import { createLibrary, defineComponent, isElementNode, type ElementNode } from '@openuidev/lang-core';
import { z } from 'zod/v4';
import type { Vec3Tuple } from '../../protocol/packets.ts';
import { promptFor } from '../../ui/openui/prompt.ts';
import { Program, ProgramError } from '../../ui/openui/program.ts';
import type { Thing } from './build.ts';
import * as make from './builders.ts';

/**
 * The prototypes as an agent writes them: the same language as the windows, with things that stand in the
 * room instead of elements on a window. Arguments are by position, so only append.
 */

const at = z.array(z.number()).describe('[x, y, z] in metres of the point it stands on');
const color = z.string().optional().describe('"#rrggbb"');
const define = (name: string, description: string, props: z.ZodObject) => defineComponent({ name, description, props, component: null });

export const sceneLibrary = createLibrary({
  root: 'Scene',
  components: [
    define('Scene', 'What to put into the room', z.object({ things: z.array(z.any()), set: z.string().optional().describe('a name, when the things make one set that the players move as a whole') })),
    define('Table', 'A table 0.75 m high that stays put', z.object({ at, width: z.number().optional(), color })),
    define('Ball', 'A bouncy ball to throw', z.object({ at, color, radius: z.number().optional() })),
    define('Block', 'A cube to pick up', z.object({ at, color, size: z.number().optional() })),
    define('Tower', 'Cubes stacked up, to knock over or take apart', z.object({ at, blocks: z.number().optional(), color })),
    define('Dominoes', 'A row from left to right that falls when the first is pushed', z.object({ at, count: z.number().optional(), color })),
    define('Pins', 'Skittles in a triangle, to bowl at', z.object({ at, rows: z.number().optional(), color })),
    define('Lamp', 'A small glowing lamp', z.object({ at, color })),
    define('Sign', 'A post with words above it', z.object({ at, text: z.string(), color })),
    define('Portal', 'A ring the players step through into another room, which has things, physics and games of its own', z.object({ at, to: z.string().describe('the name of the room it leads to, or "Lobby"; a new name makes a new, empty room'), color })),
    define('Photo', 'A picture in a frame, hung in the air', z.object({ at, picture: z.string().describe('the hash of an image the room holds (asset_list)'), aspect: z.number().optional().describe('its width over its height'), width: z.number().optional().describe('metres, default 0.4'), caption: z.string().optional(), color, yaw: z.number().optional().describe('degrees it is turned; 0 faces the players') })),
    define('AudioZone', 'A standing region that changes volume and sound profile for anyone inside it', z.object({
      at,
      profile: z.string().optional().describe('normal, muffled, reverb, cathedral, underwater, echo, radio, bright, or shorthands quiet / mute'),
      gain: z.number().optional().describe('0 mutes, 1 normal, up to 2'),
      radius: z.number().optional().describe('metres, default 1.2 (half-width for box)'),
      height: z.number().optional().describe('metres, default 2.4'),
      label: z.string().optional(),
      color,
      shape: z.string().optional().describe('cylinder (default), box, or sphere'),
      priority: z.number().optional().describe('higher wins on overlap'),
      targets: z.array(z.string()).optional().describe('all (default), voice, agents, screens, or world'),
      muteMic: z.boolean().optional().describe('true mutes the player\'s outgoing mic to others while inside'),
    })),
  ],
});

const INTRO = `You put ready-made objects into a VR room, written in openui-lang: \`root = Scene([...])\`. They are ordinary entities with physics that both players can pick up; world_get shows them, world_update and world_remove change them.`;

const RULES = [
  'Metres, +Y up, the floor at y = 0. The players stand near x = -0.6 and x = 0.6, z = 1.9, facing -Z towards the screens at z = -0.4.',
  'A game table usually stands in front of them (top at y = 0.92, z = 0.85 to 1.55, x = -1.15 to 1.15) and things pass through it. Put a table of your own beyond it, at z = 0.35, and what needs floor to a side, past x = -1.6 or 1.6.',
  'A thing is named by its statement. Building a name that exists replaces that thing, which sets it up anew.',
  'The players move what is built by a gizmo, never its parts or pieces. Things that belong together (a game, a lane, a set table) need a set name, `Scene([...], "bowling")`, for one gizmo over all of them. Without it each thing has its own: use that only for things to be moved apart, in calls of their own.',
  'To stand something on a table, give it the table\'s x and z and y = 0.75.',
  'A Portal leads to another room: the whole room changes around both players when one of them steps through, and the new room gets a portal back by itself. What you build is in the room the players are in now; room_list says which, room_go takes them to another.',
  'An AudioZone changes what a player hears while standing inside it (volume/gain including 0 to mute, plus a profile like muffled, reverb, cathedral, underwater, echo, radio, bright, or shorthands quiet/mute). Players can also switch its effect off locally from its gizmo.',
];

const EXAMPLES = [
  `root = Scene([table, ball, tower], "play-table")
table = Table([0, 0, 0.35])
ball = Ball([-0.25, 0.75, 0.35], "#22c55e")
tower = Tower([0.2, 0.75, 0.35], 5)`,
  `root = Scene([pins, ball, sign], "bowling")
pins = Pins([-3, 0, 2.1], 4)
ball = Ball([-1.5, 0, 2.1], "#a855f7", 0.09)
sign = Sign([-3, 0, 1.2], "Bowling")`,
  `root = Scene([quiet], "quiet-zone")
quiet = AudioZone([2.5, 0, 1.5], "quiet", 0.15, 1.2, 2.4, "Quiet Zone")`,
];

export const SCENE_EXAMPLES: readonly string[] = EXAMPLES;

export const scenePrompt = (): string => promptFor(sceneLibrary, INTRO, RULES, EXAMPLES);

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function position(v: unknown, who: string): Vec3Tuple {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new ProgramError(`${who}: \`at\` is [x, y, z] in metres`);
  }
  return [v[0] as number, v[1] as number, v[2] as number];
}

function specs(node: ElementNode): Thing['specs'] {
  const p = node.props;
  const where = position(p.at, node.typeName);
  switch (node.typeName) {
    case 'Table':
      return make.table(where, num(p.width), str(p.color));
    case 'Ball':
      return make.ball(where, str(p.color), num(p.radius));
    case 'Block':
      return make.block(where, str(p.color), num(p.size));
    case 'Tower':
      return make.tower(where, num(p.blocks), str(p.color));
    case 'Dominoes':
      return make.dominoes(where, num(p.count), str(p.color));
    case 'Pins':
      return make.pins(where, num(p.rows), str(p.color));
    case 'Lamp':
      return make.lamp(where, str(p.color));
    case 'Sign':
      return make.sign(where, str(p.text) ?? '', str(p.color));
    case 'Photo':
      return make.photo(where, str(p.picture) ?? '', num(p.aspect), num(p.width), str(p.caption), str(p.color), num(p.yaw));
    case 'Portal': {
      const made = make.portal(where, str(p.to) ?? '', str(p.color));
      if (!made) throw new ProgramError('Portal: `to` is the name of a room, with a letter or a digit in it');
      return made;
    }
    case 'AudioZone': {
      const targets = Array.isArray(p.targets) ? p.targets.filter((t): t is string => typeof t === 'string') : undefined;
      return make.audioZone(where, str(p.profile), num(p.gain), num(p.radius), num(p.height), str(p.label), str(p.color), str(p.shape), num(p.priority), targets, typeof p.muteMic === 'boolean' ? p.muteMic : undefined);
    }
    default:
      throw new ProgramError(`${node.typeName} cannot be put into the room`);
  }
}

const MAX_THINGS = 40;

/** What a program asks to be built. Throws a `ProgramError` for one that asks for nothing that can be. */
export function readScene(source: string): { things: Thing[]; set?: string; problems: string[] } {
  const program = new Program({ library: sceneLibrary, root: 'Scene' });
  try {
    const { root, problems } = program.load(source);
    const listed = root && Array.isArray(root.props.things) ? root.props.things : [];
    const nodes = listed.filter(isElementNode);
    if (nodes.length === 0) throw new ProgramError(`there is nothing to build${problems.length > 0 ? `: ${problems.join('; ')}` : ''}`);
    if (nodes.length > MAX_THINGS) throw new ProgramError(`at most ${MAX_THINGS} things at a time`);
    const things = nodes.map((node) => ({
      // Its statement's name; one written in place has `root.1` or the like.
      name: node.statementId && node.statementId !== 'root' ? node.statementId : node.typeName,
      specs: specs(node),
    }));
    const set = str(root!.props.set);
    return { things, ...(set ? { set } : {}), problems };
  } finally {
    program.dispose();
  }
}
