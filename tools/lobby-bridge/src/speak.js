import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sniffAsset } from './assets.js';
import { parseCommand } from './transcribe.js';

/**
 * Gives an agent a voice: turns what it says into sound, with a program on this PC (`--tts-cmd`) or
 * a server (`--tts-url`), as `transcribe.js` turns the player's voice into text. The page plays the
 * sound from where the agent's body has its head (docs/EMBODIED-AGENTS.md §5).
 *
 * Without either there is no voice, and what an agent says is only written, as before.
 */

export const TTS_TIMEOUT_MS = 30_000;
/** What is said aloud at most: a caption is short, and so is its sound. */
export const MAX_SPOKEN_CHARS = 600;
/** As much sound as the page takes for one thing said. */
export const MAX_VOICE_BYTES = 4 * 1024 * 1024;
/** So many things said may wait for their turn. One more, and the oldest that waits is left unsaid. */
export const MAX_VOICE_WAITING = 3;
/** A voice's name, as an agent may give it: it becomes part of a command or a request, so nothing that could be a path. */
export const VOICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** So many voices can be named with `--tts-voices`. */
export const MAX_VOICES = 64;
const MAX_LOG_CHARS = 400;
const SOUNDS = ['audio/wav', 'audio/mpeg', 'audio/ogg'];

/** What a program printed, safe for a terminal. @param {string} text */
const printable = (text) => text.replace(/[^\P{C}\n\t]/gu, '').trim().slice(-MAX_LOG_CHARS);

/**
 * What is said, as a voice should say it: no markup, no addresses spelt out, one line.
 * @param {unknown} text
 * @returns {string}
 */
export function spokenText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/```[^]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    // Emphasis goes without a trace, so that no space is left before a comma; what stood between things leaves one.
    .replace(/[*_~]+/g, '')
    .replace(/[#>|]+/g, ' ')
    .replace(/[^\P{C}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SPOKEN_CHARS);
}

/** @param {Buffer} bytes @returns {{ audio: Buffer, mime: string }} */
function checked(bytes) {
  if (bytes.length === 0) throw new Error('no sound came back');
  if (bytes.length > MAX_VOICE_BYTES) throw new Error(`the sound is ${bytes.length} bytes; at most ${MAX_VOICE_BYTES} are played`);
  const mime = sniffAsset(bytes);
  if (!mime || !SOUNDS.includes(mime)) throw new Error('what came back is not a WAV, MP3 or Ogg sound');
  return { audio: bytes, mime };
}

/**
 * @typedef {(text: string, signal: AbortSignal, voice: string | undefined) => Promise<{ audio: Buffer, mime: string }>} Backend
 * @param {string[]} argv @param {(line: string) => void} log
 * @returns {Backend}
 */
function commandBackend(argv, log) {
  return async (text, signal, voice) => {
    const dir = await mkdtemp(join(tmpdir(), 'lobby-voice-')); // 0700
    try {
      const file = join(dir, 'voice.wav');
      await run(argv.map((arg) => arg.replaceAll('{file}', () => file).replaceAll('{voice}', () => voice ?? '')), text, log, signal);
      const size = (await stat(file).catch(() => null))?.size;
      if (size === undefined) throw new Error('the command wrote no file at {file}');
      if (size > MAX_VOICE_BYTES) throw new Error(`the sound is ${size} bytes; at most ${MAX_VOICE_BYTES} are played`);
      return checked(await readFile(file));
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((err) => log(`Could not delete the sound in ${dir}: ${err.message}`));
    }
  };
}

/**
 * Runs the program with the text on its standard input. No shell.
 * @param {string[]} argv @param {string} text @param {(line: string) => void} log @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
function run([program, ...args], text, log, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const { LOBBY_TTS_KEY: _key, LOBBY_STT_KEY: _other, ...env } = process.env;
    const child = spawn(program, args, { shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'], env });
    let err = '';
    child.stderr.on('data', (/** @type {Buffer} */ d) => (err = (err + d.toString('utf8')).slice(-2 * MAX_LOG_CHARS)));
    const stop = () => {
      child.kill('SIGKILL');
      child.stderr.destroy();
    };
    signal.addEventListener('abort', stop, { once: true });
    const done = () => signal.removeEventListener('abort', stop);
    child.on('error', (e) => {
      done();
      reject(new Error(`could not start ${JSON.stringify(program)}: ${e.message}`));
    });
    child.on('close', (code, killedBy) => {
      done();
      if (signal.aborted) return reject(signal.reason);
      if (code === 0) return resolve();
      if (printable(err)) log(`Voice command says: ${printable(err)}`);
      reject(new Error(`the command ended with ${killedBy ?? `code ${code}`}`));
    });
    // A program that does not read its input must not take the bridge down with it.
    child.stdin.on('error', () => undefined);
    child.stdin.end(`${text}\n`);
  });
}

/**
 * An OpenAI-compatible `/v1/audio/speech`: JSON in, the sound out.
 * @param {URL} url @param {{ model?: string, key?: string }} opts
 * @returns {Backend}
 */
function serverBackend(url, { model, key }) {
  return async (text, signal, voice) => {
    const res = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ input: text, response_format: 'wav', ...(model ? { model } : {}), ...(voice ? { voice } : {}) }),
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      redirect: 'error', // neither the words nor the key go anywhere the player did not name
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
      if (size > MAX_VOICE_BYTES) throw new Error(`the server sent more than ${MAX_VOICE_BYTES} bytes`);
      chunks.push(chunk);
    }
    return checked(Buffer.concat(chunks));
  };
}

/** @param {string} text */
function parseServer(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`--tts-url needs an address such as http://127.0.0.1:8880/v1/audio/speech, got ${JSON.stringify(text)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('--tts-url has to start with http:// or https://');
  if (url.username || url.password) throw new Error('--tts-url must not contain a password. Put a key in the environment as LOBBY_TTS_KEY');
  return url;
}

/**
 * Throws when the settings make no sense, so that it shows at start-up and not at the first word.
 * @param {object} [opts]
 * @param {string} [opts.cmd]  `--tts-cmd`
 * @param {string} [opts.url]  `--tts-url`
 * @param {string} [opts.model]  `--tts-model`
 * @param {string} [opts.voice]  `--tts-voice`: the voice of whoever has none of their own.
 * @param {string | string[]} [opts.voices]  `--tts-voices`: the voices a puppet can be given, by name. Without it, any name is tried.
 * @param {string} [opts.key]  `LOBBY_TTS_KEY`; never logged.
 * @param {(line: string) => void} [opts.log]
 * @param {number} [opts.timeoutMs]
 */
export function createSpeaker({ cmd, url, model, voice, voices, key, log = () => {}, timeoutMs = TTS_TIMEOUT_MS } = {}) {
  if (cmd !== undefined && url !== undefined) throw new Error('Use only one of --tts-cmd and --tts-url, not both');
  if (model !== undefined && url === undefined) throw new Error('--tts-model goes with --tts-url');
  /** @type {string[] | null} */
  let names = null;
  if (voices !== undefined) {
    names = [...new Set((Array.isArray(voices) ? voices : voices.split(',')).map((n) => String(n).trim()).filter(Boolean))];
    const bad = names.find((n) => !VOICE_NAME.test(n));
    if (bad !== undefined) throw new Error(`--tts-voices: ${JSON.stringify(bad)} cannot be a voice's name here: letters, digits, "-" and "_", at most 64`);
    if (names.length === 0 || names.length > MAX_VOICES) throw new Error(`--tts-voices names 1 to ${MAX_VOICES} voices, with commas between them`);
  }
  /** Whether a puppet can have a voice of its own: the server takes a name, a command only where it has {voice}. */
  let perPuppet = false;
  /** @type {Backend | null} */
  let backend = null;
  /** @type {string | null} */
  let about = null;
  if (cmd !== undefined) {
    const argv = parseCommand(cmd, '--tts-cmd', 'the name of the sound file it is to write');
    perPuppet = argv.some((arg) => arg.includes('{voice}'));
    if (!perPuppet && (voice !== undefined || names)) throw new Error('--tts-voice and --tts-voices go with --tts-url, or with a --tts-cmd that has {voice} in it');
    if (perPuppet && voice === undefined) throw new Error('--tts-cmd has {voice} in it: say with --tts-voice which voice those without one of their own have');
    backend = commandBackend(argv, log);
    about = `What agents say is spoken by ${JSON.stringify(argv[0])} on this computer.`;
  } else if (url !== undefined) {
    const server = parseServer(url);
    backend = serverBackend(server, { model, key });
    perPuppet = true;
    about = `What agents say is sent to ${server.origin} to be spoken.`;
  } else if (voice !== undefined || names) {
    throw new Error('--tts-voice and --tts-voices go with --tts-url or --tts-cmd');
  }
  if (names && voice !== undefined && VOICE_NAME.test(voice) && !names.includes(voice)) names.unshift(voice);

  const closing = new AbortController();
  /** One at a time, in the order it was said. */
  let last = Promise.resolve();
  /** Those that wait: each can be told that it will not be said after all. @type {Array<{ skip: boolean }>} */
  let waiting = [];

  return {
    /** A line for the bridge's window, or null without a voice. */
    about,
    /** Whether there is a voice at all. */
    available: backend !== null,
    /** Whether a puppet can be given a voice of its own. */
    perPuppet,
    /** The voices there are to choose from, or null where any name is tried. */
    voices: names,
    /** The voice of whoever has none of their own, if it has a name. */
    voice: voice ?? null,

    /**
     * Why `name` cannot be a puppet's voice, or null when it can.
     * @param {unknown} name
     * @returns {string | null}
     */
    refuses(name) {
      if (!backend) return 'the bridge has no voice: the player starts it with --tts-cmd or --tts-url';
      if (!perPuppet) return 'the player\'s voice program speaks with one voice only: its --tts-cmd has no {voice} in it';
      if (typeof name !== 'string' || !VOICE_NAME.test(name)) return 'a voice\'s name is 1 to 64 letters, digits, "-" and "_"';
      if (names && !names.includes(name)) return `there is no voice ${JSON.stringify(name)}: the voices are ${names.join(', ')}`;
      return null;
    },

    /**
     * The sound of `text`, or null: no voice, nothing to say, too much waiting, or it failed (which is logged).
     * It never throws: a voice that fails must not undo what was said in writing.
     * @param {unknown} text
     * @param {string | null} [as]  The speaker's own voice; without it, or if it cannot be one, the voice of all.
     * @returns {Promise<{ audio: Buffer, mime: string } | null>}
     */
    async speak(text, as) {
      const own = as != null && this.refuses(as) === null ? as : voice;
      const words = spokenText(text);
      if (!backend || !words || closing.signal.aborted) return null;
      const mine = { skip: false };
      waiting.push(mine);
      if (waiting.length > MAX_VOICE_WAITING) waiting[0].skip = true;
      const turn = last.then(async () => {
        waiting = waiting.filter((w) => w !== mine);
        if (mine.skip || closing.signal.aborted) return null;
        // Not AbortSignal.timeout(): its timer does not keep the process up.
        const late = new AbortController();
        const clock = setTimeout(() => late.abort(new Error('the time is up')), timeoutMs);
        try {
          return await /** @type {Backend} */ (backend)(words, AbortSignal.any([late.signal, closing.signal]), own);
        } catch (err) {
          if (!closing.signal.aborted) log(`It could not be spoken: ${printable(/** @type {Error} */ (err).message)}`);
          return null;
        } finally {
          clearTimeout(clock);
        }
      });
      last = turn.then(() => undefined);
      return turn;
    },

    /** Stops what runs and says nothing more. */
    async close() {
      closing.abort(new Error('the bridge is stopping'));
      await last;
    },
  };
}

/** @typedef {ReturnType<typeof createSpeaker>} Speaker */
