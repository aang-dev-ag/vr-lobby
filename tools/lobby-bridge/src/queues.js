/** @typedef {import('./protocol.js').PlayerRequest} PlayerRequest */

/**
 * Player requests on their way to an agent. Every request goes to exactly one caller, oldest
 * request to the caller that has waited longest.
 */
export class RequestQueue {
  /** @type {PlayerRequest[]} */
  #items = [];
  /** @type {Array<(request: PlayerRequest) => void>} */
  #waiting = [];
  #limit;

  /** @param {number} [limit] */
  constructor(limit = 50) {
    this.#limit = limit;
  }

  get size() {
    return this.#items.length;
  }

  /**
   * Returns false when the queue was full and its oldest request had to go.
   * @param {PlayerRequest} request
   */
  push(request) {
    const next = this.#waiting.shift();
    if (next) {
      next(request);
      return true;
    }
    this.#items.push(request);
    if (this.#items.length <= this.#limit) return true;
    this.#items.shift();
    return false;
  }

  /**
   * The next request, or null after `timeoutMs` or once `signal` aborts. A caller that has gone
   * away must abort, or the next request would be handed to nobody.
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   * @returns {Promise<PlayerRequest | null>}
   */
  next(timeoutMs, signal) {
    if (signal?.aborted) return Promise.resolve(null);
    const ready = this.#items.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve) => {
      /** @param {PlayerRequest | null} request */
      const finish = (request) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', giveUp);
        resolve(request);
      };
      const giveUp = () => {
        const at = this.#waiting.indexOf(finish);
        if (at >= 0) this.#waiting.splice(at, 1);
        finish(null);
      };
      const timer = setTimeout(giveUp, timeoutMs);
      signal?.addEventListener('abort', giveUp);
      this.#waiting.push(finish);
    });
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
