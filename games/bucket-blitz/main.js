// Bucket Blitz: an arcade machine for the room. Eight buckets go round on a turntable; each slap of
// the red button lets one ball fall from the chute above them. Get all the balls into buckets before
// the time is up. A ball that misses goes back into the chute.
//
// world.vars: balls (how many to sink), seconds (the length of a round), speed (turns of the table
// a second) and best (the best round so far).
//
// The balls are not bodies of the physics engine: the script lets them fall itself, so the game plays
// the same under every engine, and a ball is caught by where the buckets were at the instant it
// reached their rims, whatever the frame rate.
// The players can move and turn the machine: everything is worked out from where its base is now.

const TAG = 'g-bucket-blitz';
const BUCKETS = 8;
const RING = 0.26; // from the middle of the table to the middle of a bucket
const BUCKET_RADIUS = 0.055;
const BUCKET_Y = 1.045; // the middle of a bucket, above the floor the machine stands on
const RIM_Y = 1.09;
const TABLE_Y = 1; // the top of the turntable: above the room's game table, should the machine stand in it
const BALL_RADIUS = 0.02;
const CHUTE_Y = 1.57; // where a ball waits, out of sight inside the chute
const MOUTH_Y = 1.47; // where it comes out
const GRAVITY = 9.81;
const FALL_S = Math.sqrt((2 * (MOUTH_Y - RIM_Y - BALL_RADIUS)) / GRAVITY);
const POOL = 6; // balls that can be in the air at once
const DROP_GAP_S = 0.1;
const BUTTON_AT = [0, 0.985, 0.62];
const BUTTON_RADIUS = 0.07;
const PRESS_DEPTH = 0.018;
const REST_S = 2; // after a round, so that the last slaps do not start the next one
const BASE_HALF = 0.485;
const COLORS = ['#f97316', '#22d3ee', '#a3e635', '#e879f9'];

const number = (value, fallback, min, max) => (typeof value === 'number' && value >= min && value <= max ? value : fallback);
const BALLS = Math.round(number(world.vars.balls, 50, 1, 200));
const SECONDS = number(world.vars.seconds, 30, 5, 300);
const SPEED = number(world.vars.speed, 0.3, 0.05, 1);

// Where the machine stands: one and a bit steps in front of the player who started it, turned to them.
function firstPlace() {
  const head = world.players()?.local?.head;
  if (!head) return { pos: [0, BASE_HALF, 0.9], rot: [0, 0, 0, 1] };
  const [x, y, z, w] = head.rot;
  // The player looks along -Z turned by their head; only the turn about the vertical counts.
  const ahead = [-2 * (x * z + w * y), -(1 - 2 * (x * x + y * y))];
  const length = Math.hypot(ahead[0], ahead[1]) || 1;
  const dir = [ahead[0] / length, ahead[1] / length];
  const yaw = Math.atan2(-dir[0], -dir[1]); // the machine's +Z points back at the player
  return {
    pos: [head.pos[0] + dir[0] * 1.05, BASE_HALF, head.pos[2] + dir[1] * 1.05],
    rot: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
  };
}

const first = firstPlace();
const firstYaw = 2 * Math.atan2(first.rot[1], first.rot[3]);
const spin = (x, z, by) => [x * Math.cos(by) + z * Math.sin(by), z * Math.cos(by) - x * Math.sin(by)];
/** A point of the machine (x to its right, y above its floor, z towards the player) in the room. */
const place = (base, yaw, [x, y, z]) => {
  const [dx, dz] = spin(x, z, yaw);
  return [base.pos[0] + dx, base.pos[1] - BASE_HALF + y, base.pos[2] + dz];
};
const part = (id, at, more) =>
  world.spawn({ id, pos: place(first, firstYaw, at), rot: first.rot, tags: [TAG], ...more });

const bucketAt = (i, phase) => {
  const angle = phase + (i * 2 * Math.PI) / BUCKETS;
  return [RING * Math.sin(angle), RING * Math.cos(angle)];
};

// The machine. The base comes first: it is what everything else is placed by.
await part('bb-base', [0, BASE_HALF, 0], { shape: { kind: 'cylinder', size: [0.36, 2 * BASE_HALF] }, material: { color: '#1e1b4b', roughness: 0.6 } });
await Promise.all([
  part('bb-table', [0, TABLE_Y - 0.015, 0], { shape: { kind: 'cylinder', size: [0.34, 0.03] }, material: { color: '#312e81', emissive: '#1e1b4b' } }),
  part('bb-post', [0, 0.89, -0.42], { shape: { kind: 'box', size: [0.06, 1.78, 0.06] }, material: { color: '#1e1b4b' } }),
  part('bb-arm', [0, 1.69, -0.08], { shape: { kind: 'box', size: [0.05, 0.04, 0.74] }, material: { color: '#1e1b4b' } }),
  part('bb-chute', [0, CHUTE_Y, RING], { shape: { kind: 'cylinder', size: [0.032, 0.2] }, material: { color: '#fde047', emissive: '#713f12' } }),
  part('bb-top', [0, 1.78, -0.42], { shape: { kind: 'box', size: [0.1, 0.02, 0.1] }, material: { color: '#312e81' } }),
  part('bb-stand', [0, 0.48, BUTTON_AT[2]], { shape: { kind: 'cylinder', size: [0.05, 0.96] }, material: { color: '#1e1b4b' } }),
  part('bb-button', BUTTON_AT, { shape: { kind: 'cylinder', size: [BUTTON_RADIUS, 0.05] }, material: { color: '#ef4444', emissive: '#7f1d1d' } }),
]);
for (let i = 0; i < BUCKETS; i++) {
  const [x, z] = bucketAt(i, 0);
  const color = COLORS[i % COLORS.length];
  await part(`bb-bucket-${i}`, [x, BUCKET_Y, z], { shape: { kind: 'cylinder', size: [BUCKET_RADIUS, 0.09] }, material: { color, emissive: '#000000' } });
  await part(`bb-mouth-${i}`, [x, RIM_Y, z], { shape: { kind: 'cylinder', size: [BUCKET_RADIUS - 0.008, 0.006] }, material: { color: '#0f172a' } });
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
let pressed = false;
let jackpot = false;
/** The balls in the air: `t` seconds since each left the chute; `bounce` once it has missed. */
const flying = new Map();
const lit = new Map();

const waiting = () => BALLS - sunk - flying.size;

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
  if (state !== 'playing' || left <= 0 || sinceDrop < DROP_GAP_S || waiting() <= 0) return;
  for (let i = 0; i < POOL; i++) {
    if (flying.has(i)) continue;
    flying.set(i, { t: 0, bounce: null });
    sinceDrop = 0;
    return;
  }
}

/** A slap of the button, by a hand or through the window. */
function slap() {
  if (state === 'playing') drop();
  else if (state === 'idle' || rest <= 0) begin();
}

world.on('bb-slap', slap);
world.on('bb-restart', () => {
  flying.clear();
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

/** The bucket that was under the chute when the table stood at `at`, if any. */
function bucketUnder(at) {
  for (let i = 0; i < BUCKETS; i++) {
    const [x, z] = bucketAt(i, at);
    if (Math.hypot(x, z - RING) <= BUCKET_RADIUS - BALL_RADIUS * 0.5) return i;
  }
  return -1;
}

/** Moves one ball on by `dt`. Gives where it is in the machine, or null once it is back in the chute. */
function fly(ball, dt) {
  ball.t += dt;
  if (!ball.bounce) {
    if (ball.t < FALL_S) return [0, MOUTH_Y - 0.5 * GRAVITY * ball.t * ball.t, RING];
    // It has reached the rims: what counts is where the buckets were at that instant.
    const caught = bucketUnder(phase - SPEED * 2 * Math.PI * (ball.t - FALL_S));
    if (caught >= 0) {
      sunk++;
      light(caught);
      return null;
    }
    ball.bounce = { t: ball.t - FALL_S, side: Math.random() < 0.5 ? -1 : 1 };
  } else {
    ball.bounce.t += dt;
  }
  // A miss: off the table, over its edge and down, back to the chute.
  const { t, side } = ball.bounce;
  const y = RIM_Y + BALL_RADIUS + 0.9 * t - 0.5 * GRAVITY * t * t;
  return y < TABLE_Y - 0.35 ? null : [side * 0.25 * t, y, RING + 0.55 * t];
}

/** Whether a hand of either player is on the button. */
function handOnButton(base, yaw) {
  const players = world.players();
  const button = place(base, yaw, BUTTON_AT);
  for (const player of [players?.local, players?.remote]) {
    for (const hand of [player?.hands?.left, player?.hands?.right]) {
      if (!hand) continue;
      const [x, y, z] = hand.pos;
      if (Math.hypot(x - button[0], z - button[2]) < BUTTON_RADIUS + 0.04 && y > button[1] - 0.12 && y < button[1] + 0.08) return true;
    }
  }
  return false;
}

// The board above the machine. It is written again only when what it says has changed.
const hint = () => {
  if (state === 'playing') return waiting() > 0 || flying.size > 0 ? 'Slap the red button as a bucket comes round.' : '';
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

  phase = (phase + SPEED * 2 * Math.PI * step) % (2 * Math.PI);
  sinceDrop += step;
  if (state === 'over') rest -= step;

  const on = handOnButton(base, yaw);
  if (on && !pressed) slap();
  pressed = on;
  put('bb-button', [BUTTON_AT[0], BUTTON_AT[1] - (pressed ? PRESS_DEPTH : 0), BUTTON_AT[2]]);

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
    // The balls in the air at the buzzer still count.
    if (sunk >= BALLS || (left <= 0 && flying.size === 0)) finish();
  }
  writeBoard(step);
});
