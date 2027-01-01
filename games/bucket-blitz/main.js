// Bucket Blitz: an arcade machine for the room. Six buckets go round on a turntable inside a glass case; each
// slap of the red button lets one ball fall from the chute above them. Get all the balls into buckets before the
// time is up. A bucket is just wide and slow enough for three quick balls as it passes. A ball that misses
// bounces about in the case, falls past the table into the funnel below and comes back up the tube to the chute.
//
// world.vars: balls (how many to sink), seconds (the length of a round), speed (turns of the table a second) and
// best (the best round so far).
//
// The balls are not bodies of the physics engine: the script lets them fall and bounce itself, in small steps, so
// the game plays the same under every engine and at every frame rate.
// The players can move and turn the machine: everything is worked out from where its base is now.

const TAG = 'g-bucket-blitz';
// Of sounds/drop.wav and sounds/catch.wav, which game.json names as the game's assets.
const DROP_SOUND = '901bc1cde88adbc6f99d46337a55fa8b77b3d701854eb8ce8f7baacb1ad1a018';
const CATCH_SOUND = 'cc4d9330886dfd0ac4e5a5ff001e1b42c3ad72f362f24d438af6ca369e89ecf7';

// The machine, in metres: x to its right, y above the floor it stands on, z towards the player.
const BASE_HALF = 0.31; // half the height of the cabinet under the glass
const CASE_RADIUS = 0.5;
const CASE_TOP = 1.62;
const FUNNEL_Y = 0.64; // its lowest point, in the middle
const FUNNEL_SLOPE = 0.6; // how much it rises for each metre outwards
const TABLE_Y = 1; // the top of the turntable: above the room's game table, should the machine stand in it
const TABLE_RADIUS = 0.4;
const BUCKETS = 6;
const RING = 0.3; // from the middle of the table to the middle of a bucket
const BUCKET_RADIUS = 0.085;
const BUCKET_Y = 1.05; // the middle of a bucket
const RIM_Y = 1.1;
const BALL_RADIUS = 0.02;
const CATCH_RADIUS = BUCKET_RADIUS - BALL_RADIUS * 0.5; // how far from a bucket's middle a ball still goes in
const MOUTH_Y = 1.48; // where a ball comes out of the chute
const CHUTE_Y = 1.58; // where it waits, out of sight inside the chute
const TUBE_Z = -0.56; // the tube at the back that takes the balls up again
const TUBE_TOP = 1.72;
const BUTTON_AT = [0, 0.985, 0.74];
const BUTTON_RADIUS = 0.07;
const PRESS_DEPTH = 0.022;

const GRAVITY = 9.81;
const STEP_S = 0.008; // the longest step a ball is moved by
const POOL = 12; // balls that can be out of the chute at once
const DROP_GAP_S = 0.08;
const LOST_S = 7; // a ball that is still about after this long is taken back
const LIFT_S = 0.9; // up the tube and along the arm
const REST_S = 2; // after a round, so that the last slaps do not start the next one
const COLORS = ['#f97316', '#22d3ee', '#a3e635', '#e879f9', '#facc15', '#fb7185'];

const number = (value, fallback, min, max) => (typeof value === 'number' && value >= min && value <= max ? value : fallback);
const BALLS = Math.round(number(world.vars.balls, 50, 1, 200));
const SECONDS = number(world.vars.seconds, 30, 5, 300);
const SPEED = number(world.vars.speed, 0.22, 0.05, 1);
const TURN = SPEED * 2 * Math.PI; // radians a second

// Where the machine stands: a good step in front of the player who started it, turned to them.
function firstPlace() {
  const head = world.players()?.local?.head;
  if (!head) return { pos: [0, BASE_HALF, 0.75], rot: [0, 0, 0, 1] };
  const [x, y, z, w] = head.rot;
  // The player looks along -Z turned by their head; only the turn about the vertical counts.
  const ahead = [-2 * (x * z + w * y), -(1 - 2 * (x * x + y * y))];
  const length = Math.hypot(ahead[0], ahead[1]) || 1;
  const dir = [ahead[0] / length, ahead[1] / length];
  const yaw = Math.atan2(-dir[0], -dir[1]); // the machine's +Z points back at the player
  return {
    pos: [head.pos[0] + dir[0] * 1.2, BASE_HALF, head.pos[2] + dir[1] * 1.2],
    rot: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
  };
}

const first = firstPlace();
const firstYaw = 2 * Math.atan2(first.rot[1], first.rot[3]);
const spin = (x, z, by) => [x * Math.cos(by) + z * Math.sin(by), z * Math.cos(by) - x * Math.sin(by)];
/** A point of the machine in the room. */
const place = (base, yaw, [x, y, z]) => {
  const [dx, dz] = spin(x, z, yaw);
  return [base.pos[0] + dx, base.pos[1] - BASE_HALF + y, base.pos[2] + dz];
};
const part = (id, at, more) => world.spawn({ id, pos: place(first, firstYaw, at), rot: first.rot, tags: [TAG], ...more });
const cylinder = (radius, height) => ({ kind: 'cylinder', size: [radius, height] });
const GLASS = { color: '#a5f3fc', opacity: 0.16, roughness: 0.1 };
const DARK = { color: '#1e1b4b', roughness: 0.6 };

/** The middle of bucket `i` when the table has turned by `phase`. */
const bucketAt = (i, phase) => {
  const angle = phase + (i * 2 * Math.PI) / BUCKETS;
  return [RING * Math.sin(angle), RING * Math.cos(angle)];
};

/** A part that makes a sound. A page that does not bring a game's sound files builds it silent. */
async function sounding(id, at, more, asset) {
  try {
    return await part(id, at, { ...more, sound: { asset, volume: 0.8, ref_distance: 1.5 } });
  } catch (err) {
    world.log(`${id} has no sound: ${err.message}`);
    return part(id, at, more);
  }
}

// The base comes first: it is what everything else is placed by.
await part('bb-base', [0, BASE_HALF, 0], { shape: cylinder(CASE_RADIUS + 0.02, 2 * BASE_HALF), material: DARK });
await Promise.all([
  part('bb-glass', [0, (2 * BASE_HALF + CASE_TOP) / 2, 0], { shape: cylinder(CASE_RADIUS, CASE_TOP - 2 * BASE_HALF), material: GLASS }),
  part('bb-rim', [0, CASE_TOP, 0], { shape: { kind: 'torus', size: [CASE_RADIUS, 0.012] }, material: DARK }),
  // The funnel: a cone on its point, so turned upside down.
  world.spawn({
    id: 'bb-funnel',
    pos: place(first, firstYaw, [0, FUNNEL_Y + (FUNNEL_SLOPE * CASE_RADIUS) / 2, 0]),
    rot: [Math.cos(firstYaw / 2), 0, -Math.sin(firstYaw / 2), 0],
    shape: { kind: 'cone', size: [CASE_RADIUS - 0.005, FUNNEL_SLOPE * CASE_RADIUS] },
    material: { color: '#818cf8', opacity: 0.45, roughness: 0.3 },
    tags: [TAG],
  }),
  part('bb-spindle', [0, (2 * BASE_HALF + TABLE_Y) / 2, 0], { shape: cylinder(0.04, TABLE_Y - 2 * BASE_HALF), material: DARK }),
  sounding('bb-table', [0, TABLE_Y - 0.015, 0], { shape: cylinder(TABLE_RADIUS, 0.03), material: { color: '#312e81', emissive: '#1e1b4b' } }, CATCH_SOUND),
  part('bb-tube', [0, TUBE_TOP / 2, TUBE_Z], { shape: cylinder(0.035, TUBE_TOP), material: { ...GLASS, opacity: 0.3 } }),
  part('bb-arm', [0, TUBE_TOP, (TUBE_Z + RING) / 2], { shape: { kind: 'box', size: [0.07, 0.07, RING - TUBE_Z + 0.07] }, material: { ...GLASS, opacity: 0.3 } }),
  part('bb-chute', [0, CHUTE_Y, RING], { shape: cylinder(0.032, 0.2), material: { color: '#fde047', emissive: '#713f12' } }),
  part('bb-top', [0, TUBE_TOP + 0.06, TUBE_Z], { shape: { kind: 'box', size: [0.1, 0.02, 0.1] }, material: { color: '#312e81' } }),
  part('bb-stand', [0, 0.48, BUTTON_AT[2]], { shape: cylinder(0.05, 0.96), material: DARK }),
  sounding('bb-button', BUTTON_AT, { shape: cylinder(BUTTON_RADIUS, 0.05), material: { color: '#ef4444', emissive: '#7f1d1d' } }, DROP_SOUND),
]);
for (let i = 0; i < BUCKETS; i++) {
  const [x, z] = bucketAt(i, 0);
  await part(`bb-bucket-${i}`, [x, BUCKET_Y, z], { shape: cylinder(BUCKET_RADIUS, 2 * (RIM_Y - BUCKET_Y)), material: { color: COLORS[i % COLORS.length], emissive: '#000000' } });
  await part(`bb-mouth-${i}`, [x, RIM_Y, z], { shape: cylinder(BUCKET_RADIUS - 0.008, 0.006), material: { color: '#0f172a' } });
}
for (let i = 0; i < POOL; i++) {
  await part(`bb-ball-${i}`, [0, CHUTE_Y, RING], { shape: { kind: 'sphere', size: [BALL_RADIUS] }, material: { color: '#fde047', emissive: '#a16207' } });
}

// The round.
let state = 'idle'; // 'idle', 'playing' or 'over'
let sunk = 0;
let left = SECONDS;
let rest = 0;
let phase = 0;
let sinceDrop = 1;
let handOn = false;
let pressedFor = 0; // seconds the button still stays down after a slap
let jackpot = false;
/**
 * The balls that are out of the chute, by their number: `at` and `speed` in the machine, `age` in seconds,
 * `under` once it is below the table, and `lift`, the seconds it has been on its way back up.
 */
const flying = new Map();
const lit = new Map();

const waiting = () => BALLS - sunk - flying.size;
/** Balls that can still land in a bucket. */
const inPlay = () => [...flying.values()].some((ball) => !ball.under && ball.lift === undefined);
const sound = (id) => world.play(id).catch(() => undefined);

function begin() {
  state = 'playing';
  sunk = 0;
  left = SECONDS;
  jackpot = false;
}

function finish() {
  state = 'over';
  rest = REST_S;
  jackpot = sunk >= BALLS;
  if (sunk > number(world.vars.best, 0, 0, 1e6)) world.vars.best = sunk;
  world.say(jackpot ? `Jackpot! All ${BALLS} balls with ${Math.ceil(left)} s to spare.` : `Time is up: ${sunk} of ${BALLS} in the buckets.`, { at: 'bb-base' });
}

function drop() {
  if (left <= 0 || sinceDrop < DROP_GAP_S || waiting() <= 0) return false;
  for (let i = 0; i < POOL; i++) {
    if (flying.has(i)) continue;
    flying.set(i, { at: [0, MOUTH_Y, RING], speed: [0, 0, 0], age: 0, under: false });
    sinceDrop = 0;
    return true;
  }
  return false;
}

/** A slap of the button, by a hand or through the window: the button goes down, and says so when it did something. */
function slap() {
  pressedFor = 0.12;
  if (state === 'playing') {
    if (drop()) sound('bb-button');
  } else if (state === 'idle' || rest <= 0) {
    begin();
    sound('bb-button');
  }
}

world.on('bb-slap', slap);
world.on('bb-restart', () => {
  for (const ball of flying.values()) ball.lift ??= 0;
  begin();
});

function light(i) {
  const id = `bb-mouth-${i}`;
  if (!lit.has(i)) world.update(id, { material: { color: '#bbf7d0', emissive: '#22c55e' } }).catch(() => undefined);
  lit.set(i, 0.25);
}

function dim(dt) {
  for (const [i, s] of lit) {
    if (s > dt) {
      lit.set(i, s - dt);
      continue;
    }
    lit.delete(i);
    world.update(`bb-mouth-${i}`, { material: { color: '#0f172a', emissive: '#000000' } }).catch(() => undefined);
  }
}

/** A ball meets the buckets as they stand at `turned`. Gives the bucket it went into, or -1. */
function meetBuckets(ball, wasY, turned) {
  const { at, speed } = ball;
  for (let i = 0; i < BUCKETS; i++) {
    const [cx, cz] = bucketAt(i, turned);
    const [dx, dz] = [at[0] - cx, at[2] - cz];
    const far = Math.hypot(dx, dz);
    if (far >= BUCKET_RADIUS + BALL_RADIUS) continue;
    // Down through the mouth.
    if (far < CATCH_RADIUS && wasY >= RIM_Y && at[1] < RIM_Y) return i;
    if (far < CATCH_RADIUS) continue;
    const [nx, nz] = far > 1e-6 ? [dx / far, dz / far] : [0, 1];
    // The bucket's own speed, as it goes round.
    const [bx, bz] = [TURN * cz, -TURN * cx];
    if (at[1] > RIM_Y - 0.02 && speed[1] < 0) {
      // On the rim: up and off it, with some of the bucket's speed.
      at[1] = RIM_Y + BALL_RADIUS;
      speed[1] = Math.max(0.6, -0.45 * speed[1]);
      speed[0] += 0.5 * nx + 0.5 * bx;
      speed[2] += 0.5 * nz + 0.5 * bz;
      continue;
    }
    // Against its side: off it, as seen from the bucket.
    const towards = (speed[0] - bx) * nx + (speed[2] - bz) * nz;
    if (towards < 0) {
      speed[0] -= 1.5 * towards * nx;
      speed[2] -= 1.5 * towards * nz;
    }
    at[0] = cx + nx * (BUCKET_RADIUS + BALL_RADIUS);
    at[2] = cz + nz * (BUCKET_RADIUS + BALL_RADIUS);
  }
  return -1;
}

/** The glass, the table and the funnel. */
function meetCase(ball, wasY, h) {
  const { at, speed } = ball;
  const out = Math.hypot(at[0], at[2]);
  const [nx, nz] = out > 1e-6 ? [at[0] / out, at[2] / out] : [0, 1];
  if (out > CASE_RADIUS - BALL_RADIUS) {
    const outwards = speed[0] * nx + speed[2] * nz;
    if (outwards > 0) {
      speed[0] -= 1.55 * outwards * nx;
      speed[2] -= 1.55 * outwards * nz;
    }
    at[0] = nx * (CASE_RADIUS - BALL_RADIUS);
    at[2] = nz * (CASE_RADIUS - BALL_RADIUS);
  }
  if (at[1] > CASE_TOP - BALL_RADIUS && speed[1] > 0) speed[1] *= -0.3;
  if (!ball.under && out < TABLE_RADIUS && speed[1] <= 0 && at[1] < TABLE_Y + BALL_RADIUS && wasY >= TABLE_Y) {
    // On the table, which is a little higher in the middle: the ball is carried round and rolls off its edge.
    at[1] = TABLE_Y + BALL_RADIUS;
    speed[1] = speed[1] < -0.6 ? -0.4 * speed[1] : 0;
    speed[0] += (TURN * at[2] - speed[0]) * 6 * h + nx * 2.5 * h;
    speed[2] += (-TURN * at[0] - speed[2]) * 6 * h + nz * 2.5 * h;
    return;
  }
  if (at[1] < TABLE_Y - 0.03) ball.under = true;
  const floor = FUNNEL_Y + FUNNEL_SLOPE * out + BALL_RADIUS;
  if (ball.under && at[1] < floor) {
    // On the funnel: what it has of speed into the slope goes, and it rolls down towards the middle.
    const long = Math.hypot(FUNNEL_SLOPE, 1);
    const normal = [(-FUNNEL_SLOPE * nx) / long, 1 / long, (-FUNNEL_SLOPE * nz) / long];
    const into = speed[0] * normal[0] + speed[1] * normal[1] + speed[2] * normal[2];
    for (let k = 0; k < 3; k++) speed[k] = (speed[k] - (into < 0 ? 1.15 * into * normal[k] : 0)) * (1 - 1.2 * h);
    at[1] = floor;
  }
}

/** The way back: down the drain, up the tube, along the arm and into the chute. */
function lifted(t) {
  const up = Math.min(1, t / (LIFT_S * 0.65));
  const along = Math.max(0, Math.min(1, (t - LIFT_S * 0.65) / (LIFT_S * 0.35)));
  return [0, 0.3 + (TUBE_TOP - 0.3) * up, TUBE_Z + (RING - TUBE_Z) * along];
}

/** Moves one ball on by `dt`. Gives where it is in the machine, or null once it is back in the chute. */
function fly(ball, dt) {
  if (ball.lift !== undefined) {
    ball.lift += dt;
    return ball.lift >= LIFT_S ? null : lifted(ball.lift);
  }
  const steps = Math.min(16, Math.max(1, Math.ceil(dt / STEP_S)));
  const h = dt / steps;
  for (let k = 0; k < steps; k++) {
    const { at, speed } = ball;
    const wasY = at[1];
    speed[1] -= GRAVITY * h;
    for (let axis = 0; axis < 3; axis++) at[axis] += speed[axis] * h;
    ball.age += h;
    if (!ball.under && at[1] < RIM_Y + BALL_RADIUS && wasY > TABLE_Y) {
      // Where the buckets were at this instant of the tick, not at its end.
      const caught = meetBuckets(ball, wasY, phase - TURN * (dt - (k + 1) * h));
      if (caught >= 0) {
        sunk++;
        light(caught);
        sound('bb-table');
        return null;
      }
    }
    meetCase(ball, wasY, h);
    const drained = ball.under && Math.hypot(at[0], at[2]) < 0.09;
    if (drained || ball.age > LOST_S || !at.every(Number.isFinite)) {
      ball.lift = 0;
      return lifted(0);
    }
  }
  return [...ball.at];
}

/** Whether a hand of either player is on the button. It has to come up a little before it counts again. */
function handOnButton(base, yaw) {
  const players = world.players();
  const button = place(base, yaw, BUTTON_AT);
  const reach = handOn ? 0.085 : 0.07;
  for (const player of [players?.local, players?.remote]) {
    for (const hand of [player?.hands?.left, player?.hands?.right]) {
      if (!hand) continue;
      const [x, y, z] = hand.pos;
      if (Math.hypot(x - button[0], z - button[2]) < BUTTON_RADIUS + 0.05 && y > button[1] - 0.15 && y < button[1] + reach) return true;
    }
  }
  return false;
}

// The board above the machine. It is written again only when what it says has changed.
const hint = () => {
  if (state === 'playing') return waiting() > 0 || flying.size > 0 ? 'Slap the red button as a bucket comes round. Three fit in one.' : '';
  if (state === 'over') return jackpot ? 'Jackpot! Slap the button to play again.' : `${sunk} of ${BALLS}. Slap the button to play again.`;
  return `Sink ${BALLS} balls in ${SECONDS} seconds. Slap the red button to start.`;
};
const lines = () => ({
  score: `score = Value("${sunk} / ${BALLS}", "In buckets")`,
  time: `time = Value("${Math.max(0, Math.ceil(left))}", "Seconds")`,
  best: `best = Value("${number(world.vars.best, 0, 0, 1e6)}", "Best")`,
  bar: `bar = Progress(${(sunk / BALLS).toFixed(3)})`,
  hint: `hint = Text(${JSON.stringify(hint())})`,
});
let shown = lines();
let boardOpen = true;
const board = () =>
  world.window
    .show(
      'bb-board',
      [
        'root = Window("Bucket Blitz", [numbers, bar, hint, buttons])',
        'numbers = Row([score, time, best])',
        ...Object.values(shown),
        'buttons = Row([slapButton, restart])',
        'slapButton = EventButton("Drop", "bb-slap", {}, "primary")',
        'restart = EventButton("Start over", "bb-restart")',
      ].join('\n'),
      { on: 'bb-top' },
    )
    .then(() => (boardOpen = true));
board().catch((err) => world.log(`the board was not shown: ${err.message}`));

let sinceBoard = 0;
/** At most four times a second, and only what changed. */
function writeBoard(dt) {
  sinceBoard += dt;
  if (sinceBoard < 0.25) return;
  const now = lines();
  const changed = Object.keys(now).filter((key) => now[key] !== shown[key]);
  if (changed.length === 0) return;
  sinceBoard = 0;
  shown = now;
  if (!boardOpen) {
    // A player closed it: it comes back with the next round.
    if (state === 'playing') board().catch(() => undefined);
    return;
  }
  world.window.patch('bb-board', changed.map((key) => now[key]).join('\n')).catch(() => (boardOpen = false));
}

world.on('tick', ({ dt }) => {
  const base = world.get('bb-base');
  if (!base) return;
  const step = Math.min(dt, 0.1);
  const yaw = 2 * Math.atan2(base.rot[1], base.rot[3]);
  const put = (id, at) => world.setPose(id, place(base, yaw, at), base.rot);

  phase = (phase + TURN * step) % (2 * Math.PI);
  sinceDrop += step;
  pressedFor -= step;
  if (state === 'over') rest -= step;

  const on = handOnButton(base, yaw);
  if (on && !handOn) slap();
  handOn = on;
  put('bb-button', [BUTTON_AT[0], BUTTON_AT[1] - (handOn || pressedFor > 0 ? PRESS_DEPTH : 0), BUTTON_AT[2]]);

  for (let i = 0; i < BUCKETS; i++) {
    const [x, z] = bucketAt(i, phase);
    put(`bb-bucket-${i}`, [x, BUCKET_Y, z]);
    put(`bb-mouth-${i}`, [x, RIM_Y, z]);
  }

  for (let i = 0; i < POOL; i++) {
    const ball = flying.get(i);
    const at = ball ? fly(ball, step) : null;
    if (ball && !at) flying.delete(i);
    put(`bb-ball-${i}`, at ?? [0, CHUTE_Y, RING]);
  }
  dim(step);

  if (state === 'playing') {
    left = Math.max(0, left - step);
    // The balls that can still go in at the buzzer count.
    if (sunk >= BALLS || (left <= 0 && !inPlay())) finish();
  }
  writeBoard(step);
});
