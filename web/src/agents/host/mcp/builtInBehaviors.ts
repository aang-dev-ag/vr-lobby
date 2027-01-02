/**
 * The behaviors that come with the lobby (docs/EMBODIED-AGENTS.md §5): rule scripts that an agent
 * loads by name, with what each is for and which variables it takes.
 */
export const BUILT_IN_BEHAVIORS: Record<string, { about: string; vars: Record<string, number | string | boolean>; script: string }> = {
  follow: {
    about: 'A puppet follows a player and stops a little way off, looking at them. vars: puppet (its id, required), player ("mine" or "friend"), distance to keep in metres, speed in metres a second.',
    vars: { puppet: '', player: 'mine', distance: 1.2, speed: 1.5 },
    script: `const { puppet, player, distance, speed } = world.vars;
if (!puppet) throw new Error('give vars.puppet: the id of the puppet that is to follow');
let busy = false;
world.on('tick', async () => {
  if (busy) return;
  busy = true;
  try {
    const seen = await world.puppet.sense(puppet, { max: 1 });
    const who = seen.players.find((p) => p.player === player);
    if (!who) return;
    const dx = who.pos[0] - seen.pos[0];
    const dz = who.pos[2] - seen.pos[2];
    const away = Math.hypot(dx, dz);
    // Near enough: it stands and looks, and does not shuffle after every step of theirs.
    if (away <= distance + 0.2) {
      if (Math.abs(who.bearing) > 10) world.puppet.look(puppet, who.pos);
      return;
    }
    const part = (away - distance) / away;
    world.puppet.move(puppet, [seen.pos[0] + dx * part, seen.pos[1], seen.pos[2] + dz * part], speed);
  } finally {
    busy = false;
  }
});
`,
  },
  keeper: {
    about: 'A puppet guards a line: it stays where it stood, steps sideways to where a thing with the tag will pass, and catches it. vars: puppet (its id, required), tag of the things to stop, width in metres to each side that it may go, speed in metres a second. world.vars.saves counts its catches.',
    vars: { puppet: '', tag: 'ball', width: 1.5, speed: 3, saves: 0 },
    script: `const { puppet, tag, width, speed } = world.vars;
if (!puppet) throw new Error('give vars.puppet: the id of the puppet that keeps');
const first = await world.puppet.sense(puppet, { max: 1 });
const home = first.pos;
// Its right, on the floor: the line it guards runs through where it stands, across the way it faces.
const right = [-first.facing[1], first.facing[0]];
await world.puppet.catch(puppet, { tag });
let busy = false;
world.on('tick', async () => {
  if (busy) return;
  busy = true;
  try {
    const { things } = await world.puppet.sense(puppet, { tag, radius: 12 });
    const coming = things.find((thing) => thing.nearest);
    if (!coming) return;
    const { at } = coming.nearest;
    const along = Math.max(-width, Math.min(width, (at[0] - home[0]) * right[0] + (at[2] - home[2]) * right[1]));
    world.puppet.move(puppet, [home[0] + right[0] * along, home[1], home[2] + right[1] * along], speed);
  } finally {
    busy = false;
  }
});
world.on('grab', ({ data }) => {
  if (data?.puppet === puppet && data.caught) world.vars.saves++;
});
`,
  },
};
