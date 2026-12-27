import { WebSocket } from 'ws';
import { CLOSE_REPLACED, isObject } from './protocol.js';

/**
 * @template {import('./protocol.js').PageOp} K
 * @typedef {import('./protocol.js').PageOps[K]['args']} OpArgs
 */
/**
 * @template {import('./protocol.js').PageOp} K
 * @typedef {import('./protocol.js').PageOps[K]['result']} OpResult
 */

export const NO_PAGE_MESSAGE =
  'No lobby page is connected. The player has to open the VR lobby in a browser on this computer and ' +
  'turn the agent on there. Ask them to do that, then try again.';

/** An op that failed. `code` is the page's own, or `no_page`, `page_gone` or `timeout` from here. */
export class PageError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'PageError';
    this.code = code;
  }
}

/** The one connected lobby page: sends it ops, matches up the replies, passes on its events. */
export class PageLink {
  /** @type {WebSocket | null} */
  #ws = null;
  #nextId = 1;
  /** @type {Map<number, { resolve: (result: any) => void, reject: (err: PageError) => void, timer: NodeJS.Timeout }>} */
  #pending = new Map();
  #timeoutMs;
  #onEvent;

  /**
   * @param {(message: Record<string, unknown>) => void} onEvent  Unsolicited `{ event }` frames.
   * @param {number} [timeoutMs]
   */
  constructor(onEvent, timeoutMs = 5000) {
    this.#onEvent = onEvent;
    this.#timeoutMs = timeoutMs;
  }

  get connected() {
    return this.#ws?.readyState === WebSocket.OPEN;
  }

  /** Makes `ws` the page, closing the previous one. @param {WebSocket} ws */
  attach(ws) {
    const old = this.#ws;
    this.#ws = ws;
    if (old) {
      this.#failPending('Another lobby page connected before this one answered. Try again.');
      old.close(CLOSE_REPLACED, 'replaced by another lobby page');
    }
    ws.on('message', (data, isBinary) => {
      if (this.#ws === ws && !isBinary) this.#receive(data.toString());
    });
    ws.on('close', () => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      this.#failPending('The lobby page went away before answering (closed or reloaded). Check with world_get.');
    });
  }

  /** @param {import('./protocol.js').AgentsEvent | import('./protocol.js').TranscriptEvent | import('./protocol.js').ChatEvent | import('./protocol.js').ChatHistoryEvent | import('./protocol.js').HostedEvent} message */
  notify(message) {
    if (this.connected) this.#ws?.send(JSON.stringify(message));
  }

  /**
   * @template {import('./protocol.js').PageOp} K
   * @param {K} op
   * @param {OpArgs<K>} args
   * @param {number} [timeoutMs]  For an op that takes longer than most.
   * @returns {Promise<OpResult<K>>}
   */
  request(op, args, timeoutMs = 0) {
    const ws = this.#ws;
    if (!ws || !this.connected) return Promise.reject(new PageError('no_page', NO_PAGE_MESSAGE));
    const id = this.#nextId++;
    const limitMs = Math.max(timeoutMs, this.#timeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new PageError(
            'timeout',
            `The lobby page did not answer "${op}" within ${limitMs / 1000} s. It may still be carried ` +
              'out: check with world_get before repeating it.',
          ),
        );
      }, limitMs);
      this.#pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, op, args }));
    });
  }

  /** @param {string} text */
  #receive(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!isObject(msg)) return;
    if (typeof msg.event === 'string') {
      this.#onEvent(msg);
      return;
    }
    const waiting = typeof msg.id === 'number' ? this.#pending.get(msg.id) : undefined;
    if (!waiting) return; // answered after its timeout, or not ours
    this.#pending.delete(/** @type {number} */ (msg.id));
    clearTimeout(waiting.timer);
    if (msg.ok === true) {
      waiting.resolve(msg.result);
    } else {
      const error = isObject(msg.error) ? msg.error : {};
      waiting.reject(new PageError(String(error.code ?? 'internal'), String(error.message ?? 'unknown page error')));
    }
  }

  /** @param {string} message */
  #failPending(message) {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const { reject, timer } of pending) {
      clearTimeout(timer);
      reject(new PageError('page_gone', message));
    }
  }
}
