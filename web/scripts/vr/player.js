/**
 * A virtual player in the page, for check-vr.mjs: loaded after fake-webxr.js and before the page's own scripts.
 * It finds things by reading what is painted in the room, as a person does, points at them with a hand that shakes,
 * presses, drags and walks, and times every frame of the headset. All of it is `window.__player`.
 *
 * Points are in the room (world space, metres) unless a name says `local` (the headset's own space).
 */
(() => {
  const xr = window.__xr;
  const P = (window.__player = {});
  const RAD = Math.PI / 180;

  // --- Chance, the same in every run ---
  let seed = 1;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  P.seed = (n) => void (seed = n);
  P.random = random;

  // --- Vectors ---
  const add = (a, b, k = 1) => a.map((v, i) => v + b[i] * k);
  const sub = (a, b) => add(a, b, -1);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const len = (a) => Math.hypot(...a);
  const unit = (a) => a.map((v) => v / len(a));
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const times = ([ax, ay, az, aw], [bx, by, bz, bw]) => [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
  const turn = (axis, angle) => [...axis.map((v) => v * Math.sin(angle / 2)), Math.cos(angle / 2)];
  const rotate = (q, v) => times(times(q, [...v, 0]), [-q[0], -q[1], -q[2], q[3]]).slice(0, 3);
  /** -Z along `dir`, upright, then rolled: positive turns the top to the left, as a right hand's thumb comes up. */
  const along = (dir, roll = 0) => {
    const [x, y, z] = unit(dir);
    return times(times(turn([0, 1, 0], Math.atan2(-x, -z)), turn([1, 0, 0], Math.asin(Math.max(-1, Math.min(1, y))))), turn([0, 0, 1], roll));
  };

  // --- Frames ---
  const waiting = [];
  const each = [];
  let samples = null;
  let last = 0;
  const ask = navigator.xr.requestSession.bind(navigator.xr);
  navigator.xr.requestSession = async (...args) => {
    const session = await ask(...args);
    const next = session.requestAnimationFrame.bind(session);
    session.requestAnimationFrame = (draw) =>
      next((t, frame) => {
        for (const move of [...each]) move();
        pose('left');
        pose('right');
        const start = performance.now();
        draw(t, frame);
        const end = performance.now();
        if (samples && last) samples.push({ work: end - start, gap: start - last });
        last = start;
        for (const w of [...waiting]) if (--w.left <= 0) waiting.splice(waiting.indexOf(w), 1), w.done();
      });
    return session;
  };
  P.frames = (n = 1) => new Promise((done) => waiting.push({ left: n, done }));
  P.record = () => void (samples = []);
  /** The page's own work in each frame, and the time from one frame to the next, in milliseconds. */
  P.recorded = () => {
    const taken = samples ?? [];
    samples = null;
    const sorted = (key) => taken.map((s) => s[key]).sort((a, b) => a - b);
    const of = (list) => ({ median: list[list.length >> 1] ?? 0, worst: list[list.length - 1] ?? 0 });
    return { frames: taken.length, work: of(sorted('work')), gap: of(sorted('gap')) };
  };
  const during = async (n, move) => {
    for (let i = 1; i <= n; i++) {
      move(i / n);
      await P.frames(1);
    }
  };

  // --- The room ---
  const diag = () => window.__vrLobbyDiag();
  const scene = () => {
    let top = diag().gameDesk.group;
    while (top.parent) top = top.parent;
    return top;
  };
  const toWorld = (local) => {
    const { position, yawRad } = diag().xrRigPose;
    return add(rotate(turn([0, 1, 0], yawRad), local), position);
  };
  const toLocal = (world) => {
    const { position, yawRad } = diag().xrRigPose;
    return rotate(turn([0, 1, 0], -yawRad), sub(world, position));
  };
  P.eye = () => toWorld(xr.head.p);
  P.gaze = () => rotate(turn([0, 1, 0], diag().xrRigPose.yawRad), rotate(xr.head.q, [0, 0, -1]));
  P.look = (at) => void (xr.head.q = along(sub(toLocal(at), xr.head.p)));
  P.walk = async (to, metresPerSec = 1.2, each72 = 1 / 72) => {
    const from = [...xr.head.p];
    const goal = toLocal(to);
    goal[1] = from[1];
    const steps = Math.max(1, Math.round(len(sub(goal, from)) / (metresPerSec * each72)));
    await during(Math.min(steps, 60), (k) => void (xr.head.p = add(from, sub(goal, from), k)));
  };

  // --- What is written in the room ---
  const written = new WeakMap();
  const inCtx = CanvasRenderingContext2D.prototype;
  const { fillText, clearRect } = inCtx;
  inCtx.clearRect = function (x, y, w, h) {
    const words = written.get(this.canvas);
    const left = words && !(w >= this.canvas.width && h >= this.canvas.height) ? words.filter((t) => t.x < x || t.x > x + w || t.y < y || t.y > y + h) : [];
    written.set(this.canvas, left);
    return clearRect.call(this, x, y, w, h);
  };
  inCtx.fillText = function (text, x, y, ...rest) {
    if (!written.has(this.canvas)) written.set(this.canvas, []);
    const m = this.getTransform();
    const width = this.measureText(text).width * m.a;
    const shift = this.textAlign === 'center' ? width / 2 : this.textAlign === 'right' || this.textAlign === 'end' ? width : 0;
    written.get(this.canvas).push({ text: String(text), x: m.a * x + m.c * y + m.e - shift, y: m.b * x + m.d * y + m.f, w: width, size: parseFloat(/([\d.]+)px/.exec(this.font)?.[1] ?? '0') * m.d });
    return fillText.call(this, text, x, y, ...rest);
  };

  const shown = (o) => {
    for (let at = o; at; at = at.parent) if (!at.visible) return false;
    return true;
  };
  const canvasOf = ({ material }) => {
    for (const { value } of Object.values(material?.uniforms ?? {})) if (value?.isTexture && value.image instanceof HTMLCanvasElement) return value.image;
    return null;
  };
  /** Every flat thing in the room that shows, with where it stands. */
  const planes = () => {
    const found = [];
    scene().updateMatrixWorld(true);
    scene().traverse((o) => {
      if (!o.isMesh || o.geometry?.type !== 'PlaneGeometry' || !shown(o)) return;
      const m = o.matrixWorld.elements;
      const { width, height } = o.geometry.parameters;
      const right = [m[0], m[1], m[2]].map((v) => v * width);
      const up = [m[4], m[5], m[6]].map((v) => v * height);
      found.push({ mesh: o, canvas: canvasOf(o), middle: [m[12], m[13], m[14]], right, up, w: len(right), h: len(up), normal: unit(cross(right, up)) });
    });
    return found;
  };
  const hit = (plane, from, dir) => {
    const facing = dot(dir, plane.normal);
    if (Math.abs(facing) < 1e-4) return null;
    const dist = dot(sub(plane.middle, from), plane.normal) / facing;
    const at = sub(add(from, dir, dist), plane.middle);
    const u = dot(at, plane.right) / plane.w ** 2;
    const v = dot(at, plane.up) / plane.h ** 2;
    return dist > 0 && Math.abs(u) <= 0.5 && Math.abs(v) <= 0.5 ? dist : null;
  };
  const panelWith = (...texts) => planes().find(({ canvas }) => canvas && texts.every((text) => written.get(canvas)?.some((t) => t.text === text))) ?? null;
  const spot = (plane, x, y) => add(add(plane.middle, plane.right, x / plane.canvas.width - 0.5), plane.up, 0.5 - y / plane.canvas.height);

  /** The panel on which all of `texts` are written, as plain numbers; null while there is none. */
  P.panel = (...texts) => {
    const plane = panelWith(...texts);
    if (!plane) return null;
    const words = written.get(plane.canvas);
    const eye = P.eye();
    const away = sub(plane.middle, eye);
    const dist = len(away);
    const smallest = Math.min(...words.map((t) => t.size));
    return {
      middle: plane.middle, normal: plane.normal, w: plane.w, h: plane.h, dist,
      offGazeDeg: Math.acos(Math.min(1, dot(unit(away), P.gaze()))) / RAD,
      texts: words.map((t) => t.text),
      /** The smallest letters on it: how high they look, in degrees. */
      smallestTextDeg: Math.atan((smallest * plane.h) / plane.canvas.height / dist) / RAD,
      canvas: [plane.canvas.width, plane.canvas.height],
    };
  };
  P.all = () => planes().filter((p) => p.canvas).map((p) => ({ size: [p.canvas.width, p.canvas.height], texts: (written.get(p.canvas) ?? []).map((t) => t.text) }));
  P.textsOf = (...texts) => P.panel(...texts)?.texts ?? [];
  /** Where `text` stands on the panel with all of `on`, moved by `dx`, `dy` of its canvas; `nth` of those that say so. */
  P.find = (on, text, { dx = 0, dy = 0, nth = 0, edge = false } = {}) => {
    const plane = panelWith(...on);
    const word = plane && written.get(plane.canvas).filter((t) => t.text === text)[nth];
    return word ? spot(plane, word.x + (edge ? 0 : word.w / 2) + dx, word.y + dy) : null;
  };
  P.corner = (...on) => {
    const plane = panelWith(...on);
    return plane && spot(plane, plane.canvas.width - 22, plane.canvas.height - 22);
  };
  /** The share of a panel that something else in the room hides from the player's eyes. */
  P.covered = (...on) => {
    const plane = panelWith(...on);
    const eye = P.eye();
    const others = planes().filter((p) => p.mesh !== plane.mesh && p.w > 0.03 && p.h > 0.03 && len(sub(p.middle, plane.middle)) > 0.03);
    let hidden = 0;
    const N = 24;
    for (let i = 0; i < N * N; i++) {
      const at = add(add(plane.middle, plane.right, ((i % N) + 0.5) / N - 0.5), plane.up, (Math.floor(i / N) + 0.5) / N - 0.5);
      const dist = len(sub(at, eye));
      if (others.some((p) => (hit(p, eye, unit(sub(at, eye))) ?? Infinity) < dist - 0.005)) hidden++;
    }
    return hidden / (N * N);
  };

  // --- Hands ---
  const SHOULDER = { left: [-0.19, -0.24, 0.02], right: [0.19, -0.24, 0.02] };
  const hands = { left: null, right: null };
  /** `tremor`: how far the ray strays by itself; `jerk`: how far pressing moves it. In degrees. */
  let steadiness = { tremor: 0, jerk: 0 };
  P.steadiness = (next) => void (steadiness = next);
  P.bare = (on) => xr.hands(on);
  const rest = (side) => void (hands[side] = null);
  P.rest = rest;

  function pose(side) {
    const hand = hands[side];
    const c = xr[side];
    if (!hand) {
      // Hanging down beside the body, pointing at the floor.
      const p = add(xr.head.p, [side === 'left' ? -0.25 : 0.25, -0.75, 0.05]);
      const q = turn([1, 0, 0], -Math.PI / 2);
      c.gripSpace.pose = { p, q };
      c.targetRaySpace.pose = { p, q };
      return;
    }
    if (hand.fixed) return void ((c.gripSpace.pose = hand.fixed), (c.targetRaySpace.pose = hand.fixed));
    // Shaking that comes back to where it was meant to be (Ornstein-Uhlenbeck), at 72 steps a second.
    const keep = Math.exp(-1 / (72 * 0.12));
    hand.shake = hand.shake.map((v) => v * keep + gauss() * steadiness.tremor * Math.sqrt(1 - keep * keep));
    const to = toLocal(hand.at());
    const q = along(sub(to, hand.p), hand.roll);
    const [yaw, pitch] = hand.shake.map((v, i) => (v + hand.jerk[i]) * RAD);
    c.targetRaySpace.pose = { p: hand.p, q: times(q, times(turn([0, 1, 0], yaw), turn([1, 0, 0], pitch))) };
    // A wrist goes on from its forearm; a controller is held about 35 degrees steeper than it points.
    c.gripSpace.pose = c.hand ? { p: hand.p, q: along(sub(hand.p, hand.elbow), hand.roll) } : { p: add(hand.p, [0, -0.03, 0.04]), q: times(q, turn([1, 0, 0], -35 * RAD)) };
  }

  /**
   * Points a hand at what `at` gives, from where a bent arm has it: `reach` in metres before the shoulder, `low`
   * below it. `roll`, in degrees: how far the thumb of a bare hand is turned up from a palm that lies flat, or how far
   * the top of a controller leans inwards.
   */
  P.point = (side, at, { reach = 0.38, low = 0.12, out = 0, roll = xr[side].hand ? 40 : 0 } = {}) => {
    const shoulder = add(xr.head.p, rotate(turn([0, 1, 0], headYaw()), SHOULDER[side]));
    const forward = rotate(turn([0, 1, 0], headYaw()), [(side === 'left' ? -1 : 1) * out, -low, -reach]);
    const p = add(shoulder, forward);
    // The elbow hangs under the line from the shoulder to the hand, a little outwards.
    const elbow = add(add(shoulder, rotate(turn([0, 1, 0], headYaw()), [(side === 'left' ? -1 : 1) * 0.06, -0.26, -0.08])), forward, 0.05);
    const sign = side === 'left' ? -1 : 1;
    hands[side] = { at, p, elbow, roll: sign * roll * RAD, shake: [gauss() * steadiness.tremor, gauss() * steadiness.tremor], jerk: [0, 0] };
  };
  const headYaw = () => {
    const [x, , z] = rotate(xr.head.q, [0, 0, -1]);
    return Math.atan2(-x, -z);
  };
  const button = (side, on) => (xr[side].hand ? xr.pinch(side, on) : xr.trigger(side, on));
  /** Pressing pulls the ray off: mostly down, some of it before the button goes down. */
  const jolt = () => [gauss() * 0.4 * steadiness.jerk, -Math.abs(0.7 + 0.5 * gauss()) * steadiness.jerk];
  P.down = async (side) => {
    const j = jolt();
    hands[side].jolt = j;
    hands[side].jerk = j.map((v) => v * 0.4);
    await P.frames(1);
    button(side, true);
    await P.frames(2);
  };
  P.up = async (side) => {
    hands[side].jerk = (hands[side].jolt ?? [0, 0]).map((v) => v * 0.8);
    await P.frames(1);
    button(side, false);
    await P.frames(2);
    hands[side].jerk = [0, 0];
  };
  P.press = async (side, at, how) => {
    P.point(side, typeof at === 'function' ? at : () => at, how);
    await P.frames(2);
    await P.down(side);
    await P.up(side);
  };
  /** Takes hold at `from` and lets go at `to`. */
  P.drag = async (side, from, to, { steps = 12, grip = false, ...how } = {}) => {
    let k = 0;
    P.point(side, () => add(from, sub(to, from), k), how);
    await P.frames(2);
    if (grip) xr.grip(side, true), await P.frames(2);
    else await P.down(side);
    await during(steps, (now) => void (k = now));
    await P.frames(1);
    if (grip) xr.grip(side, false), await P.frames(2);
    else await P.up(side);
  };
  /** Turns the back of the left hand to the face, which opens the menu there. */
  P.raiseWrist = async () => {
    const p = add(xr.head.p, rotate(turn([0, 1, 0], headYaw()), [-0.16, -0.36, -0.36]));
    // The left controller's -X is out of the back of the hand.
    const toHead = unit(sub(xr.head.p, p));
    const axis = cross([-1, 0, 0], toHead);
    const w = 1 - toHead[0];
    const l = Math.hypot(...axis, w);
    hands.left = { fixed: { p, q: [...axis.map((v) => v / l), w / l] } };
    await P.frames(4);
    for (let i = 0; i < 40 && !diag().wristMenu; i++) await P.frames(1);
    await P.frames(8);
  };
  P.toWorld = toWorld;
  P.midpoint = (a, b, k = 0.5) => add(a, sub(b, a), k);
  P.add = add;
  P.each = each;
})();
