// Block Pyramid: about ten thousand loose blocks, and a launcher to shoot them down with. Hold the launcher with the
// grip and pull the trigger (or the two the other way round): a cannonball flies where it points. The board beside
// it fires too, straight at the pyramid, for who has no hand free or sits at a screen.
//
// world.vars: rows (blocks along the lowest edge: 31 make 10 416), power (speed of a ball, metres a second), best
// (the most blocks one round has knocked down), and x, z, yaw (where the pyramid stands, set at the first start).
//
// The blocks are bodies of the engine, which fixes those that lie still until something comes near. The gap between
// two of a row is part of that: blocks that touch sideways cost as much again as those that only carry each other.

const TAG = 'g-block-pyramid';
const SIZE = 0.2;
const PITCH = SIZE + 0.05;
const MANY = 250; // blocks made or cleared at a time, so that no frame has much to do
const BALL_RADIUS = 0.2;
const BALL_KG = 200; // a block has 1
const MAX_BALLS = 20;
const RELOAD_S = 0.2;
const COUNT_EVERY_S = 1;
const KNOCKED_M = 0.25; // a block this far from its place counts
const COLORS = ['#f59e0b', '#fbbf24', '#f97316', '#fb923c'];
const BARREL = [0.09, 0.09, 0.6];
const NO_TURN = [0, 0, 0, 1];

const number = (value, fallback, min, max) => (typeof value === 'number' && value >= min && value <= max ? value : fallback);
const ROWS = Math.round(number(world.vars.rows, 31, 2, 34));
const POWER = number(world.vars.power, 45, 5, 120);

/** Turns a direction by a rotation. */
function turned([x, y, z], [qx, qy, qz, qw]) {
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  return [x + qw * tx + qy * tz - qz * ty, y + qw * ty + qz * tx - qx * tz, z + qw * tz + qx * ty - qy * tx];
}

// Its near edge is a good stone's throw in front of the player who started it, square to them.
if (typeof world.vars.x !== 'number') {
  const head = world.players()?.local?.head ?? { pos: [0, 1.6, 2], rot: NO_TURN };
  const [dx, , dz] = turned([0, 0, -1], head.rot);
  const length = Math.hypot(dx, dz) || 1;
  const far = (ROWS * PITCH) / 2 + 6;
  world.vars.x = head.pos[0] + (dx / length) * far;
  world.vars.z = head.pos[2] + (dz / length) * far;
  world.vars.yaw = Math.atan2(-dx, -dz);
}
const { x: X, z: Z, yaw: YAW } = world.vars;
const ROT = [0, Math.sin(YAW / 2), 0, Math.cos(YAW / 2)];
/** A point given from the middle of the pyramid's foot, with the player at +z. */
const place = (at) => {
  const [x, y, z] = turned(at, ROT);
  return [X + x, y, Z + z];
};
const NEAR = (ROWS * PITCH) / 2 + 5.4; // where the launcher waits

// --- the pyramid ---

const specs = [];
for (let row = 0; row < ROWS; row++) {
  const n = ROWS - row;
  for (let i = 0; i < n * n; i++) {
    const at = [((i % n) - (n - 1) / 2) * PITCH, SIZE * (row + 0.5), (Math.floor(i / n) - (n - 1) / 2) * PITCH];
    specs.push({
      id: `bp-${row}-${i}`,
      pos: place(at),
      rot: ROT,
      shape: { kind: 'box', size: [SIZE, SIZE, SIZE] },
      material: { color: COLORS[(row + (i % n) + Math.floor(i / n)) % COLORS.length], roughness: 0.8 },
      body: { type: 'dynamic', mass: 1, friction: 0.6, restitution: 0.1 },
      tags: [TAG],
    });
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let building = false;
let round = 0;

async function build() {
  const mine = ++round;
  building = true;
  try {
    for (let i = 0; i < specs.length && mine === round; i += MANY) {
      await world.spawnMany(specs.slice(i, i + MANY));
      await pause(30);
    }
  } finally {
    if (mine === round) building = false;
  }
}

async function rebuild() {
  if (building) return;
  const mine = ++round;
  building = true;
  knocked = 0;
  const there = [...specs.map(({ id }) => id), ...balls.splice(0)].filter((id) => world.get(id));
  // From the top, so that nothing falls while the rest is cleared.
  there.reverse();
  for (let i = 0; i < there.length && mine === round; i += MANY) {
    await world.removeMany(there.slice(i, i + MANY)).catch(() => undefined); // one of them went by itself
    await pause(30);
  }
  await build();
}

// --- shooting ---

let knocked = 0;
let shots = 0;
let sinceShot = RELOAD_S;
const balls = world.entities(TAG).map(({ id }) => id).filter((id) => id.startsWith('bp-ball-'));
let nextBall = balls.reduce((most, id) => Math.max(most, Number(id.slice(8)) + 1), 0);

function fire(from, direction) {
  if (sinceShot < RELOAD_S) return;
  sinceShot = 0;
  shots++;
  const id = `bp-ball-${nextBall++}`;
  balls.push(id);
  while (balls.length > MAX_BALLS) world.remove(balls.shift()).catch(() => undefined);
  world
    .spawn({
      id,
      pos: from,
      shape: { kind: 'sphere', size: [BALL_RADIUS] },
      material: { color: '#1f2937', metalness: 0.7, roughness: 0.3 },
      body: { type: 'dynamic', mass: BALL_KG, friction: 0.6, restitution: 0.1 },
      tags: [TAG],
    })
    .then(() => world.update(id, { linvel: direction.map((v) => v * POWER) }))
    .catch((err) => world.log(`no ball: ${err.message}`));
}

// The launcher has no body: let go of, it stays where it is.
const rest = { pos: place([0.3, 1.05, NEAR]), rot: ROT };
world.spawn({ id: 'bp-launcher', ...rest, shape: { kind: 'box', size: BARREL }, material: { color: '#dc2626', metalness: 0.4, roughness: 0.4 }, grabbable: true, tags: [TAG] });

world.on('use', ({ id, data }) => {
  if (id !== 'bp-launcher') return;
  const rot = [data.qx, data.qy, data.qz, data.qw];
  const ahead = turned([0, 0, -1], rot);
  const out = BARREL[2] / 2 + BALL_RADIUS + 0.05;
  fire([data.x + ahead[0] * out, Math.max(BALL_RADIUS, data.y + ahead[1] * out), data.z + ahead[2] * out], ahead);
});

/** From beside the launcher, at some place of the pyramid that is still likely to stand. */
world.on('bp-fire', () => {
  const from = place([1.2, 1.3, NEAR - 1]);
  const up = SIZE * ROWS * (0.1 + 0.45 * Math.random());
  const at = place([(Math.random() - 0.5) * ROWS * PITCH * 0.5, up, 0]);
  const way = at.map((v, i) => v - from[i]);
  const length = Math.hypot(...way);
  way[1] += (9.81 * length * length) / (2 * POWER * POWER); // what it falls on the way
  const aim = Math.hypot(...way);
  fire(from, way.map((v) => v / aim));
});
world.on('bp-again', () => void rebuild().catch((err) => world.log(`not built again: ${err.message}`)));

// --- the board ---

const lines = () => ({
  score: `score = Text("Knocked down: ${knocked} of ${specs.length}")`,
  more: `more = Text("Shots: ${shots}   Best: ${world.vars.best}", "muted")`,
  hint: `hint = Text("${building ? 'Building…' : 'Hold the red launcher and pull the trigger'}", "muted")`,
});
let shown = {};
world.spawn({ id: 'bp-post', pos: place([-0.9, 0.55, NEAR - 0.6]), rot: ROT, shape: { kind: 'box', size: [0.06, 1.1, 0.06] }, material: { color: '#374151' }, tags: [TAG] });
function board() {
  shown = lines();
  const code = [
    'root = Window("Block Pyramid", [score, more, hint, buttons])',
    ...Object.values(shown),
    'buttons = Row([fireButton, again])',
    'fireButton = EventButton("Fire", "bp-fire", {}, "primary")',
    'again = EventButton("Build again", "bp-again")',
  ].join('\n');
  return world.window.show('bp-board', code, { on: 'bp-post' });
}
board().catch((err) => world.log(`the board was not shown: ${err.message}`));

function count() {
  let n = 0;
  for (const { id, pos } of specs) {
    const now = world.get(id)?.pos;
    if (now && Math.hypot(now[0] - pos[0], now[1] - pos[1], now[2] - pos[2]) > KNOCKED_M) n++;
  }
  knocked = n;
  if (knocked > world.vars.best) world.vars.best = knocked;
}

let sinceCount = 0;
world.on('tick', ({ dt }) => {
  sinceShot += dt;
  sinceCount += dt;
  if (sinceCount < COUNT_EVERY_S) return;
  sinceCount = 0;
  if (!building) count();
  const now = lines();
  const changed = Object.keys(now).filter((key) => now[key] !== shown[key]);
  if (changed.length === 0) return;
  shown = now;
  world.window.patch('bp-board', changed.map((key) => now[key]).join('\n')).catch(() => undefined); // closed by a player
});

// Only Box3D has the strength for this. What else the room says of its physics stays.
if (world.physics.engine !== 'box3d') await world.setPhysics({ ...world.physics, engine: 'box3d', params: {} });
build().catch((err) => world.log(`not built: ${err.message}`));
