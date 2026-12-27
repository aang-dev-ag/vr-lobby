import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Linking the bridge to the lobby's Windows helper (tools/desktop-agent), so that the helper can start it when
 * the lobby page asks. The start command is written on this computer, by the player; the page can only say
 * "start the linked bridge" and never supplies or learns what that is.
 */

export const LINK_FILE = 'bridge.json';
/** First helper version that starts a bridge: `$ProtocolVersion` in desktop-agent.ps1. */
export const HELPER_VERSION = 7;
/** The helper refuses a link beyond these (Get-BridgeLink in desktop-agent.ps1): change both together. */
export const MIN_PORT = 1024;
export const MAX_ARGS = 100;
export const MAX_ARG_CHARS = 8192;
export const MAX_LINK_BYTES = 64 * 1024;

/** Options that are about linking itself, not about the bridge that runs later. */
const LINK_OPTIONS = ['link-helper', 'helper-dir'];

/**
 * The options as given, exactly, without those about linking.
 * @param {string[]} argv
 * @param {Array<{ kind: string, index: number, name?: string, value?: string | undefined, inlineValue?: boolean | undefined }>} tokens  Of `parseArgs`.
 */
export function bridgeArgs(argv, tokens) {
  const drop = new Set();
  for (const t of tokens) {
    if (t.kind !== 'option' || !LINK_OPTIONS.includes(t.name ?? '')) continue;
    drop.add(t.index);
    if (t.value !== undefined && !t.inlineValue) drop.add(t.index + 1);
  }
  return argv.filter((_, i) => !drop.has(i));
}

/**
 * The helper's folder: `given`, or where its setup installs it.
 * @param {string | undefined} given
 */
export function findHelperDir(given) {
  if (given !== undefined) return resolve(given);
  if (process.platform !== 'win32') {
    throw new Error('The lobby helper exists for Windows only, so there is nothing to link here. Start the bridge yourself instead.');
  }
  return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'VRLobbyHelper');
}

/**
 * Writes the link file and returns its path.
 * @param {object} opts
 * @param {string | undefined} opts.helperDir
 * @param {string} opts.script  Absolute path of bin/lobby-bridge.js.
 * @param {string[]} opts.args
 * @param {number} opts.port
 * @param {string} opts.tokenFile
 */
export function writeLink({ helperDir, script, args, port, tokenFile }) {
  const dir = findHelperDir(helperDir);
  if (helperDir === undefined && !existsSync(dir)) {
    throw new Error(
      'The lobby helper is not installed on this PC. On the lobby page, open Desktop Control, press "Download helper", ' +
        'run the file once, and then run this again.',
    );
  }
  if (!/^node(\.exe)?$/i.test(basename(process.execPath))) throw new Error('Run this with Node itself: the helper starts nothing else.');
  if (port < MIN_PORT) throw new Error(`The helper takes a --port from ${MIN_PORT} to 65535 only.`);
  if (args.length > MAX_ARGS || args.some((a) => a.length > MAX_ARG_CHARS)) throw new Error('These options are too long for the helper.');
  // `cwd` keeps relative paths in the options, such as in --stt-cmd, meaning what they mean now.
  const link = { node: process.execPath, script, args, cwd: process.cwd(), port, tokenFile: resolve(tokenFile) };
  const text = `${JSON.stringify(link, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_LINK_BYTES) throw new Error('These options are too long for the helper.');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, LINK_FILE);
  writeFileSync(`${file}.new`, text, { mode: 0o600 });
  renameSync(`${file}.new`, file);
  return file;
}

/**
 * Throws when a directory could not be used or made later. Makes nothing.
 * @param {string} dir @param {string} option  Which it was given with.
 */
export function checkDirectory(dir, option) {
  let at = resolve(dir);
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    if (!statSync(at).isDirectory()) throw new Error(`${at} is not a directory`);
    accessSync(at, constants.W_OK);
  } catch (err) {
    throw new Error(`${option} cannot be used: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Removes the link. @param {string | undefined} helperDir @returns {string | null} The file, or null when there was none. */
export function removeLink(helperDir) {
  const file = join(findHelperDir(helperDir), LINK_FILE);
  if (!existsSync(file)) return null;
  rmSync(file);
  return file;
}

/** The version of the helper installed in `file`'s folder; null when it cannot be told. @param {string} file */
export function installedHelperVersion(file) {
  try {
    const script = readFileSync(join(file, '..', 'desktop-agent.ps1'), 'utf8');
    return Number(/^\$ProtocolVersion = (\d{1,6})\r?$/m.exec(script)?.[1]) || null;
  } catch {
    return null;
  }
}
