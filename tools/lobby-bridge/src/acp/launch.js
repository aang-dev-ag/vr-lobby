import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { cleanLine } from './text.js';

/**
 * How a hosted agent is started and ended on each system, without a shell in between.
 *
 * On Windows most agents come as npm shims (`npx.cmd`). Node refuses to start a `.cmd` or `.bat` without a
 * shell, and quoting for cmd.exe has no safe rule for every character. So the program is looked up here, a
 * shim is given to cmd.exe in one command line made here, and an argument cmd.exe could read as more than
 * text is refused instead of escaped. Written and tested on Linux; NOT run on Windows as of 2026-12-27.
 *
 * @typedef {{ file: string, args: string[], windowsVerbatimArguments?: true }} Launch
 */

export class LaunchError extends Error {
  /** @param {'not_found' | 'unsafe'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** What Windows itself can start; other endings in PATHEXT (`.js`, `.vbs`) need the shell's file associations. */
const STARTABLE = ['.com', '.exe', '.bat', '.cmd'];
const BATCH = /\.(cmd|bat)$/i;
/** Read by cmd.exe even inside quotes (`%`, `!`), or able to end them. The others only outside, where a shim may put them. */
const UNSAFE = /[%^&|<>"!\u0000-\u0008\u000A-\u001F\u007F]/;
/** Neither cmd.exe nor a program sees anything but text in these; the rest is quoted. */
const PLAIN = /^[\w./:\\@+~-]+$/;

/** Windows takes `Path` and `PATH` for the same variable; a copy of the environment does not. @param {Record<string, string | undefined>} env @param {string} name */
function winVariable(env, name) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** @param {string} path */
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** @param {string} path */
function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return isFile(path);
  } catch {
    return false;
  }
}

/** @param {string} program */
const notFound = (program) => new LaunchError('not_found', `"${cleanLine(program, 80)}" was not found on this computer.`);

/**
 * One argument in the line for cmd.exe. The program behind the shim reads it back by the usual rule
 * (`ConvertTo-WinArgument` in tools/desktop-agent), of which quotes inside an argument cannot occur here.
 * @param {string} value
 */
export function quoteForCmd(value) {
  const found = UNSAFE.exec(value);
  if (found) {
    const what = found[0] >= ' ' && found[0] !== '\u007F' ? found[0] : 'a line break or control character';
    throw new LaunchError('unsafe', `The agent is a .cmd or .bat file, which Windows starts through cmd.exe, and ${what} in "${cleanLine(value, 60)}" cannot be passed safely. ` +
      'Leave it out, or start the agent\'s own program or script (node <script>) instead.');
  }
  return PLAIN.test(value) ? value : `"${value.replace(/\\+$/, '$&$&')}"`;
}

/** @param {string} program @param {string} cwd @param {Record<string, string | undefined>} env @param {(path: string) => boolean} exists */
function findOnWindows(program, cwd, env, exists) {
  const listed = (winVariable(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim().toLowerCase());
  const endings = listed.filter((e) => STARTABLE.includes(e));
  const own = win32.extname(program).toLowerCase();
  // `npx` without an ending lies beside `npx.cmd` and is a script for other systems.
  const names = [...(STARTABLE.includes(own) ? [program] : []), ...endings.map((e) => program + e)];
  // Never the working directory for a bare name, as cmd.exe would: that is where the agent writes.
  const dirs = /[\\/:]/.test(program)
    ? [cwd]
    : (winVariable(env, 'PATH') ?? '').split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter((d) => win32.isAbsolute(d));
  for (const dir of dirs) {
    for (const name of names) {
      const path = win32.resolve(dir, name);
      if (exists(path)) return path;
    }
  }
  return undefined;
}

/**
 * What to give `spawn` for a command. Elsewhere than on Windows that is the command as it is.
 * @param {string[]} argv
 * @param {object} on
 * @param {NodeJS.Platform} on.platform
 * @param {Record<string, string | undefined>} on.env  The agent's.
 * @param {string} on.cwd  The agent's working directory: what a relative path to the program is relative to.
 * @param {(path: string) => boolean} [on.exists]  Whether there is a file.
 * @returns {Launch}
 * @throws {LaunchError}
 */
export function planLaunch([program, ...args], { platform, env, cwd, exists = isFile }) {
  if (platform !== 'win32') return { file: program, args };
  const file = findOnWindows(program, cwd, env, exists);
  if (file === undefined) throw notFound(program);
  if (!BATCH.test(file)) return { file, args };
  const shell = winVariable(env, 'COMSPEC') || win32.join(winVariable(env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', 'cmd.exe');
  // The program is always quoted; with /s, cmd.exe takes off the outer pair and leaves the rest alone.
  quoteForCmd(file);
  const line = [`"${file}"`, ...args.map(quoteForCmd)].join(' ');
  return { file: shell, args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}

/**
 * Throws a `LaunchError` when the command could not be started as things are now, on any system.
 * @param {string[]} argv
 * @param {{ platform?: NodeJS.Platform, env?: Record<string, string | undefined>, cwd: string, exists?: (path: string) => boolean }} on
 */
export function checkLaunch(argv, { platform = process.platform, env = process.env, cwd, exists }) {
  if (platform === 'win32') {
    planLaunch(argv, { platform, env, cwd, exists });
    return;
  }
  const [program] = argv;
  const found = exists ?? isExecutable;
  const dirs = program.includes('/') ? [cwd] : (env.PATH ?? '').split(':').filter(Boolean);
  if (!dirs.some((dir) => found(posix.resolve(dir, program)))) throw notFound(program);
}

/**
 * Ends a program and all it started on Windows, which has no process groups: by who started whom, so it has
 * to be done while the program still runs.
 * @param {number} pid @param {Record<string, string | undefined>} env
 * @returns {[string, string[]]}  A program and its arguments.
 */
export function taskkillCommand(pid, env) {
  return [win32.join(winVariable(env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F']];
}

/**
 * @param {number} pid @param {() => void} otherwise  Called when that did not work. @param {boolean} now  Waits for it: the bridge is exiting.
 */
export function endTreeOnWindows(pid, otherwise, now) {
  const [file, args] = taskkillCommand(pid, process.env);
  if (now) {
    if (spawnSync(file, args, { windowsHide: true, stdio: 'ignore', timeout: 5000 }).status !== 0) otherwise();
    return;
  }
  const killer = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
  killer.once('error', otherwise);
  killer.once('exit', (code) => {
    if (code !== 0) otherwise();
  });
}
