import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_REQUEST_CHARS } from './protocol.js';

/**
 * Turns what the player says into text, with a program on this PC (`--stt-cmd`), a server
 * (`--stt-url`) or a module of the player's own that speaks any other protocol (`--stt-module`). A
 * recording is held in memory; only the program needs a file, which is readable by
 * this user alone and deleted as soon as the program is done with it.
 */

// The page records exactly this (web/src/audio/clip.ts).
const RATE = 16_000;
const MAX_SEC = 30;
const HEADER_BYTES = 44;
const MAX_WAV_BYTES = HEADER_BYTES + RATE * 2 * MAX_SEC;
const MAX_B64_CHARS = Math.ceil(MAX_WAV_BYTES / 3) * 4;

export const STT_TIMEOUT_MS = 60_000;
/** Recordings that may wait while one is being written down. */
const MAX_WAITING = 3;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_LOG_CHARS = 2000;

const NOT_CONFIGURED =
  'Speech is not set up. Start the lobby bridge with --stt-cmd, --stt-url or --stt-module (see --help); until then, type to your agent.';

/**
 * `message` is shown to the player. `code`: `stt_not_configured`, `stt_failed`, `stt_timeout`,
 * `stt_empty` (no words in it), `stt_busy` or `invalid`.
 */
export class SpeechError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'SpeechError';
    this.code = code;
  }
}

/** What a program or server printed, safe for a terminal. @param {string} text */
const printable = (text) => text.replace(/[^\P{C}\n\t]/gu, '').trim().slice(-MAX_LOG_CHARS);

/**
 * Splits a command into arguments, once, at start-up. Quotes ('…' or "…") keep spaces together. There is
 * no shell: `$`, `|`, `;`, `*` and the like are ordinary characters, and so is a backslash, as Windows
 * paths need, except for `\"` inside double quotes.
 * @param {string} text
 * @param {string} [flag]  The option it was given by, for what is said when it makes no sense.
 * @param {string} [file]  What `{file}` stands for.
 */
export function parseCommand(text, flag = '--stt-cmd', file = 'the name of the recording') {
  /** @type {string[]} */
  const argv = [];
  /** @type {string | null} */
  let word = null;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && c === '\\' && text[i + 1] === '"') word += text[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      word ??= '';
    } else if (/\s/.test(c)) {
      if (word !== null) argv.push(word);
      word = null;
    } else {
      word = (word ?? '') + c;
    }
  }
  if (quote) throw new Error(`${flag} has a ${quote} that is never closed`);
  if (word !== null) argv.push(word);
  if (!argv[0]) throw new Error(`${flag} is empty`);
  if (argv[0].includes('{file}')) throw new Error(`${flag} has to start with the program, not with {file}`);
  if (!argv.some((arg) => arg.includes('{file}'))) throw new Error(`${flag} needs {file} where ${file} belongs`);
  return argv;
}

/**
 * The recording in a `speech` frame. Anything but the one format the page sends is refused before a
 * program or a server gets to see it.
 * @param {unknown} b64
 * @returns {Buffer}
 */
export function readSpeechWav(b64) {
  if (typeof b64 !== 'string' || b64.length > MAX_B64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new SpeechError('invalid', 'The recording did not arrive in one piece. Try again.');
  }
  const wav = Buffer.from(b64, 'base64');
  const data = wav.length - HEADER_BYTES;
  const ok =
    data > 0 &&
    data % 2 === 0 &&
    wav.length <= MAX_WAV_BYTES &&
    wav.toString('latin1', 0, 4) === 'RIFF' &&
    wav.readUInt32LE(4) === wav.length - 8 &&
    wav.toString('latin1', 8, 16) === 'WAVEfmt ' &&
    wav.readUInt32LE(16) === 16 &&
    wav.readUInt16LE(20) === 1 && // PCM
    wav.readUInt16LE(22) === 1 && // mono
    wav.readUInt32LE(24) === RATE &&
    wav.readUInt32LE(28) === RATE * 2 &&
    wav.readUInt16LE(32) === 2 &&
    wav.readUInt16LE(34) === 16 &&
    wav.toString('latin1', 36, 40) === 'data' &&
    wav.readUInt32LE(40) === data;
  if (!ok) throw new SpeechError('invalid', 'The recording is not in the format this bridge takes. Reload the lobby page.');
  return wav;
}

/**
 * What a transcriber printed, as one request: without time stamps, line breaks and control characters.
 * Empty when all it heard was a sound (`[BLANK_AUDIO]`, `(music)`).
 * @param {string} raw
 */
export function cleanTranscript(raw) {
  const text = raw
    .replace(/^\s*\[[\d:.,]+ *--> *[\d:.,]+\]/gm, ' ')
    .replace(/[\p{C}\s]+/gu, ' ')
    .trim();
  return /^(\[[^\]]*\]|\([^)]*\)| )*$/.test(text) ? '' : text.slice(0, MAX_REQUEST_CHARS);
}

/**
 * @typedef {(wav: Buffer, signal: AbortSignal) => Promise<string>} Backend  Rejects once `signal` aborts.
 */

/**
 * @param {string[]} argv @param {(line: string) => void} log
 * @returns {Backend}
 */
function commandBackend(argv, log) {
  return async (wav, signal) => {
    const dir = await mkdtemp(join(tmpdir(), 'lobby-speech-')); // 0700
    try {
      const file = join(dir, 'speech.wav');
      await writeFile(file, wav, { mode: 0o600, flag: 'wx' });
      return await run(argv.map((arg) => arg.replaceAll('{file}', () => file)), log, signal);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((err) =>
        log(`Could not delete the recording in ${dir}: ${err.message}`),
      );
    }
  };
}

/**
 * @param {string[]} argv @param {(line: string) => void} log @param {AbortSignal} signal
 * @returns {Promise<string>}
 */
function run([program, ...args], log, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const { LOBBY_STT_KEY: _key, ...env } = process.env;
    const child = spawn(program, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    /** @type {Buffer[]} */
    const out = [];
    let outBytes = 0;
    let err = '';
    child.stdout.on('data', (/** @type {Buffer} */ d) => {
      if (outBytes < MAX_OUTPUT_BYTES) out.push(d);
      outBytes += d.length;
    });
    child.stderr.on('data', (/** @type {Buffer} */ d) => (err = (err + d.toString('utf8')).slice(-2 * MAX_LOG_CHARS)));
    const stop = () => {
      child.kill('SIGKILL');
      // Something it started may still hold them open.
      child.stdout.destroy();
      child.stderr.destroy();
    };
    signal.addEventListener('abort', stop, { once: true });
    const done = () => {
      signal.removeEventListener('abort', stop);
      if (printable(err)) log(`Speech command says: ${printable(err)}`);
    };
    child.on('error', (e) => {
      done();
      reject(new Error(`could not start ${JSON.stringify(program)}: ${e.message}`));
    });
    child.on('close', (code, killedBy) => {
      done();
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0) reject(new Error(`the command ended with ${killedBy ?? `code ${code}`}`));
      else resolve(Buffer.concat(out).subarray(0, MAX_OUTPUT_BYTES).toString('utf8'));
    });
  });
}

/**
 * @param {URL} url @param {string | undefined} model @param {string | undefined} key
 * @returns {Backend}
 */
function serverBackend(url, model, key) {
  return async (wav, signal) => {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav');
    if (model) form.set('model', model);
    const res = await fetch(url, {
      method: 'POST',
      body: form,
      headers: { Accept: 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      redirect: 'error', // neither the recording nor the key goes anywhere the player did not name
      signal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`the server answered ${res.status}`);
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (res.body ?? []))) {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) throw new Error('the server sent too much');
      chunks.push(chunk);
    }
    /** @type {unknown} */
    let answer;
    try {
      answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new Error('the server did not answer in JSON');
    }
    const text = /** @type {{ text?: unknown } | null} */ (answer)?.text;
    if (typeof text !== 'string') throw new Error('the server answered without a "text"');
    return text;
  };
}

/**
 * What `--stt-module` names: a function that gets the recording (16 kHz mono 16-bit WAV, with its header)
 * and answers with what was said, as a string or as `{ text }`. How it gets there is its own business.
 * `signal` aborts when the time is up or the bridge stops; `key` is `LOBBY_STT_KEY` and `model` is
 * `--stt-model`, if given; `log` writes a line to the bridge's window.
 * @typedef {{ signal: AbortSignal, key?: string, model?: string, log: (line: string) => void }} SpeechModuleContext
 * @typedef {(wav: Buffer, context: SpeechModuleContext) => string | { text: string } | Promise<string | { text: string }>} SpeechModuleFn
 * @typedef {{ path: string, transcribe: SpeechModuleFn }} SpeechModule
 */

/**
 * Loads the module behind `--stt-module`, at start-up. It runs inside the bridge, with all the bridge may do.
 * @param {string} file
 * @returns {Promise<SpeechModule>}
 */
export async function loadSpeechModule(file) {
  if (!file) throw new Error('--stt-module needs the name of a JavaScript file');
  const path = resolve(file);
  let loaded;
  try {
    loaded = await import(pathToFileURL(path).href);
  } catch (err) {
    throw new Error(`--stt-module could not load ${JSON.stringify(path)}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const transcribe = loaded.default;
  if (typeof transcribe !== 'function') {
    throw new Error(`--stt-module: ${JSON.stringify(path)} has to export a function as its default: export default async (wav, { signal }) => 'the text'`);
  }
  return { path, transcribe };
}

/**
 * @param {SpeechModuleFn} transcribe @param {string | undefined} model @param {string | undefined} key
 * @param {(line: string) => void} log
 * @returns {Backend}
 */
function moduleBackend(transcribe, model, key, log) {
  const say = (/** @type {unknown} */ line) => log(`Speech module says: ${printable(String(line))}`);
  return (wav, signal) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      // A module that does not watch the signal must not keep the next recording waiting.
      const stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
      Promise.resolve()
        .then(() => transcribe(wav, { signal, key, model, log: say }))
        .then((answer) => {
          const text = typeof answer === 'string' ? answer : /** @type {{ text?: unknown } | null} */ (answer)?.text;
          if (typeof text !== 'string') throw new Error('the module answered without a text');
          resolve(text);
        })
        .catch(reject)
        .finally(() => signal.removeEventListener('abort', stop));
    });
}

/** @param {string} text */
function parseServer(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`--stt-url needs an address such as http://127.0.0.1:8080/inference, got ${JSON.stringify(text)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('--stt-url has to start with http:// or https://');
  if (url.username || url.password) throw new Error('--stt-url must not contain a password. Put a key in the environment as LOBBY_STT_KEY');
  return url;
}

/**
 * Throws when the settings make no sense, so that it shows at start-up and not at the first word.
 * @param {object} [opts]
 * @param {string} [opts.cmd]  `--stt-cmd`
 * @param {string} [opts.url]  `--stt-url`
 * @param {SpeechModule} [opts.module]  `--stt-module`, from `loadSpeechModule`
 * @param {string} [opts.model]  `--stt-model`
 * @param {string} [opts.key]  `LOBBY_STT_KEY`; never logged.
 * @param {(line: string) => void} [opts.log]
 * @param {number} [opts.timeoutMs]
 */
export function createTranscriber({ cmd, url, module, model, key, log = () => {}, timeoutMs = STT_TIMEOUT_MS } = {}) {
  if ([cmd, url, module].filter((way) => way !== undefined).length > 1) {
    throw new Error('Use only one of --stt-cmd, --stt-url and --stt-module, not several');
  }
  if (model !== undefined && url === undefined && module === undefined) throw new Error('--stt-model goes with --stt-url or --stt-module');
  /** @type {Backend | null} */
  let backend = null;
  /** @type {string | null} */
  let about = null;
  if (cmd !== undefined) {
    const argv = parseCommand(cmd);
    backend = commandBackend(argv, log);
    about = `Speech is written down by ${JSON.stringify(argv[0])} on this computer.`;
  } else if (url !== undefined) {
    const server = parseServer(url);
    backend = serverBackend(server, model, key);
    about = `Speech is sent to ${server.origin} to be written down.`;
  } else if (module !== undefined) {
    backend = moduleBackend(module.transcribe, model, key, log);
    about = `Speech is handed to the module ${JSON.stringify(module.path)}; where your voice goes from there is up to it.`;
  }

  const closing = new AbortController();
  /** One at a time: a speech model takes all the processor it can get. */
  let last = Promise.resolve();
  let waiting = 0;

  /** @param {Buffer} wav */
  const attempt = async (wav) => {
    // Not AbortSignal.timeout(): its timer does not keep the process up. With nothing else open, the program would
    // end before the time is up, and nobody would get an answer.
    const late = new AbortController();
    const clock = setTimeout(() => late.abort(new Error('the time is up')), timeoutMs);
    try {
      return await /** @type {Backend} */ (backend)(wav, AbortSignal.any([late.signal, closing.signal]));
    } catch (err) {
      if (late.signal.aborted) {
        log(`Speech was not written down within ${timeoutMs / 1000} s.`);
        throw new SpeechError('stt_timeout', 'Writing down what you said took too long. Say less at once, or use a smaller speech model.');
      }
      // The details are for whoever runs the bridge; `cause` is where fetch keeps them.
      const { message, cause } = /** @type {Error} */ (err);
      log(`Speech could not be written down: ${printable(cause instanceof Error ? `${message}: ${cause.message}` : message)}`);
      throw new SpeechError('stt_failed', 'What you said could not be written down. The lobby bridge\'s window says why.');
    } finally {
      clearTimeout(clock);
    }
  };

  return {
    /** For the bridge's window; null when speech is not set up. */
    about,

    /**
     * The words in a `speech` frame's `audio_b64`. Rejects with a `SpeechError` for the player.
     * @param {unknown} audioB64
     * @returns {Promise<string>}
     */
    async transcribe(audioB64) {
      if (!backend) throw new SpeechError('stt_not_configured', NOT_CONFIGURED);
      const wav = readSpeechWav(audioB64);
      if (waiting > MAX_WAITING) throw new SpeechError('stt_busy', 'Still writing down what you said before. Wait a moment, then say it again.');
      waiting++;
      const turn = last.then(() => attempt(wav));
      last = turn.then(
        () => void waiting--,
        () => void waiting--,
      );
      const text = cleanTranscript(await turn);
      if (!text) throw new SpeechError('stt_empty', 'No words were heard. Try again, a little louder.');
      return text;
    },

    /** Stops what is running and waits until its recording is deleted. */
    async close() {
      closing.abort(new Error('the bridge is stopping'));
      await last;
    },
  };
}

/** @typedef {ReturnType<typeof createTranscriber>} Transcriber */
