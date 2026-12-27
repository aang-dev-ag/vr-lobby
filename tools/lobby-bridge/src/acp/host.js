import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { RequestError, client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import { splitCommandLine } from './argv.js';
import { LaunchError, endTreeOnWindows, planLaunch } from './launch.js';
import { nameOfAgent, nameOfCommand } from './naming.js';
import { decidePermission } from './permissions.js';
import { cleanLine, cleanText, clip } from './text.js';
import { FsError, createWorkspaceFs } from './workspaceFs.js';

/**
 * Hosts one coding agent over the Agent Client Protocol (ACP v1): starts it as a child process,
 * speaks newline-delimited JSON-RPC on its stdin and stdout, and turns what it does into the
 * `HostedAgent`, `Permission` and reply frames of `protocol/agent-ui.md` §7.
 *
 * The bridge is the ACP client. It never draws anything the agent says it should; it reports.
 *
 * @typedef {'starting' | 'idle' | 'working' | 'waiting-permission' | 'error' | 'stopped'} AgentStatus
 *
 * @typedef {object} HostError  Bounded: `message` has at most 400 characters and no raw payloads.
 * @property {string} code  `spawn_failed`, `exited`, `auth_required`, `protocol`, `timeout`, `agent_error`, `internal`.
 * @property {string} message
 *
 * @typedef {object} Permission  A question to the player. Every string is plain text, already stripped.
 * @property {string} id  Short: `p1`, `p2`, …
 * @property {string} title
 * @property {string} kind  ACP's tool kind: `execute`, `edit`, `delete`, …
 * @property {string[]} detail  At most 8 lines of 200 characters: what would run, on which files.
 * @property {Array<{ id: string, name: string, kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }>} options
 *
 * @typedef {object} HostedAgent
 * @property {string} name
 * @property {AgentStatus} status
 * @property {string} [activity]  What it is doing: a tool's title, at most 120 characters.
 * @property {HostError} [error]  With status `error`: why it stopped. With `idle`: why the last turn failed.
 * @property {Permission} [permission]  While status is `waiting-permission`.
 *
 * @typedef {object} Reply
 * @property {number} turn
 * @property {string} text  A piece to append; with `done`, the whole answer (at most 8 000 characters).
 * @property {boolean} done
 * @property {true} [thought]  Thinking aloud: show dimly, do not keep.
 * @property {string} [stop]  With `done`: ACP's stop reason, or `error`.
 *
 * @typedef {import('@agentclientprotocol/sdk').McpServer} McpServer
 * @typedef {import('@agentclientprotocol/sdk').AgentCapabilities} AgentCapabilities
 *
 * @typedef {{ ok: true, turn: number } | { ok: false, code: 'busy' | 'not_ready' | 'invalid', message: string }} PromptResult
 *
 * @typedef {object} AcpHostOptions
 * @property {string} command  The launch command line. Split here and started without a shell.
 * @property {string} [name]  What the player calls it. Without it, how the agent introduces itself.
 * @property {string} [knownAs]  Without `name`: what it is called until it has introduced itself (default: after the command).
 * @property {{ turn: number, question: number }} [counters]  Counted up here. Give the same object to the host that takes
 *   over from this one, as a page must not meet the number of a turn or a question twice.
 * @property {import('./sessionStore.js').SessionStore} [session]  Where the session is remembered, for an agent that can load one.
 * @property {number} [loadTimeoutMs]  For `session/load`, before a fresh session is opened instead (default 30 s).
 * @property {string} cwd  The workspace, absolute: the session's working directory and the only place `fs/*` reaches.
 * @property {McpServer[] | ((capabilities: AgentCapabilities) => McpServer[])} [mcpServers]  For `session/new`.
 * @property {string} [uiDir]  The tree whose edits are allowed without asking, absolute (`<workspace>/ui`).
 * @property {string[]} [readOnlyPaths]  Host-managed paths in `cwd` that `fs/write_text_file` refuses.
 * @property {boolean} [autoAllowEdits]  False: ask the player about every edit (default true).
 * @property {string} [firstPrompt]  Put before the first prompt of a fresh session.
 * @property {string} [installHint]  Shown when the program is not found, or says it is not signed in.
 * @property {(line: string) => void} [log]
 * @property {(agent: HostedAgent) => void} [onStatus]  At every change.
 * @property {(reply: Reply) => void} [onReply]
 * @property {(update: { kind: string, status?: string }) => void} [onUpdate]  For every `session/update` of a running turn:
 *   its `sessionUpdate`, and a tool call's status. An agent that edits files with its own tools gives no other sign.
 * @property {(path: string) => void} [onFileWritten]  After an `fs/write_text_file`: the file, below `cwd`.
 * @property {() => unknown} [beforeTurn]  Awaited before a prompt is sent. If it throws, the turn fails.
 * @property {(end: { turn: number, stop: string, error?: HostError }) => unknown} [afterTurn]  Awaited before the agent is idle again.
 * @property {number} [idleTimeoutMs]  A turn without a sign of life for this long is cancelled (default 5 min).
 * @property {number} [permissionTimeoutMs]  A question nobody answers is answered `cancelled` (default 5 min).
 * @property {number} [noPageTimeoutMs]  The same, while no page is connected (default 30 s).
 * @property {number} [startTimeoutMs]  For starting, `initialize` and opening the session together (default 2 min: `npx` may download).
 * @property {number} [cancelGraceMs]  An agent that has not ended its turn this long after a cancel is shut down (default 10 s).
 * @property {number} [killGraceMs]  Between asking the process to end and killing it (default 2 s).
 * @property {string[]} [stripEnv]  Variables the agent must not inherit. `LOBBY_*` never are.
 * @property {Record<string, string>} [env]  Variables to add.
 */

const PROTOCOL_VERSION = 1;
const MAX_ERROR_CHARS = 400;
const MAX_REPLY_CHARS = 8000;
const MAX_ACTIVITY_CHARS = 120;
const MAX_PROMPT_CHARS = 32_000;
const STDERR_BYTES = 8 * 1024;
/** JSON-RPC: ACP's "authentication required". */
const AUTH_REQUIRED = -32000;
const REQUEST_CANCELLED = -32800;

const VERSION = /** @type {{ version: string }} */ (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))).version;

/** What `start()` rejects with. */
export class AcpHostError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(cleanText(message, MAX_ERROR_CHARS));
    this.code = code;
  }
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} err @returns {string} */
const errorCode = (err) => (isObject(err) && typeof err.code === 'string' ? err.code : '');

/**
 * What an agent's failure is to the player. A provider's answer can be pages of JSON: one bounded
 * line of it is kept.
 * @param {unknown} err @param {string} [hint]
 * @returns {HostError}
 */
function describeFailure(err, hint) {
  if (err instanceof AcpHostError) return { code: err.code, message: err.message };
  let said = cleanLine(err instanceof Error ? err.message : String(err), 240);
  if (err instanceof RequestError && isObject(err.data)) {
    const more = cleanLine(typeof err.data.details === 'string' ? err.data.details : err.data.message, 240);
    if (more && more !== said) said = clip(`${said}: ${more}`, 300);
  }
  if (err instanceof RequestError && err.code === AUTH_REQUIRED) {
    const how = hint ? ` ${hint}` : ' Sign in with the agent\'s own program in a terminal, then try again.';
    return { code: 'auth_required', message: clip(`The agent is not signed in.${how}`, MAX_ERROR_CHARS) };
  }
  if (err instanceof RequestError) return { code: 'agent_error', message: clip(`The agent reported an error: ${said || `code ${err.code}`}`, MAX_ERROR_CHARS) };
  return { code: 'internal', message: clip(said || 'Something went wrong.', MAX_ERROR_CHARS) };
}

/** @param {FsError} err */
function fsRequestError(err) {
  return new RequestError(err.code === 'not_found' ? -32002 : err.code === 'io' ? -32603 : -32602, err.message, { reason: err.code });
}

/**
 * @param {AcpHostOptions} opts
 */
export function createAcpHost(opts) {
  const {
    command, cwd, uiDir, readOnlyPaths, autoAllowEdits = true, firstPrompt, installHint, log = () => {},
    idleTimeoutMs = 5 * 60_000, permissionTimeoutMs = 5 * 60_000, noPageTimeoutMs = 30_000, startTimeoutMs = 120_000,
    cancelGraceMs = 10_000, killGraceMs = 2000, loadTimeoutMs = 30_000, counters = { turn: 0, question: 0 },
  } = opts;
  const windows = process.platform === 'win32';

  /** @type {string[] | null} */
  let argv = null;
  /** @type {string | undefined} */
  let argvError;
  try {
    argv = splitCommandLine(command);
  } catch (err) {
    argvError = err instanceof Error ? err.message : String(err);
  }
  const givenName = cleanLine(opts.name ?? '', 60);
  let name = givenName || cleanLine(opts.knownAs ?? '', 60) || nameOfCommand(argv);

  /** @template {unknown[]} A @param {((...args: A) => unknown) | undefined} fn @param {A} args */
  const tell = (fn, ...args) => {
    try {
      fn?.(...args);
    } catch (err) {
      log(`ACP host: a listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // --- What the page is told.

  /** @type {AgentStatus} */
  let status = 'stopped';
  /** @type {string | undefined} */
  let activity;
  /** The tool call `activity` is the title of. */
  let activityTool = '';
  /** Why it stopped for good. @type {HostError | undefined} */
  let failure;
  /** Why the last turn failed, until the next one starts. @type {HostError | undefined} */
  let turnError;
  let lastPublished = '';

  /** @returns {HostedAgent} */
  const view = () => {
    const head = questions[0];
    const error = failure ?? (status === 'idle' ? turnError : undefined);
    return {
      name,
      status,
      ...(activity && (status === 'working' || status === 'waiting-permission') ? { activity } : {}),
      ...(error ? { error: { ...error } } : {}),
      ...(status === 'waiting-permission' && head ? { permission: structuredClone(head.permission) } : {}),
    };
  };
  const publish = () => {
    const now = view();
    const text = JSON.stringify(now);
    if (text === lastPublished) return;
    lastPublished = text;
    tell(opts.onStatus, now);
  };

  // --- The process.

  /** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
  let child = null;
  /** Resolves when the process is gone. @type {Promise<void>} */
  let exited = Promise.resolve();
  let hasExited = true;
  /** @type {string | undefined} */
  let exitNote;
  let stderrTail = Buffer.alloc(0);
  let started = false;
  let closing = false;
  /** @type {Promise<void> | null} */
  let closed = null;
  /** @type {import('@agentclientprotocol/sdk').ClientConnection | null} */
  let connection = null;
  /** @type {string | null} */
  let sessionId = null;
  /** The agent has been told `firstPrompt` in this session. */
  let greeted = false;
  /** The agent can load a session, and this one is not written down yet. */
  let toRemember = false;
  /** `session/load` is under way. What the agent sends meanwhile is the past: no turn runs, so `onUpdate` drops it. */
  let loading = false;
  let diedLoading = false;

  const stderrLine = () => {
    const lines = stderrTail.toString('utf8').split('\n').map((l) => cleanLine(l, 200)).filter(Boolean);
    // The last few lines: a stack trace ends with the least telling one.
    return clip(lines.slice(-3).join(' | '), 240);
  };

  /** Ends the process and everything it started. @param {NodeJS.Signals} signal @param {boolean} [now]  The bridge is exiting. */
  const signalChild = (signal, now = false) => {
    if (!child || child.pid === undefined || !groupLives()) return;
    if (windows) return endTreeOnWindows(child.pid, () => void (hasExited || child?.kill()), now);
    try {
      // It leads its own process group (see spawn), so that an `npx` wrapper takes its agent along. The
      // group outlives its leader for as long as anything in it runs.
      process.kill(-child.pid, signal);
    } catch {
      try {
        if (!hasExited) child.kill(signal);
      } catch {
        // Gone already.
      }
    }
  };
  /** The group was seen to be empty. Its number may be another's from then on, so it is not used again. */
  let groupGone = false;
  /** Whether the program, or on POSIX anything it started and left behind, still runs. */
  const groupLives = () => {
    if (!hasExited) return true;
    if (groupGone || windows || child?.pid === undefined) return false;
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (err) {
      groupGone = errorCode(err) !== 'EPERM';
      return !groupGone;
    }
  };
  const lastResort = () => signalChild('SIGKILL', true);

  /** @param {number} ms  At most. */
  const untilGroupGone = async (ms) => {
    const deadline = Date.now() + ms;
    while (groupLives() && Date.now() < deadline) {
      await Promise.race([hasExited ? undefined : exited, new Promise((resolve) => setTimeout(resolve, 20))].filter(Boolean));
    }
  };

  /** @type {Promise<void> | null} */
  let ending = null;
  /** Asks the process and all it started to end, insists after a while, and waits until they are gone. */
  const endChild = () => {
    // On Windows what the program started is only found while the program itself runs, so nothing may make it leave before.
    if (windows && !ending) signalChild('SIGTERM');
    connection?.close();
    ending ??= (async () => {
      if (!child) return;
      child.stdin.destroy();
      if (!windows) signalChild('SIGTERM');
      await untilGroupGone(killGraceMs);
      signalChild('SIGKILL');
      await exited;
      // Killed is not yet gone; and where nobody collects orphans, their entries stay for good.
      await untilGroupGone(500);
      groupGone = true;
      process.off('exit', lastResort);
    })();
    return ending;
  };

  // --- Turns: one at a time.

  /**
   * @typedef {object} Turn
   * @property {number} n
   * @property {string} text  The answer so far.
   * @property {boolean} sent  The prompt is with the agent.
   * @property {boolean} cancelled
   * @property {boolean} timedOut
   * @property {boolean} done  Its `done` reply has been given.
   * @property {boolean} toolSince  A tool ran since the last piece of the answer.
   * @property {Promise<void>} [finished]  From its `done` reply until the host's own work after it is over.
   */
  /** @type {Turn | null} */
  let active = null;
  /** @type {NodeJS.Timeout | undefined} */
  let idleTimer;
  /** @type {NodeJS.Timeout | undefined} */
  let graceTimer;

  const files = createWorkspaceFs({
    root: cwd,
    readOnlyPaths,
    onFileWritten: (path) => tell(opts.onFileWritten, path),
    // Outside a turn nothing would record the change, so there would be no Undo; after Stop the player wants no more of it.
    mayWrite: () => active !== null && active.sent && !active.done && !active.cancelled && !closing && !failure,
  });

  /** A sign of life: the turn has that long again. Not counted while the player is being asked. */
  const alive = () => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    const turn = active;
    if (!turn || !turn.sent || turn.done || turn.cancelled || closing || failure || questions.length > 0 || !(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      if (active !== turn || turn.done) return;
      log(`ACP host: no sign of life from ${name} for ${Math.round(idleTimeoutMs / 1000)} s; cancelling the turn.`);
      turn.timedOut = true;
      cancelTurn(turn);
    }, idleTimeoutMs);
  };

  /** @param {Turn} turn */
  const cancelTurn = (turn) => {
    if (turn.done || turn.cancelled) return;
    turn.cancelled = true;
    clearTimeout(idleTimer);
    dropQuestions();
    if (!turn.sent || !connection || !sessionId) return;
    connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
    graceTimer = setTimeout(() => {
      if (active !== turn || turn.done) return;
      fail({ code: 'timeout', message: `${name} did not stop when asked to, and was shut down.` });
    }, cancelGraceMs);
  };

  /**
   * Ends a turn: the whole answer, then the host's own work, then idle.
   * @param {Turn} turn @param {string} stop @param {HostError} [error]
   */
  const finishTurn = (turn, stop, error) => (turn.finished ??= wrapUp(turn, stop, error));

  /** @param {Turn} turn @param {string} stop @param {HostError} [error] */
  const wrapUp = async (turn, stop, error) => {
    if (turn.done) return; // Closed by a listener of the reply below.
    turn.done = true;
    clearTimeout(idleTimer);
    clearTimeout(graceTimer);
    dropQuestions();
    activity = undefined;
    if (error) turnError = error;
    tell(opts.onReply, { turn: turn.n, text: turn.text, done: true, stop });
    // A write that was let through just before belongs to this turn, and to its Undo.
    if (files.busy) await files.settled();
    try {
      await opts.afterTurn?.({ turn: turn.n, stop, ...(error ? { error } : {}) });
    } catch (err) {
      log(`ACP host: afterTurn failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (active === turn) active = null;
    if (status === 'working' || status === 'waiting-permission') status = 'idle';
    publish();
  };

  /** @param {Turn} turn @param {string} text */
  const runTurn = async (turn, text) => {
    let stop = 'error';
    /** @type {HostError | undefined} */
    let error;
    try {
      await opts.beforeTurn?.();
    } catch (err) {
      error = { code: 'internal', message: clip(`The turn could not be prepared: ${cleanLine(err instanceof Error ? err.message : String(err), 240)}`, MAX_ERROR_CHARS) };
    }
    if (turn.done) return; // The agent died meanwhile, or the host was closed.
    if (!error && turn.cancelled) stop = 'cancelled';
    else if (!error) {
      const conn = /** @type {NonNullable<typeof connection>} */ (connection);
      const first = !greeted && firstPrompt ? `${firstPrompt}\n\n${text}` : text;
      turn.sent = true;
      alive();
      try {
        const answer = await conn.agent.request(methods.agent.session.prompt, {
          sessionId: /** @type {string} */ (sessionId),
          prompt: [{ type: 'text', text: first }],
        });
        stop = cleanLine(isObject(answer) ? answer.stopReason : '', 40) || 'end_turn';
        // Not before: a prompt that failed may never have reached the model.
        greeted = true;
        // Not before, either: a session loaded later must be one that knows the rules, and many agents keep none that is empty.
        if (toRemember && sessionId) opts.session?.save(sessionId);
        toRemember = false;
      } catch (err) {
        if (turn.done) return;
        // The connection went away: say why once the process has had a moment to report its exit.
        if (conn.signal.aborted) return void connectionLost();
        if (turn.cancelled && err instanceof RequestError && err.code === REQUEST_CANCELLED) stop = 'cancelled';
        else error = describeFailure(err, installHint);
      }
      if (turn.done) return;
    }
    if (turn.timedOut && !error) {
      error = { code: 'timeout', message: `${name} gave no sign of life for ${Math.round(idleTimeoutMs / 1000)} seconds, so the turn was stopped.` };
    }
    if (error) log(`ACP host: turn ${turn.n} failed (${error.code}): ${error.message}`);
    await finishTurn(turn, error ? 'error' : stop, error);
  };

  // --- Questions to the player.

  /**
   * @typedef {object} Question
   * @property {Permission} permission
   * @property {Map<string, string>} optionIds  Ours → the agent's.
   * @property {(agentOptionId: string | undefined) => void} settle
   * @property {NodeJS.Timeout | undefined} timer
   */
  /** Asked in turn: the first is the one shown. @type {Question[]} */
  const questions = [];
  let pageUp = false;
  /** @type {NodeJS.Timeout | undefined} */
  let noPageTimer;

  /** After the list changed: the status, and the clocks that depend on it. */
  const questionsChanged = () => {
    if (questions.length > 0) {
      if (status === 'working') status = 'waiting-permission';
      if (!pageUp && !noPageTimer) {
        noPageTimer = setTimeout(() => {
          noPageTimer = undefined;
          if (questions.length) log('ACP host: no page to ask; the permission requests were answered as cancelled.');
          dropQuestions();
        }, noPageTimeoutMs);
      }
    } else {
      if (status === 'waiting-permission') status = 'working';
      clearTimeout(noPageTimer);
      noPageTimer = undefined;
    }
    alive();
    publish();
  };

  /** @param {Question} q @param {string | undefined} agentOptionId */
  const settleQuestion = (q, agentOptionId) => {
    const i = questions.indexOf(q);
    if (i < 0) return;
    questions.splice(i, 1);
    clearTimeout(q.timer);
    q.settle(agentOptionId);
    questionsChanged();
  };

  /** Answers every open question as cancelled. Never as allowed. */
  function dropQuestions() {
    if (questions.length === 0) return;
    for (const q of questions.splice(0)) {
      clearTimeout(q.timer);
      q.settle(undefined);
    }
    questionsChanged();
  }

  /** @param {unknown} params @param {AbortSignal} signal */
  const onPermission = async (params, signal) => {
    alive();
    const decision = await decidePermission(params, { cwd, uiDir, autoAllowEdits });
    const cancelled = { outcome: { outcome: /** @type {const} */ ('cancelled') } };
    if (!active || active.done || active.cancelled || closing || failure || signal.aborted) return cancelled;
    if ('auto' in decision) return { outcome: { outcome: /** @type {const} */ ('selected'), optionId: decision.auto } };

    /** @type {string | undefined} */
    const chosen = await new Promise((resolve) => {
      /** @type {Question} */
      const q = {
        permission: { id: `p${++counters.question}`, ...decision.ask },
        optionIds: decision.optionIds,
        settle: resolve,
        timer: undefined,
      };
      if (permissionTimeoutMs > 0) {
        q.timer = setTimeout(() => {
          log(`ACP host: nobody answered "${q.permission.title}"; answered as cancelled.`);
          settleQuestion(q, undefined);
        }, permissionTimeoutMs);
      }
      // The agent may take its own question back (`$/cancel_request`).
      signal.addEventListener('abort', () => settleQuestion(q, undefined), { once: true });
      questions.push(q);
      questionsChanged();
    });
    return chosen === undefined ? cancelled : { outcome: { outcome: /** @type {const} */ ('selected'), optionId: chosen } };
  };

  // --- What the agent sends without being asked.

  /** @param {unknown} params  Of a `session/update`. Anything may be in here. */
  const onUpdate = (params) => {
    const turn = active;
    if (!isObject(params) || params.sessionId !== sessionId || !isObject(params.update)) return;
    if (!turn || turn.done || !turn.sent) return;
    alive();
    const update = params.update;
    if (typeof update.sessionUpdate === 'string') {
      tell(opts.onUpdate, { kind: update.sessionUpdate, ...(typeof update.status === 'string' ? { status: update.status } : {}) });
    }
    const content = isObject(update.content) ? update.content : {};
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (content.type !== 'text' || typeof content.text !== 'string' || turn.text.length >= MAX_REPLY_CHARS) return;
        let piece = cleanText(content.text, MAX_REPLY_CHARS);
        // Words on either side of a tool call are separate remarks.
        if (turn.toolSince && turn.text && !turn.text.endsWith('\n') && piece) piece = `\n\n${piece}`;
        piece = clip(piece, MAX_REPLY_CHARS - turn.text.length);
        if (!piece) return;
        turn.toolSince = false;
        turn.text += piece;
        tell(opts.onReply, { turn: turn.n, text: piece, done: false });
        return;
      }
      case 'agent_thought_chunk': {
        const piece = content.type === 'text' ? cleanText(content.text, 2000) : '';
        if (piece) tell(opts.onReply, { turn: turn.n, text: piece, done: false, thought: true });
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        turn.toolSince = true;
        const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        const title = cleanLine(update.title, MAX_ACTIVITY_CHARS);
        const over = update.status === 'completed' || update.status === 'failed';
        if (title && !over) {
          activity = title;
          activityTool = id;
        } else if (over && id === activityTool) activity = undefined;
        publish();
        return;
      }
      default:
        // Plans, modes, usage, and whatever a later version of the protocol adds.
        return;
    }
  };

  // --- Failing and stopping.

  /** The agent is of no use any more. @param {HostError} error */
  function fail(error) {
    if (failure || closing) return;
    diedLoading = loading;
    failure = { code: error.code, message: cleanText(error.message, MAX_ERROR_CHARS) };
    log(`ACP host: ${name} stopped (${failure.code}): ${failure.message}`);
    status = 'error';
    clearTimeout(idleTimer);
    clearTimeout(graceTimer);
    dropQuestions();
    const turn = active;
    publish();
    if (turn) void finishTurn(turn, 'error', failure);
    void endChild();
  }

  /** @returns {HostError} */
  const exitError = () => {
    const last = stderrLine();
    return { code: 'exited', message: clip(`${name} ended unexpectedly (${exitNote ?? 'connection closed'}).${last ? ` Its last words: ${last}` : ''}`, MAX_ERROR_CHARS) };
  };

  /** The connection closed under us. Which is usually the process ending, reported a moment later. */
  const connectionLost = async () => {
    if (failure || closing) return;
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 300).unref())]);
    fail(exitError());
  };

  /** @returns {Promise<void>} */
  const boot = async () => {
    if (!argv) throw new AcpHostError('spawn_failed', `The launch command cannot be used: ${argvError}`);
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^LOBBY_/i.test(key)) delete env[key];
    for (const key of opts.stripEnv ?? []) delete env[key];
    Object.assign(env, opts.env);

    const program = cleanLine(argv[0], 80);
    const missing = () => new AcpHostError('spawn_failed', `"${program}" was not found on this computer.${installHint ? ` ${installHint}` : ''}`);
    /** @type {import('./launch.js').Launch} */
    let launch;
    try {
      launch = planLaunch(argv, { platform: process.platform, env, cwd });
    } catch (err) {
      if (!(err instanceof LaunchError)) throw err;
      throw err.code === 'not_found' ? missing() : new AcpHostError('spawn_failed', err.message);
    }
    const proc = spawn(launch.file, launch.args, {
      cwd,
      env,
      shell: false,
      windowsVerbatimArguments: launch.windowsVerbatimArguments ?? false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Its own process group: ending the group ends what the program started, too.
      detached: !windows,
    });
    child = proc;
    hasExited = false;
    exited = new Promise((resolve) => {
      const gone = () => {
        if (hasExited) return;
        hasExited = true;
        resolve();
      };
      proc.once('exit', (code, signal) => {
        exitNote = signal ? `signal ${signal}` : `exit code ${code}`;
        gone();
        if (!closing && !failure && connection) fail(exitError());
      });
      proc.once('error', gone);
    });
    process.once('exit', lastResort);
    proc.stdin.on('error', () => {}); // The agent closing its end is reported by its exit.
    proc.stderr.on('data', (/** @type {Buffer} */ chunk) => {
      stderrTail = Buffer.concat([stderrTail, chunk]);
      if (stderrTail.length > STDERR_BYTES) stderrTail = stderrTail.subarray(stderrTail.length - STDERR_BYTES);
    });

    await new Promise((resolve, reject) => {
      proc.once('spawn', resolve);
      proc.once('error', (err) => {
        reject(errorCode(err) === 'ENOENT' ? missing() : new AcpHostError('spawn_failed', `"${program}" could not be started (${errorCode(err) || 'error'}).`));
      });
    });
    proc.on('error', (err) => log(`ACP host: ${name}: ${err.message}`));
    if (closing) throw new AcpHostError('stopped', 'The agent was stopped.');

    const wire = ndJsonStream(
      /** @type {WritableStream<Uint8Array>} */ (Writable.toWeb(proc.stdin)),
      /** @type {ReadableStream<Uint8Array>} */ (/** @type {unknown} */ (Readable.toWeb(proc.stdout))),
    );
    // Updates are taken here, before the SDK sees them: it checks them against the schema it was
    // built with and complains on the console about a variant it does not know. They are
    // notifications, so nothing waits for an answer.
    const updates = new TransformStream({
      /** @param {import('@agentclientprotocol/sdk').AnyMessage} message */
      transform(message, controller) {
        if ('method' in message && message.method === methods.client.session.update && !('id' in message)) {
          try {
            onUpdate(message.params);
          } catch (err) {
            log(`ACP host: an update was dropped: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else controller.enqueue(message);
      },
    });
    /** Requests are checked by hand, so that a field this SDK does not know cannot make one fail. @param {unknown} p */
    const loose = (p) => (isObject(p) ? p : {});
    /** @param {Record<string, unknown>} params */
    const ours = (params) => {
      if (params.sessionId !== sessionId) throw new RequestError(-32602, 'Unknown session.');
      alive();
    };
    const app = client({ name: 'vr-lobby-bridge' })
      .onRequest(methods.client.session.requestPermission, loose, ({ params, signal }) => {
        if (params.sessionId !== sessionId) throw new RequestError(-32602, 'Unknown session.');
        return onPermission(params, signal);
      })
      .onRequest(methods.client.fs.readTextFile, loose, async ({ params }) => {
        ours(params);
        try {
          return { content: await files.readTextFile(params.path, params.line, params.limit) };
        } catch (err) {
          throw err instanceof FsError ? fsRequestError(err) : err;
        }
      })
      .onRequest(methods.client.fs.writeTextFile, loose, async ({ params }) => {
        ours(params);
        try {
          await files.writeTextFile(params.path, params.content);
          return {};
        } catch (err) {
          if (err instanceof FsError) log(`ACP host: refused a write by ${name}: ${err.message}`);
          throw err instanceof FsError ? fsRequestError(err) : err;
        }
      });
    const conn = app.connect({ writable: wire.writable, readable: wire.readable.pipeThrough(updates) });
    connection = conn;
    void conn.closed.then(connectionLost, connectionLost);

    const hello = await conn.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: 'vr-lobby-bridge', version: VERSION },
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    if (!isObject(hello) || hello.protocolVersion !== PROTOCOL_VERSION) {
      const theirs = isObject(hello) ? cleanLine(String(hello.protocolVersion), 20) : 'none';
      throw new AcpHostError('protocol', `${name} speaks version ${theirs} of the Agent Client Protocol; this bridge speaks version ${PROTOCOL_VERSION}.`);
    }
    if (!givenName) {
      name = nameOfAgent(hello.agentInfo) || name;
      publish();
    }
    const capabilities = /** @type {AgentCapabilities} */ (isObject(hello.agentCapabilities) ? hello.agentCapabilities : {});
    const mcpServers = typeof opts.mcpServers === 'function' ? opts.mcpServers(capabilities) : (opts.mcpServers ?? []);
    const canLoad = capabilities.loadSession === true && opts.session !== undefined;
    const previous = canLoad ? opts.session?.load() : null;
    if (previous && (await loadSession(conn, previous, mcpServers))) return;

    const session = await conn.agent.request(methods.agent.session.new, { cwd, mcpServers }).catch((err) => {
      // Not signed in, say: then the old session may still open next time.
      if (previous && err instanceof RequestError) opts.session?.save(previous);
      throw err;
    });
    if (!isObject(session) || typeof session.sessionId !== 'string' || !session.sessionId) {
      throw new AcpHostError('protocol', `${name} did not open a session.`);
    }
    sessionId = session.sessionId;
    toRemember = canLoad;
  };

  /**
   * Opens the session of the last time once more. One attempt: whatever goes wrong, a fresh one is opened.
   * @param {import('@agentclientprotocol/sdk').ClientConnection} conn @param {string} previous @param {McpServer[]} mcpServers
   * @returns {Promise<boolean>}  Whether it is open. Rejects when the agent did not survive it.
   */
  const loadSession = async (conn, previous, mcpServers) => {
    // Forgotten until it has worked, so that a session the agent dies of is not tried at every start.
    opts.session?.save(null);
    loading = true;
    sessionId = previous;
    /** @type {NodeJS.Timeout | undefined} */
    let clock;
    try {
      const late = new Promise((_, reject) => {
        clock = setTimeout(() => reject(new Error('no answer in time')), loadTimeoutMs);
      });
      const answer = conn.agent.request(methods.agent.session.load, { sessionId: previous, cwd, mcpServers });
      answer.catch(() => {}); // After the time is up nobody waits for it.
      await Promise.race([answer, late]);
    } catch (err) {
      sessionId = null;
      if (conn.signal.aborted || hasExited || failure || closing) throw err;
      loading = false;
      log(`ACP host: ${name} could not open its last session again (${cleanLine(err instanceof Error ? err.message : String(err), 200)}); it starts a fresh one.`);
      return false;
    } finally {
      clearTimeout(clock);
    }
    loading = false;
    greeted = true;
    opts.session?.save(previous);
    log(`ACP host: ${name} goes on with its last session.`);
    return true;
  };

  return {
    /**
     * Starts the agent and opens a session. Resolves once it is idle.
     * @returns {Promise<void>}  Rejects with an `AcpHostError`; the status is then `error` (or `stopped`, after `close()`).
     */
    async start() {
      if (started) throw new AcpHostError('internal', 'This agent was started before.');
      started = true;
      if (closing) throw new AcpHostError('stopped', 'The agent was stopped.');
      status = 'starting';
      publish();
      /** @type {NodeJS.Timeout | undefined} */
      let clock;
      try {
        await Promise.race([
          boot(),
          new Promise((_, reject) => {
            clock = setTimeout(
              () => reject(new AcpHostError('timeout', `${name} did not get ready within ${Math.round(startTimeoutMs / 1000)} seconds.`)),
              startTimeoutMs,
            );
          }),
        ]);
      } catch (err) {
        if (closing) throw new AcpHostError('stopped', 'The agent was stopped.');
        if (!failure) {
          // A closed connection says nothing; the exit that caused it does, a moment later.
          if (!(err instanceof AcpHostError) && !(err instanceof RequestError)) {
            await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 300).unref())]);
          }
          const gone = hasExited && child && !(err instanceof AcpHostError);
          fail(gone ? exitError() : describeFailure(err, installHint));
        }
        const e = /** @type {HostError} */ (/** @type {unknown} */ (failure));
        throw new AcpHostError(e.code, e.message);
      } finally {
        clearTimeout(clock);
      }
      if (closing) throw new AcpHostError('stopped', 'The agent was stopped.');
      if (failure) throw new AcpHostError(failure.code, failure.message);
      status = 'idle';
      log(`ACP host: ${name} is ready.`);
      publish();
    },

    /**
     * Gives the agent something to do. Does not wait for it: the answer comes through `onReply`.
     * One turn at a time, and nothing is queued.
     * @param {string} text
     * @returns {PromptResult}
     */
    prompt(text) {
      if (typeof text !== 'string' || !text.trim()) return { ok: false, code: 'invalid', message: 'There is nothing to ask.' };
      if (text.length > MAX_PROMPT_CHARS) return { ok: false, code: 'invalid', message: `That is longer than ${MAX_PROMPT_CHARS} characters.` };
      if (active || status === 'working' || status === 'waiting-permission') {
        return { ok: false, code: 'busy', message: `${name} is busy. Stop it, or wait until it is done.` };
      }
      if (status !== 'idle') {
        const why = failure ? failure.message : status === 'starting' ? `${name} is still starting.` : `${name} is not running.`;
        return { ok: false, code: 'not_ready', message: why };
      }
      /** @type {Turn} */
      const turn = { n: ++counters.turn, text: '', sent: false, cancelled: false, timedOut: false, done: false, toolSince: false };
      active = turn;
      turnError = undefined;
      status = 'working';
      publish();
      void runTurn(turn, text).catch((err) => {
        log(`ACP host: turn ${turn.n}: ${err instanceof Error ? err.message : String(err)}`);
        return finishTurn(turn, 'error', describeFailure(err));
      });
      return { ok: true, turn: turn.n };
    },

    /**
     * Stops the turn. Its end is reported like any other, with stop reason `cancelled`.
     * @returns {boolean}  Whether there was a turn to stop.
     */
    cancel() {
      if (!active || active.done) return false;
      cancelTurn(active);
      return true;
    },

    /**
     * The player's answer to the permission that is shown.
     * @param {string} id  The permission's. @param {string} [optionId]  One of its options; without, cancelled.
     * @returns {boolean}  False when there is no such question (any more) or no such option; nothing is answered then.
     */
    answerPermission(id, optionId) {
      const q = questions.find((x) => x.permission.id === id);
      if (!q) return false;
      if (optionId === undefined) {
        settleQuestion(q, undefined);
        return true;
      }
      const agentOptionId = q.optionIds.get(optionId);
      if (agentOptionId === undefined) return false;
      settleQuestion(q, agentOptionId);
      return true;
    },

    /**
     * Puts the question that is shown once more, under a new id: its answer could not be used, and a
     * page lets the player answer an id only once.
     * @param {string} id  Of the answer. For another question than the one shown nothing happens.
     * @returns {boolean}  Whether it was asked again.
     */
    askAgain(id) {
      const head = questions[0];
      if (!head || head.permission.id !== id) return false;
      head.permission.id = `p${++counters.question}`;
      publish();
      return true;
    },

    /**
     * Whether there is a page to ask. Without one a question is held for a while and then answered
     * `cancelled`. The host starts out without a page.
     * @param {boolean} connected
     */
    pageConnected(connected) {
      pageUp = Boolean(connected);
      if (pageUp) {
        clearTimeout(noPageTimer);
        noPageTimer = undefined;
      } else questionsChanged();
    },

    /** @returns {HostedAgent}  A copy. */
    get status() {
      return view();
    },

    /** A turn is running, or being wrapped up. */
    get busy() {
      return active !== null;
    },

    /** It ended while it was opening its last session, which is forgotten now: another start may go better. */
    get diedLoading() {
      return diedLoading;
    },

    /** The agent's process id, while it runs. @returns {number | undefined} */
    get pid() {
      return child && !hasExited ? child.pid : undefined;
    },

    /** The end of what the agent wrote to stderr, for the player's own eyes: it is not sent to the friend. */
    get stderr() {
      return cleanText(stderrTail.toString('utf8'), STDERR_BYTES);
    },

    /**
     * Stops the turn, ends the session and the process. Resolves once the process is gone.
     * @returns {Promise<void>}
     */
    close() {
      closed ??= (async () => {
        closing = true;
        clearTimeout(idleTimer);
        clearTimeout(graceTimer);
        dropQuestions();
        clearTimeout(noPageTimer);
        const turn = active;
        if (turn && turn.sent && !turn.done && connection && sessionId) {
          await connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
        }
        status = 'stopped';
        publish();
        if (turn) await finishTurn(turn, 'cancelled');
        await endChild();
        publish();
      })();
      return closed;
    },
  };
}
