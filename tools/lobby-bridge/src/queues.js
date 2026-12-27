/** @typedef {import('./protocol.js').PlayerRequest} PlayerRequest */

/**
 * Player requests on their way to an agent. Every request goes to exactly one caller: one that the
 * player addressed to an agent only to that agent, any other to the caller that has waited longest.
 */
export class RequestQueue {
  /** @type {Array<{ request: PlayerRequest, to: string | undefined }>} */
  #items = [];
  /** @type {Array<{ finish: (request: PlayerRequest) => void, agent: string | undefined }>} */
  #waiting = [];
  #limit;
  #hooks;

  /**
   * @param {number} [limit]
   * @param {object} [hooks]
   * @param {(request: PlayerRequest, agent: string | undefined) => void} [hooks.onTaken]  A caller got it.
   * @param {(request: PlayerRequest) => void} [hooks.onLost]  The queue was full and it was the oldest.
   * @param {() => void} [hooks.onWaiting]  Who is waiting has changed.
   */
  constructor(limit = 50, hooks = {}) {
    this.#limit = limit;
    this.#hooks = hooks;
  }

  get size() {
    return this.#items.length;
  }

  /** Whether `agent` is waiting for a request now. @param {string} agent */
  isWaiting(agent) {
    return this.#waiting.some((w) => w.agent === agent);
  }

  /**
   * Returns false when the queue was full and its oldest request had to go.
   * @param {PlayerRequest} request
   * @param {string} [to]  Id of the only agent that may have it.
   */
  push(request, to) {
    const at = this.#waiting.findIndex((w) => to === undefined || w.agent === to);
    if (at >= 0) {
      const [next] = this.#waiting.splice(at, 1);
      next.finish(request);
      return true;
    }
    this.#items.push({ request, to });
    if (this.#items.length <= this.#limit) return true;
    const lost = this.#items.shift();
    if (lost) this.#hooks.onLost?.(lost.request);
    return false;
  }

  /**
   * The next request, or null after `timeoutMs` or once `signal` aborts. A caller that has gone
   * away must abort, or the next request would be handed to nobody.
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @param {string} [agent]  Who is asking; without it, only requests for any agent are given out.
   * @returns {Promise<PlayerRequest | null>}
   */
  next(timeoutMs, signal, agent) {
    if (signal?.aborted) return Promise.resolve(null);
    const at = this.#items.findIndex((item) => item.to === undefined || item.to === agent);
    if (at >= 0) {
      const [{ request }] = this.#items.splice(at, 1);
      this.#hooks.onTaken?.(request, agent);
      return Promise.resolve(request);
    }
    return new Promise((resolve) => {
      /** @param {PlayerRequest | null} request */
      const settle = (request) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        if (request) this.#hooks.onTaken?.(request, agent);
        this.#hooks.onWaiting?.();
        resolve(request);
      };
      const entry = { finish: settle, agent };
      const giveUp = () => {
        const i = this.#waiting.indexOf(entry);
        if (i >= 0) this.#waiting.splice(i, 1);
        settle(null);
      };
      const timer = setTimeout(giveUp, timeoutMs);
      signal?.addEventListener('abort', giveUp);
      this.#waiting.push(entry);
      this.#hooks.onWaiting?.();
    });
  }

  /**
   * Takes out the requests addressed to an agent that has left, and returns them.
   * @param {string} agent
   */
  forget(agent) {
    const lost = this.#items.filter((item) => item.to === agent).map((item) => item.request);
    this.#items = this.#items.filter((item) => item.to !== agent);
    return lost;
  }
}

/**
 * The most recent `limit` items; older ones are dropped and counted.
 * @template T
 */
export class EventRing {
  /** @type {T[]} */
  #items = [];
  #dropped = 0;
  #limit;

  /** @param {number} [limit] */
  constructor(limit = 500) {
    this.#limit = limit;
  }

  get size() {
    return this.#items.length;
  }

  /** @param {T} item */
  push(item) {
    this.#items.push(item);
    if (this.#items.length > this.#limit) {
      this.#items.shift();
      this.#dropped++;
    }
  }

  /**
   * Takes out up to `max` items, oldest first. `dropped` counts those lost since the last call,
   * `remaining` those still waiting.
   * @param {number} max
   */
  drain(max) {
    const events = this.#items.splice(0, max);
    const dropped = this.#dropped;
    this.#dropped = 0;
    return { events, dropped, remaining: this.#items.length };
  }
}
