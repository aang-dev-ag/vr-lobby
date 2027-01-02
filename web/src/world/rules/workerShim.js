// The first part of every script's worker: makes the `world` object out of messages. Loaded as
// text (`?raw`), put in front of the agent's script by scriptSource.ts and run only inside the
// sandbox, so it uses nothing from the page. It is a convenience for the script, not a guard: the
// script shares this scope and could change anything in it. What protects the page is the frame's
// policy and that scriptSet.ts checks every message.
'use strict';
(() => {
  // Answers "is not defined" at once instead of a puzzling network error later.
  for (const name of [
    'fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource', 'importScripts',
    'Worker', 'SharedWorker', 'BroadcastChannel', 'indexedDB', 'caches',
  ]) {
    try {
      delete self[name];
    } catch {
      // The policy refuses it anyway.
    }
  }

  /** Lines in front of the agent's own first one. */
  const LINES_BEFORE = __LINES_BEFORE__;
  const VAR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
  const MAX_VARS = 64;
  const MAX_VAR_CHARS = 200;
  const MAX_TEXT = 500;
  const BUSY_EVERY_MS = 250;
  const post = self.postMessage.bind(self);
  const send = (message) => post(JSON.stringify(message));

  const entities = new Map();
  const handlers = new Map();
  const waiting = new Map();
  let physics = null;
  let players = null;
  let peerId = 0;
  let shared = false;
  let home = true;
  let started = null;
  let time = 0;
  /** The thing of the event being handled, until the handler first waits. */
  let about;
  let nextCall = 1;
  /** What the page was last told: without a handler for "tick" it sends none while nothing happens. */
  let sentTick = false;
  /** Errors since something last went well. */
  let streak = 0;

  // --- Out: everything done in one go leaves in one message ---

  let out = null;
  const outbox = () => {
    if (!out) {
      out = { t: 'out', calls: [], poses: {}, log: [] };
      queueMicrotask(flush);
    }
    return out;
  };
  function flush() {
    const message = out;
    out = null;
    if (message) send(message);
  }

  function noteTick() {
    const wanted = (handlers.get('tick')?.size ?? 0) > 0;
    if (wanted === sentTick) return;
    sentTick = wanted;
    outbox().tick = wanted;
  }

  function call(op, args) {
    const id = nextCall++;
    const failed = new Error('failed'); // Made here for the line the call is on.
    outbox().calls.push([id, op, args]);
    return new Promise((resolve, reject) => waiting.set(id, { resolve, reject, failed, args, entity: !op.startsWith('puppet_') }));
  }

  const text = (v) => {
    if (typeof v === 'string') return v;
    if (v instanceof Error) return describe(v);
    try {
      return JSON.stringify(v) ?? String(v);
    } catch {
      return String(v);
    }
  };

  /** The error with the line of the agent's script it came from, if that can be told. */
  function describe(err) {
    if (!(err instanceof Error)) return `threw ${text(err)}`;
    let line = 0;
    for (const [, n] of String(err.stack ?? '').matchAll(/:(\d+):\d+\)?$/gm)) {
      if (Number(n) > LINES_BEFORE) {
        line = Number(n) - LINES_BEFORE;
        break;
      }
    }
    return `${err.name}: ${err.message}${line ? ` (line ${line})` : ''}`;
  }

  function report(err, where) {
    streak++;
    send({ t: 'error', message: `${where}${describe(err)}`.slice(0, MAX_TEXT), streak });
  }

  /** Runs a handler; a failing one must not stop the others. */
  function run(fn, arg, where) {
    try {
      const result = fn(arg);
      if (result && typeof result.then === 'function') {
        result.then(() => { streak = 0; }, (err) => report(err, where));
      } else {
        streak = 0;
      }
    } catch (err) {
      report(err, where);
    }
  }

  function fire(name, event) {
    about = event?.id;
    for (const fn of [...(handlers.get(name) ?? [])]) run(fn, event, `on "${name}": `);
    about = undefined;
  }

  // --- The API ---

  const copy = (e) => ({ ...e, pos: [...e.pos], rot: [...e.rot] });

  const vars = {};
  const varsView = new Proxy(vars, {
    set(target, name, value) {
      if (typeof name !== 'string' || !VAR_NAME.test(name)) {
        throw new TypeError(`world.vars: ${String(name)} is not a valid name; use letters, digits and "_", starting with a letter`);
      }
      const ok = typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) ||
        (typeof value === 'string' && [...value].length <= MAX_VAR_CHARS);
      if (!ok) {
        throw new TypeError(`world.vars.${name} must be a number, true/false or text of at most ${MAX_VAR_CHARS} characters; keep anything else in a variable of your own`);
      }
      if (!Object.hasOwn(target, name) && Object.keys(target).length >= MAX_VARS) {
        throw new RangeError(`world.vars holds at most ${MAX_VARS} variables`);
      }
      target[name] = value;
      outbox().vars = vars;
      return true;
    },
    deleteProperty(target, name) {
      delete target[name];
      outbox().vars = vars;
      return true;
    },
  });

  const log = (...parts) => {
    const lines = outbox().log;
    if (lines.length < 100) lines.push(parts.map(text).join(' ').slice(0, MAX_TEXT));
  };

  const world = Object.freeze({
    /** Which player this script belongs to: 0 or 1. */
    get peerId() {
      return peerId;
    },
    /** Loaded as shared: the friend's page runs a copy of this script. */
    get shared() {
      return shared;
    },
    /** True on the page whose agent loaded the script, false in the copy on the friend's page. */
    get home() {
      return home;
    },
    get physics() {
      return structuredClone(physics);
    },
    vars: varsView,
    on(name, fn) {
      if (typeof name !== 'string' || typeof fn !== 'function') {
        throw new TypeError('world.on needs the name of an event and a function, as in world.on("tick", ({ dt }) => { … })');
      }
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(fn);
      noteTick();
      // Registered after an `await`, when the start is over.
      if (name === 'start' && started) run(fn, started, 'on "start": ');
      return () => {
        const removed = handlers.get(name).delete(fn);
        noteTick();
        return removed;
      };
    },
    get(id) {
      const e = entities.get(id);
      return e && copy(e);
    },
    entities(tag) {
      const all = [];
      for (const e of entities.values()) if (tag === undefined || e.tags?.includes(tag)) all.push(copy(e));
      return all;
    },
    audioZones() {
      const all = [];
      for (const e of entities.values()) if (e.audio_zone) all.push(copy(e));
      return all;
    },
    players() {
      if (!players?.live) {
        players = { live: true, value: players?.value ?? null };
        outbox().players = true;
      }
      return structuredClone(players.value);
    },
    /**
     * Asks the agent whose body the puppet is to take a turn: `text` is what it is told, as from this rule set and
     * not from the player. A few times a minute at most. The promise is kept when it was sent, not when the agent is done.
     */
    wake: (puppet, text) => call('wake', { puppet, text }),
    /** The puppets of both players, as in world.players().puppets; empty until the first answer has come. */
    puppets() {
      return this.players()?.puppets ?? [];
    },
    /** Heads in the room that this script moves: docs/EMBODIED-AGENTS.md. Every call names the puppet by its id. */
    puppet: Object.freeze({
      spawn: (spec) => call('puppet_spawn', { ...spec }),
      /** Sets it gliding and answers at once; where it is shows in world.puppets(). */
      move: (id, pos, speed) => call('puppet_move', { id, pos, speed }),
      look: (id, at) => call('puppet_look', { id, at }),
      /** Puts it there now, for a script that steers it every tick. */
      pose: (id, pos, rot) => call('puppet_pose', { id, pos, rot }),
      remove: (id) => call('puppet_remove', { id }),
      /** Takes an entity into a hand, going to it first if need be; the promise is kept when it has it. `hand`: 'left' or 'right'. */
      grab: (id, entity, hand) => call('puppet_grab', { id, entity, hand }),
      /** Lets go, where the hand is or put down at `at`. */
      release: (id, { hand, at } = {}) => call('puppet_release', { id, hand, at }),
      /** Throws what a hand holds for it to come down at `at`. */
      throw: (id, at, { hand, speed } = {}) => call('puppet_throw', { id, at, hand, speed }),
      /** Holds a hand out to a point, and what it holds with it; `at` null: back to its side. */
      reach: (id, at, hand) => call('puppet_reach', { id, at: at ?? null, hand }),
      /** From now on it catches these by itself: { entities, tag, hand, move, speed }. null: nothing any more. */
      catch: (id, order) => call('puppet_catch', { id, order: order ?? null }),
      /** What it perceives: { things, players, puppets }, each with dist and bearing. question: { radius, tag, max }. */
      sense: (id, question) => call('puppet_sense', { id, question: question ?? {} }),
    }),
    /**
     * Windows of this set, for its own player: they close when it ends. `code` is a program as for the tool `window_show`;
     * an EventButton in it reaches `world.on`. `on`: the thing the window stands above and follows (matching its +Z facing
     * by default; pass `billboard: true` only to face each viewer every frame).
     */
    window: Object.freeze({
      show: (id, code, { on, place, billboard } = {}) => call('window_show', { id, code, on, place, billboard }),
      /** Only the statements that change. Fails with `not_found` once the player has closed it. */
      patch: (id, code) => call('window_patch', { id, code }),
      close: (id) => call('window_close', { id }),
    }),
    spawn: (spec) => call('spawn', { spec }),
    update: (id, patch) => call('update', { id, patch }),
    remove: (id) => call('remove', { id }),
    /** Up to 500 in one call. Answers with how many; they are in world.get() and world.entities() from the next event on. */
    spawnMany: (specs) => call('spawn_many', { specs }),
    removeMany: (ids) => call('remove_many', { ids }),
    setPhysics: (config) => call('physics', { physics: config }),
    /** Shown to a player near what it is about: `at`, else the thing of the event at hand, else the set's things. */
    say: (words, { at } = {}) => call('say', { text: String(words), ...(at === undefined ? {} : { at }), ...(about === undefined ? {} : { about }) }),
    /** `emit('goal', { id, other, data })`, or the whole event as one object. */
    emit: (name, more) => call('emit', { event: typeof name === 'object' ? name : { ...more, name } }),
    play: (id) => call('play', { id }),
    stop: (id) => call('stop', { id }),
    /** Poses go out together at the end of the tick; the last one for an entity counts. */
    setPose(id, pos, rot) {
      const e = entities.get(id);
      const turn = rot ?? e?.rot ?? [0, 0, 0, 1];
      const good = (v, n) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
      if (!good(pos, 3) || !good(turn, 4)) {
        throw new TypeError(`world.setPose(${JSON.stringify(id)}): needs [x, y, z] and, if given, a quaternion [x, y, z, w] of finite numbers`);
      }
      outbox().poses[id] = [...pos, ...turn];
      if (e) {
        e.pos = [...pos];
        e.rot = [...turn];
      }
    },
    log,
  });

  // What many scripts reach for out of habit.
  if (self.console) for (const name of ['log', 'info', 'warn', 'error', 'debug']) self.console[name] = log;

  // --- In ---

  function applyBatch(m) {
    if (m.clear) entities.clear();
    for (const id of m.gone) entities.delete(id);
    for (const e of m.up) entities.set(e.id, e);
    for (const [id, p] of m.poses) {
      const e = entities.get(id);
      if (!e) continue;
      e.pos = p.slice(0, 3);
      e.rot = p.slice(3);
    }
    if (m.physics) physics = m.physics;
    if (m.players && players) players.value = m.players;
    // Time that passed while there was nothing to send.
    if (m.idle) time += m.idle;
    // A long batch says between two events that it is getting on, so that the page does not take a backlog for an
    // endless loop. A handler that never ends says nothing.
    let said = Date.now();
    for (const event of m.events) {
      if (event.name === 'start') started = event;
      fire(event.name, event);
      if (Date.now() - said >= BUSY_EVERY_MS) {
        said = Date.now();
        send({ t: 'busy' });
      }
    }
    if (m.dt !== undefined) {
      time += m.dt;
      fire('tick', { dt: m.dt, time });
    }
    // Before the acknowledgement, so that the page has the results when it sends more.
    flush();
    send({ t: 'done', n: m.n });
  }

  self.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 'ping') {
      send({ t: 'pong', k: m.k });
    } else if (m.t === 'batch') {
      applyBatch(m);
    } else if (m.t === 'results') {
      for (const [id, ok, value] of m.results) {
        const w = waiting.get(id);
        waiting.delete(id);
        if (!w) continue;
        if (ok) {
          // An entity as it is now goes into the copy kept here; a puppet is not one.
          if (w.entity && value?.id && value.pos) {
            // What the script moves with setPose is where it last put it, not on the way there.
            const had = entities.get(value.id);
            if (had && w.args.patch && !w.args.patch.pos && !w.args.patch.rot) {
              value.pos = had.pos;
              value.rot = had.rot;
            }
            entities.set(value.id, value);
          }
          w.resolve(w.entity && value?.id && value.pos ? copy(value) : value);
        } else {
          w.failed.message = value.message;
          w.failed.name = 'WorldError';
          w.failed.code = value.code;
          w.reject(w.failed);
        }
      }
    } else if (m.t === 'init') {
      peerId = m.peer_id;
      shared = m.shared === true;
      home = m.home !== false;
      physics = m.physics;
      players = { live: false, value: m.players };
      for (const e of m.entities) entities.set(e.id, e);
      Object.assign(vars, m.vars);
      begin();
    }
  });
  self.addEventListener('unhandledrejection', (ev) => {
    ev.preventDefault();
    report(ev.reason, '');
  });

  let main = null;
  /** Called at the end of the program, with the agent's script as a function. */
  self.__run = (script) => {
    delete self.__run;
    main = script;
    send({ t: 'up' });
  };

  function begin() {
    let over = false;
    const ready = (message) => {
      if (over) return;
      over = true;
      flush();
      send(message);
    };
    let result;
    try {
      result = main(world);
    } catch (err) {
      ready({ t: 'failed', message: describe(err) });
      return;
    }
    result.then(
      () => ready({ t: 'ready' }),
      (err) => (over ? report(err, '') : ready({ t: 'failed', message: describe(err) })),
    );
    // A script may wait for something at its top level; its handlers so far work meanwhile.
    setTimeout(() => ready({ t: 'ready' }), 250);
  }
})();
