// about: A puppet guards a line: it stays where it stood, steps sideways to where a thing with the tag will pass, and catches it. vars: puppet (its id, required), tag of the things to stop, width in metres to each side that it may go, speed in metres a second. world.vars.saves counts its catches.
// vars: {"puppet":"","tag":"ball","width":1.5,"speed":3,"saves":0}
const { puppet, tag, width, speed } = world.vars;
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
