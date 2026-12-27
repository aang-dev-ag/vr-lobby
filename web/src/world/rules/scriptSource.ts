/** The texts that make up a script's sandbox. Kept apart from the DOM so that tests can run them. */
import shim from './workerShim.js?raw';

const PREAMBLE = 'self.__run(async (world) => { "use strict";';
/** Lines of the worker's program in front of the first line of the agent's script. */
export const LINES_BEFORE_SCRIPT = `${shim}\n${PREAMBLE}`.split('\n').length;

/**
 * The worker's program. The script becomes the body of an async function, so it can use `await`
 * at its top level. One that closes that function early only gets to the rest of the same sandbox.
 */
export function buildWorkerSource(script: string): string {
  return `${shim.replace('__LINES_BEFORE__', String(LINES_BEFORE_SCRIPT))}\n${PREAMBLE}\n${script}\n});\n`;
}

/** Longest message, and most of them and of their characters in a second, a script may send. */
const MAX_MESSAGE_CHARS = 512 * 1024;
const MAX_MESSAGES_PER_SEC = 500;
const MAX_CHARS_PER_SEC = 2 * 1024 * 1024;

/**
 * The only script the frame's document may run (its policy names the hash). It starts the worker
 * and passes strings between it and the page, and cuts off a worker that floods it: the page
 * itself should not have to deal with that.
 */
export const FRAME_SCRIPT = `
addEventListener('message', (hello) => {
  const port = hello.ports[0];
  const fail = (reason) => port.postMessage({ failed: reason });
  let worker, since = 0, count = 0, chars = 0;
  try {
    const url = URL.createObjectURL(new Blob([hello.data], { type: 'text/javascript' }));
    worker = new Worker(url);
  } catch (err) {
    fail('this browser does not start the sandbox: ' + err);
    return;
  }
  worker.onmessage = ({ data }) => {
    const now = performance.now();
    if (now - since > 1000) { since = now; count = 0; chars = 0; }
    count++;
    const text = typeof data === 'string';
    const length = text ? data.length : 0;
    chars += length;
    if (length > ${MAX_MESSAGE_CHARS} || count > ${MAX_MESSAGES_PER_SEC} || chars > ${MAX_CHARS_PER_SEC}) {
      worker.terminate();
      worker.onmessage = null;
      fail('it sent too much too fast');
      return;
    }
    if (text) port.postMessage(data);
  };
  worker.onerror = (err) => {
    err.preventDefault();
    port.postMessage({ failed: err.message || 'the script could not be started', line: err.lineno });
  };
  port.onmessage = ({ data }) => worker.postMessage(data);
}, { once: true });
`;

/** SHA-256 of `FRAME_SCRIPT` in base64; a unit test shows the right one when the script changes. */
export const FRAME_SCRIPT_HASH = 'wOFuKWsAowxKaJGnBliZSgTItadqXKyPeKzuJIeK4Ok=';

/**
 * No network, no storage, no frames, no `eval`: only the script above and workers made from blobs,
 * which inherit this policy. The frame's `sandbox` attribute adds an origin that is like no other.
 */
export const FRAME_POLICY = `default-src 'none'; script-src 'sha256-${FRAME_SCRIPT_HASH}'; worker-src blob:; base-uri 'none'; form-action 'none'`;

export const FRAME_HTML = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}"><script>${FRAME_SCRIPT}</script>`;
