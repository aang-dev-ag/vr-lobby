// The Claude desktop app and a conversation of the hosted agent: who has it open, and how it gets there.
//
// A conversation of Claude Code is one file, whoever started it, and the desktop app goes on with one that the adapter
// made (`claude --desktop --resume <id>`: the same id, the same file). Two processes that have it open at once do not
// see each other's turns, so one side has it at a time. Claude Code keeps a list of the sessions that have a process
// (`~/.claude/sessions/<pid>.json`), which is how the bridge knows that the app has one; nothing outside the app can
// close a session of it. All of this was seen with Claude Code 2.1.358 on Windows 11 on 2026-12-27, and none of it is
// a documented interface except the command.
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/** What a session id of Claude Code looks like. Nothing else is ever put on a command line. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The desktop app's own sessions, in the list of those that run. */
const DESKTOP_ENTRYPOINT = 'claude-desktop';
const MAX_SESSION_FILES = 256;
const MAX_SESSION_FILE_BYTES = 64 * 1024;
const OPEN_TIMEOUT_MS = 30_000;

/** @param {number} pid */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Not allowed to signal it: it is there.
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

/**
 * Runs the command in a console of its own, which it insists on, and resolves with its exit code; null when it could
 * not be run or did not end in time.
 * @param {string} id @param {string} cwd @returns {Promise<number | null>}
 */
function runInConsole(id, cwd) {
  return new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    /** @type {() => number | null} */
    let result = () => null;
    let scratch = '';
    try {
      if (process.platform === 'win32') {
        // `start` gives it a window, minimised, and does not hand its exit code on: a wrapper writes that to a file.
        scratch = mkdtempSync(join(tmpdir(), 'lobby-desktop-'));
        const wrapper = join(scratch, 'open.cmd');
        const out = join(scratch, 'exit.txt');
        writeFileSync(wrapper, `@echo off\r\nclaude --desktop --resume ${id}\r\n>"${out}" echo %errorlevel%\r\n`);
        child = spawn('cmd.exe', ['/d', '/c', 'start', '""', '/min', '/wait', 'cmd.exe', '/d', '/c', `"${wrapper}"`], { cwd, stdio: 'ignore', windowsVerbatimArguments: true });
        result = () => {
          const code = Number.parseInt(readFileSync(out, 'utf8'), 10);
          return Number.isInteger(code) ? code : null;
        };
      } else {
        // Unverified: `script` lends it a terminal. macOS takes the command as arguments, Linux as one string.
        const args = process.platform === 'darwin' ? ['-q', '/dev/null', 'claude', '--desktop', '--resume', id] : ['-qec', `claude --desktop --resume ${id}`, '/dev/null'];
        child = spawn('script', args, { cwd, stdio: 'ignore' });
        result = () => child.exitCode;
      }
    } catch {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      return resolve(null);
    }
    let settled = false;
    /** @param {number | null} code */
    const settle = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (scratch) rmSync(scratch, { recursive: true, force: true });
      resolve(code);
    };
    const timer = setTimeout(() => {
      child.kill();
      settle(null);
    }, OPEN_TIMEOUT_MS);
    child.once('error', () => settle(null));
    child.once('exit', () => {
      try {
        settle(result());
      } catch {
        settle(null);
      }
    });
  });
}

/**
 * @typedef {object} Desktop
 * @property {(id: string) => boolean} has  Whether this is a conversation of Claude Code that is on this computer.
 * @property {(id: string) => boolean} holds  Whether the desktop app has a process for it now.
 * @property {(id: string, cwd: string) => Promise<{ ok: true } | { ok: false, message: string }>} open
 *   Opens it in the desktop app. Nothing else may have it open: end the agent's process first.
 */

/**
 * @param {object} [options]
 * @param {string} [options.home]  Claude Code's own folder; `~/.claude` or `CLAUDE_CONFIG_DIR`.
 * @param {(id: string, cwd: string) => Promise<number | null>} [options.run]  For tests: in place of the command.
 * @returns {Desktop}
 */
export function createDesktop({ home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), run = runInConsole } = {}) {
  const sessions = join(home, 'sessions');
  const projects = join(home, 'projects');

  /** @param {string} id */
  const holds = (id) => {
    if (!SESSION_ID.test(id)) return false;
    let names;
    try {
      names = readdirSync(sessions).filter((n) => /^\d{1,10}\.json$/.test(n)).slice(0, MAX_SESSION_FILES);
    } catch {
      return false; // No Claude Code here, or none running.
    }
    for (const name of names) {
      try {
        const text = readFileSync(join(sessions, name), 'utf8');
        if (text.length > MAX_SESSION_FILE_BYTES || !text.includes(id)) continue;
        const entry = JSON.parse(text);
        if (entry?.sessionId === id && entry.entrypoint === DESKTOP_ENTRYPOINT && Number.isInteger(entry.pid) && alive(entry.pid)) return true;
      } catch {
        // Half written, or gone since: not this one.
      }
    }
    return false;
  };

  /** @param {string} id */
  const has = (id) => {
    if (!SESSION_ID.test(id)) return false;
    try {
      return readdirSync(projects, { withFileTypes: true }).some((e) => {
        if (!e.isDirectory()) return false;
        try {
          return readdirSync(join(projects, e.name)).includes(`${id}.jsonl`);
        } catch {
          return false;
        }
      });
    } catch {
      return false;
    }
  };

  return {
    has,
    holds,
    async open(id, cwd) {
      if (!has(id)) return { ok: false, message: 'Only a conversation of Claude Code in which something was said can be opened in the desktop app.' };
      if (holds(id)) return { ok: true };
      const code = await run(id, cwd);
      if (code === 0) return { ok: true };
      if (code === null) return { ok: false, message: 'The Claude desktop app could not be asked: the "claude" command (2.1.285 or newer) did not run.' };
      return { ok: false, message: 'The Claude desktop app did not take the conversation. Something else may have it open.' };
    },
  };
}
