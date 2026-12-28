// about: A puppet follows a player and stops a little way off, looking at them. vars: puppet (its id, required), player ("mine" or "friend"), distance to keep in metres, speed in metres a second.
// vars: {"puppet":"","player":"mine","distance":1.2,"speed":1.5}
const { puppet, player, distance, speed } = world.vars;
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
