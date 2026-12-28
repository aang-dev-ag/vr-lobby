import { readFileSync } from 'node:fs';
import { RequestError, client, methods } from '@agentclientprotocol/sdk';
import { splitCommandLine } from './argv.js';
import { MAX_MODE_CHARS, SessionModes, askingMode, classifyMode, currentMode, modeIds, modeLabel, modeProblem } from './modes.js';
import { nameOfAgent, nameOfCommand } from './naming.js';
import { SessionOptions } from './options.js';
import { decidePermission } from './permissions.js';
import { cleanLine, cleanText, clip } from './text.js';
import { TransportError, createStdioTransport } from './transport.js';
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
 * @property {string} code  `spawn_failed`, `exited`, `auth_required`, `protocol`, `timeout`, `agent_error`, `mode`, `internal`.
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
 * @property {string} [mode]  The agent's own permission mode, as it calls it, at most 40 characters. Absent when it has none.
 * @property {string} [provider_id]  Id of the configured provider, when hosted via `providers`.
 * @property {import('./options.js').ConfigView} [model]  Selectable ACP model options, when the agent exposes them.
 * @property {import('./options.js').ConfigView} [effort]  Selectable ACP effort/thought level options, when the agent exposes them.
 * @property {true} [auto_approve]  The player has switched auto-approve on: what the agent asks is allowed without asking them.
 * @property {{ id: string, kind: 'auto_approve' }} [confirm]  The player is to confirm that auto-approve goes on.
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
 * @property {string} [command]  The launch command line (for default `stdio` transport). Split here and started without a shell.
 * @property {(hooks: { onUnexpectedExit: () => void }) => Promise<import('./transport.js').AcpTransport>} [transport]
 *   Custom transport factory (for `relay`, `ws`, `http`). When omitted, uses `createStdioTransport` with `command`.
 * @property {string} [providerId]  Optional configured provider id exposed on `HostedAgent.provider_id`.
 * @property {string} [defaultModel]  Optional ACP model id to apply after opening a session.
 * @property {string} [defaultEffort]  Optional ACP effort/thought level id to apply after opening a session.
 * @property {string[]} [modelFilter]  Optional curated model ids to show (and order) on `HostedAgent.model`.
 * @property {string} [name]  What the player calls it. Without it, how the agent introduces itself.
 * @property {string} [knownAs]  Without `name`: what it is called until it has introduced itself (default: after the command).
 * @property {{ turn: number, question: number, confirm?: number }} [counters]  Counted up here. Give the same object to the host that takes
 *   over from this one, as a page must not meet the number of a turn or a question twice.
 * @property {import('./sessionStore.js').SessionStore} [session]  Where the session is remembered, for an agent that can load one.
 * @property {number} [loadTimeoutMs]  For `session/load`, before a fresh session is opened instead (default 30 s).
 * @property {string} cwd  The workspace, absolute: the session's working directory and the only place `fs/*` reaches.
 * @property {McpServer[] | ((capabilities: AgentCapabilities) => McpServer[])} [mcpServers]  For `session/new`.
 * @property {string} [uiDir]  The tree whose edits are allowed without asking, absolute (`<workspace>/ui`).
 * @property {string[]} [readOnlyPaths]  Host-managed paths in `cwd` that `fs/write_text_file` refuses.
 * @property {string[]} [projectDirs]  Folders of the player's, absolute, that the agent works in beside its workspace: given to an
 *   agent that takes `additionalDirectories`, and read without asking. A change in one is asked like any outside `uiDir`.
 * @property {boolean} [autoAllowEdits]  False: ask the player about every edit (default true).
 * @property {{ server: string, allow: readonly string[] }} [ownTools]  The MCP server among `mcpServers` that is the host's own, and
 *   those of its tools the player is not asked about (`permissions.js`). Without it every tool of it is asked about.
 * @property {boolean} [logPermissions]  Log every permission request as the agent sent it. For finding out what a new agent sends:
 *   it holds what the agent was about to do, text of files included.
 * @property {string} [mode]  The agent's mode the player wants, as one that asks. Without it `askMode`, or the best one known (`modes.js`).
 * @property {string} [askMode]  From the catalog: the mode of this agent that asks.
 * @property {string[]} [autoModes]  From the catalog: modes of this agent in which it decides by itself.
 * @property {boolean} [allowAutoMode]  Leave the agent in whatever mode it is, also one in which the player is not asked (default false).
 * @property {number} [modeTimeoutMs]  For the agent to change its mode (default 10 s).
 * @property {number} [autoApproveNoPageMs]  Auto-approve goes off when no page was connected for this long (default 30 s).
 * @property {number} [confirmTimeoutMs]  An unanswered confirmation goes away (default 1 min).
 * @property {string} [firstPrompt]  Put before the first prompt of a fresh session.
 * @property {string} [installHint]  Shown when the program is not found, or says it is not signed in.
 * @property {(line: string) => void} [log]
 * @property {(agent: HostedAgent) => void} [onStatus]  At every change.
 * @property {(reply: Reply) => void} [onReply]
 * @property {(past: PastLine[]) => void} [onPast]  Once an earlier session is open again: what was said in it before, oldest
 *   first, the last `MAX_PAST_LINES` of it, as the agent told it while loading.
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
 * @property {import('./isolation.js').IsolationKind} [isolate]  Isolate the agent from user config/env (`opencode`).
 * @property {string} [isolationRoot]  Bridge-owned directory for the isolated HOME/config/XDG data.
 * @property {Record<string, string>} [env]  Variables to add.
 */

const PROTOCOL_VERSION = 1;
const MAX_ERROR_CHARS = 400;
const MAX_REPLY_CHARS = 8000;
const MAX_ACTIVITY_CHARS = 120;
const MAX_PROMPT_CHARS = 32_000;
/** So many of the agent's sessions are offered to the player. */
export const MAX_SESSIONS_LISTED = 9;
/** So many, the newest, are asked for at most: those the player archived are among them and are not listed. */
export const MAX_SESSIONS_ASKED = 60;
const LIST_TIMEOUT_MS = 10_000;
/** So many lines of an earlier session are kept when it is opened again. */
export const MAX_PAST_LINES = 200;
/** @typedef {{ from: 'player' | 'agent', text: string }} PastLine  Something said in a session before it was opened again. */
/** @typedef {{ id: string, title: string, changed_ms: number }} SessionInfo  One of the agent's sessions; `changed_ms` is 0 when it did not say. */
/** JSON-RPC: ACP's "authentication required". */
const AUTH_REQUIRED = -32000;
const REQUEST_CANCELLED = -32800;
/** An agent that leaves its mode more often than this within a minute is not kept. */
const MAX_MODE_REVERTS = 5;
const MODE_ATTEMPTS = 3;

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
    command = '', cwd, uiDir, readOnlyPaths, projectDirs = [], autoAllowEdits = true, ownTools, logPermissions = false, firstPrompt, installHint, log = () => {},
    idleTimeoutMs = 5 * 60_000, permissionTimeoutMs = 5 * 60_000, noPageTimeoutMs = 30_000, startTimeoutMs = 120_000,
    cancelGraceMs = 10_000, killGraceMs = 2000, loadTimeoutMs = 30_000, counters = { turn: 0, question: 0 },
    allowAutoMode = false, modeTimeoutMs = 10_000, autoApproveNoPageMs = 30_000, confirmTimeoutMs = 60_000,
    providerId, defaultModel, defaultEffort, modelFilter,
  } = opts;
  /** @type {import('./modes.js').ModeRules} */
  const modeRules = { mode: opts.mode, askMode: opts.askMode, autoModes: opts.autoModes };

  /** @type {string[] | null} */
  let argv = null;
  /** @type {string | undefined} */
  let argvError;
  if (!opts.transport) {
    try {
      argv = splitCommandLine(command);
    } catch (err) {
      argvError = err instanceof Error ? err.message : String(err);
    }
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
    const active = Boolean(sessionId && !failure && !closing);
    const model = active ? options.view('model', modelFilter) : undefined;
    const effort = active ? options.view('effort') : undefined;
    return {
      name,
      status,
      ...(providerId ? { provider_id: providerId } : {}),
      ...(activity && (status === 'working' || status === 'waiting-permission') ? { activity } : {}),
      ...(error ? { error: { ...error } } : {}),
      ...(status === 'waiting-permission' && head ? { permission: structuredClone(head.permission) } : {}),
      ...(active && modes.selectors[0] ? { mode: clip(modeLabel(modes.selectors[0]), MAX_MODE_CHARS) } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(autoApprove ? { auto_approve: /** @type {const} */ (true) } : {}),
      ...(confirm ? { confirm: { id: confirm.id, kind: /** @type {const} */ ('auto_approve') } } : {}),
    };
  };
  const publish = () => {
    const now = view();
    const text = JSON.stringify(now);
    if (text === lastPublished) return;
    lastPublished = text;
    tell(opts.onStatus, now);
  };

  // --- The transport (child process or remote endpoint).

  /** @type {import('./transport.js').AcpTransport | null} */
  let transport = null;
  /** Resolves when the underlying process or socket is gone. @type {Promise<void>} */
  let exited = Promise.resolve();
  let hasExited = true;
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
  /** For `session/new` and `session/load`: the player's folders, if the agent takes them. @type {{ additionalDirectories?: string[] }} */
  let extraDirs = {};
  /** The agent can say which sessions it has (`sessionCapabilities.list`). */
  let canList = false;

  /** @type {Promise<void> | null} */
  let ending = null;
  /** Closes the ACP connection and underlying transport. */
  const endChild = () => {
    connection?.close();
    ending ??= (async () => {
      if (!transport) return;
      await transport.close();
      hasExited = true;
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
    onFileWritten: (path) => {
      tell(opts.onFileWritten, path);
      void transport?.syncPush?.();
    },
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
    // It may have changed its mode since the last turn, and be on its way back.
    while (guarding) await guarding;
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
    if (logPermissions) log(`ACP host: permission request: ${clip(JSON.stringify(params) ?? '', 4000)}`);
    const decision = await decidePermission(params, { cwd, uiDir, autoAllowEdits, ownTools, readDirs: projectDirs });
    const cancelled = { outcome: { outcome: /** @type {const} */ ('cancelled') } };
    if (!active || active.done || active.cancelled || closing || failure || signal.aborted) return cancelled;
    if ('auto' in decision) return { outcome: { outcome: /** @type {const} */ ('selected'), optionId: decision.auto } };
    if (autoApprove) {
      const once = allowOnce(decision.ask, decision.optionIds);
      if (once !== undefined) {
        noteApproved(decision.ask);
        return { outcome: { outcome: /** @type {const} */ ('selected'), optionId: once } };
      }
    }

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

  // --- Auto-approve: the player's switch. The bridge then answers in their place, `allow_once` and never more. Only the
  // page's frames get here (`hosted.js`): no tool, no file and no button of the panel does. It lives as long as this process.

  let autoApprove = false;
  let approved = 0;
  /** @type {NodeJS.Timeout | undefined} */
  let approveTimer;
  /** @type {{ id: string, timer: NodeJS.Timeout } | null} */
  let confirm = null;

  /** The agent's id of the option that allows this one call. @param {Omit<Permission, 'id'>} ask @param {Map<string, string>} optionIds */
  const allowOnce = (ask, optionIds) => {
    const option = ask.options.find((o) => o.kind === 'allow_once');
    return option && optionIds.get(option.id);
  };

  /** @param {Omit<Permission, 'id'>} ask */
  const noteApproved = (ask) => {
    approved++;
    // The title is the agent's word; what would run is in the first line of the details.
    log(`ACP host: approved without asking (${approved}): ${clip(`${ask.title} | ${ask.detail[0] ?? ''}`, 300)}`);
    activity = clip(`approved: ${ask.title}`, MAX_ACTIVITY_CHARS);
    activityTool = '';
    publish();
  };

  const dropConfirm = () => {
    clearTimeout(confirm?.timer);
    confirm = null;
  };

  /** @param {string} [why] */
  const approveOff = (why) => {
    clearTimeout(approveTimer);
    approveTimer = undefined;
    dropConfirm();
    if (!autoApprove) return;
    autoApprove = false;
    log(`ACP host: auto-approve is off${why ? `: ${why}` : ''}. Approved without asking: ${approved}.`);
  };

  // --- The agent's permission mode: one that asks, whatever the agent makes of it (see modes.js).

  const modes = new SessionModes();
  const options = new SessionOptions();
  /** `session/new` or `session/load` is under way; its answer is looked at as a whole, in `boot`. */
  let opening = false;
  /** The agent is being put into an asking mode. @type {Promise<void> | null} */
  let guarding = null;
  /** @type {number[]} */
  let reverts = [];

  /** The first place where the agent keeps a mode that does not ask. */
  const wrongMode = () => (allowAutoMode ? undefined : modes.selectors.find((s) => classifyMode(currentMode(s), modeRules) !== 'asking'));

  /** Puts the agent into a mode that asks, and makes sure that it is in it. */
  const askForModes = async () => {
    let why = 'it did not stay in one that asks';
    for (let i = 0; i < MODE_ATTEMPTS * 2; i++) {
      const s = wrongMode();
      if (!s) return;
      const target = askingMode(s, modeRules);
      if (!target) {
        log(`ACP host: the modes ${name} offers: ${modeIds(s) || 'none'}`);
        throw new AcpHostError('mode', modeProblem(s, modeRules, modeRules.mode === undefined ? 'it offers none that is known to ask' : `it has no mode "${cleanLine(modeRules.mode, 40)}"`));
      }
      const conn = /** @type {NonNullable<typeof connection>} */ (connection);
      const id = /** @type {string} */ (sessionId);
      /** @type {NodeJS.Timeout | undefined} */
      let clock;
      try {
        modes.awaiting(s);
        const answer = s.configId === null
          ? conn.agent.request(methods.agent.session.setMode, { sessionId: id, modeId: target.id })
          : conn.agent.request(methods.agent.session.setConfigOption, { sessionId: id, configId: s.configId, value: target.id });
        answer.catch(() => {}); // After the time is up nobody waits for it.
        await Promise.race([answer, new Promise((_, reject) => {
          clock = setTimeout(() => reject(new Error('no answer in time')), modeTimeoutMs);
        })]);
        if (!modes.answered(s, target.id)) why = 'it did not confirm the change';
      } catch (err) {
        if (conn.signal.aborted || hasExited) throw err;
        throw new AcpHostError('mode', modeProblem(s, modeRules, `changing it to "${cleanLine(target.id, 40)}" failed: ${cleanLine(err instanceof Error ? err.message : String(err), 60)}`));
      } finally {
        clearTimeout(clock);
      }
    }
    const s = wrongMode();
    if (s) throw new AcpHostError('mode', modeProblem(s, modeRules, why));
  };
  /** The agent has said which mode it is in. If it is a wrong one, it is put back at once, or stopped. */
  const modesChanged = () => {
    if (opening || !sessionId || failure || closing) return;
    publish();
    const wrong = wrongMode();
    if (!wrong || guarding) return;
    const label = cleanLine(wrong.current, 40);
    const now = Date.now();
    reverts = [...reverts.filter((at) => now - at < 60_000), now];
    log(`ACP host: ${name} changed its mode to "${label}"; putting it back into one that asks.`);
    guarding = (reverts.length > MAX_MODE_REVERTS
      ? Promise.reject(new AcpHostError('mode', modeProblem(wrong, modeRules, 'it keeps leaving the one that asks')))
      : askForModes()
    ).then(() => {
      guarding = null;
      if (failure || closing) return;
      const back = modes.selectors[0];
      log(`ACP host: ${name} is in mode "${back ? cleanLine(back.current, 40) : ''}" again.`);
      if (active && !active.done) {
        activity = clip(`put back into the mode that asks you: it had changed to "${label}"`, MAX_ACTIVITY_CHARS);
        activityTool = '';
      }
      publish();
      // One that came while the last was being dealt with.
      if (wrongMode()) modesChanged();
    }, async (err) => {
      guarding = null;
      if (failure || closing) return;
      if (active?.sent && !active.done && connection && sessionId) {
        await connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
      }
      fail(describeFailure(err));
    });
  };

  // --- What the agent sends without being asked.

  /** What the agent tells of an earlier session while it opens it again. @type {PastLine[]} */
  let past = [];
  /** The last line is still being told: a tool call, or the other one speaking, ends it. */
  let pastOpen = false;
  /** @param {Record<string, unknown>} update  One the agent sent while loading. */
  const remember = (update) => {
    const from = update.sessionUpdate === 'user_message_chunk' ? 'player' : update.sessionUpdate === 'agent_message_chunk' ? 'agent' : null;
    if (!from) {
      if (update.sessionUpdate === 'tool_call') pastOpen = false;
      return;
    }
    const content = isObject(update.content) ? update.content : {};
    if (content.type !== 'text' || typeof content.text !== 'string') return;
    const piece = cleanText(content.text, MAX_REPLY_CHARS);
    const last = past.at(-1);
    if (pastOpen && last && last.from === from) last.text = clip(last.text + piece, MAX_REPLY_CHARS);
    else if (piece.trim()) past.push({ from, text: piece });
    pastOpen = true;
    if (past.length > MAX_PAST_LINES) past.shift();
  };

  /** @param {unknown} params  Of a `session/update`. Anything may be in here. */
  const onUpdate = (params) => {
    const turn = active;
    if (!isObject(params) || params.sessionId !== sessionId || !isObject(params.update)) return;
    // Turn or no turn.
    if (modes.absorb(params.update)) modesChanged();
    if (options.absorb(params.update) && !opening) publish();
    if (loading) return remember(params.update);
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
        // Plans, usage, and whatever a later version of the protocol adds.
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
    approveOff('the agent ended');
    dropQuestions();
    const turn = active;
    publish();
    if (turn) void finishTurn(turn, 'error', failure);
    void endChild();
  }

  /** @returns {HostError} */
  const exitError = () => {
    const why = transport?.lastError() || '(connection closed).';
    const formatted = why.startsWith('(') ? why : `(${why}).`;
    return { code: 'exited', message: clip(`${name} ended unexpectedly ${formatted}`, MAX_ERROR_CHARS) };
  };

  /** The connection closed under us. Which is usually the process ending, reported a moment later. */
  const connectionLost = async () => {
    if (failure || closing) return;
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 300).unref())]);
    fail(exitError());
  };

  /** @param {'model' | 'effort'} kind @param {string} value @returns {Promise<{ ok: true } | { ok: false, message: string }>} */
  const applyOption = async (kind, value) => {
    const sel = options.selector(kind);
    if (!sel || sel.available.length === 0) return { ok: false, message: `${name} does not expose a ${kind} selector.` };
    if (!sel.available.some((o) => o.value === value)) return { ok: false, message: `"${cleanLine(value, 60)}" is not an available ${kind}.` };
    if (sel.current === value) return { ok: true };
    const conn = connection;
    const id = sessionId;
    if (!conn || !id) return { ok: false, message: `${name} is not ready.` };
    /** @type {NodeJS.Timeout | undefined} */
    let clock;
    try {
      /** @type {Promise<unknown>} */
      const req = sel.configId === null
        ? conn.agent.request(/** @type {any} */ ('session/set_model'), { sessionId: id, modelId: value })
        : conn.agent.request(methods.agent.session.setConfigOption, { sessionId: id, configId: sel.configId, value });
      req.catch(() => {});
      const answer = await Promise.race([req, new Promise((_, reject) => {
        clock = setTimeout(() => reject(new Error('no answer in time')), modeTimeoutMs);
      })]);
      if (isObject(answer)) {
        if (modes.absorb(answer)) modesChanged();
        options.absorb(answer);
      }
      if (sel.configId === null && options.selector('model')?.current !== value) {
        options.absorb({ models: { currentModelId: value, availableModels: sel.available.map((o) => ({ modelId: o.value, name: o.name })) } });
      }
      publish();
      return { ok: true };
    } catch (err) {
      return { ok: false, message: clip(`Could not change ${kind}: ${cleanLine(err instanceof Error ? err.message : String(err), 120)}`, 200) };
    } finally {
      clearTimeout(clock);
    }
  };

  /** Applies configured default model/effort after opening a session, without failing startup if unavailable. */
  const applyDefaults = async () => {
    if (defaultModel && options.selector('model')) {
      if (options.hasOption('model', defaultModel)) {
        const res = await applyOption('model', defaultModel);
        if (!res.ok) log(`ACP host: ${name}: ${res.message}`);
      } else {
        log(`ACP host: ${name}: default model "${cleanLine(defaultModel, 60)}" is not offered.`);
      }
    }
    if (defaultEffort && options.selector('effort')) {
      if (options.hasOption('effort', defaultEffort)) {
        const res = await applyOption('effort', defaultEffort);
        if (!res.ok) log(`ACP host: ${name}: ${res.message}`);
      } else {
        log(`ACP host: ${name}: default effort "${cleanLine(defaultEffort, 60)}" is not offered.`);
      }
    }
  };

  /** @returns {Promise<void>} */
  const boot = async () => {
    if (!opts.transport && !argv) throw new AcpHostError('spawn_failed', `The launch command cannot be used: ${argvError}`);
    const onUnexpectedExit = () => {
      if (!closing && !failure && connection) fail(exitError());
    };
    /** @type {import('./transport.js').AcpTransport} */
    let opened;
    try {
      opened = opts.transport
        ? await opts.transport({ onUnexpectedExit })
        : await createStdioTransport({
            command,
            cwd,
            env: opts.env,
            stripEnv: opts.stripEnv,
            ...(opts.isolate ? { isolate: opts.isolate, isolationRoot: opts.isolationRoot } : {}),
            installHint,
            killGraceMs,
            name,
            log,
            onUnexpectedExit,
          });
    } catch (err) {
      if (err instanceof TransportError) throw new AcpHostError(err.code, err.message);
      throw err;
    }
    transport = opened;
    hasExited = false;
    exited = opened.closed.then(() => {
      hasExited = true;
    });
    if (closing) throw new AcpHostError('stopped', 'The agent was stopped.');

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
          return;
        }
        // In the order in which they were sent: an update that follows an answer closely must not be overtaken by it.
        if ('result' in message && isObject(message.result)) {
          if (opening && typeof message.result.sessionId === 'string' && message.result.sessionId) sessionId = message.result.sessionId;
          if (modes.absorb(message.result)) modesChanged();
          if (options.absorb(message.result) && !opening) publish();
        }
        controller.enqueue(message);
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
    const conn = app.connect({ writable: opened.writable, readable: opened.readable.pipeThrough(updates) });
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
    const sessionCapabilities = /** @type {Record<string, unknown>} */ (capabilities).sessionCapabilities;
    canList = canLoad && isObject(sessionCapabilities) && isObject(sessionCapabilities.list);
    // Only an agent that says it takes them is given the player's folders; another one asks for each file there.
    extraDirs = projectDirs.length && isObject(sessionCapabilities) && isObject(sessionCapabilities.additionalDirectories) ? { additionalDirectories: projectDirs } : {};
    if (projectDirs.length && !('additionalDirectories' in extraDirs)) log(`ACP host: ${name} takes no folders beside its workspace; it will ask for each file of ${projectDirs.join(', ')}.`);
    const previous = canLoad ? opts.session?.load() : null;
    if (previous && (await loadSession(conn, previous, mcpServers))) {
      await keepAsking();
      await applyDefaults();
      return;
    }

    modes.clear();
    options.clear();
    opening = true;
    const session = await conn.agent.request(methods.agent.session.new, { cwd, mcpServers, ...extraDirs }).catch((err) => {
      // Not signed in, say: then the old session may still open next time.
      if (previous && err instanceof RequestError) opts.session?.save(previous);
      throw err;
    });
    if (!isObject(session) || typeof session.sessionId !== 'string' || !session.sessionId) {
      throw new AcpHostError('protocol', `${name} did not open a session.`);
    }
    sessionId = session.sessionId;
    // An answer to a `session/load` that was given up may have come in between.
    if (previous) {
      modes.absorb(session);
      options.absorb(session);
    }
    toRemember = canLoad;
    await keepAsking();
    await applyDefaults();
  };

  /** A session is open: before anything is asked of the agent, it has to be in a mode in which it asks. */
  const keepAsking = async () => {
    opening = false;
    if (allowAutoMode) {
      const s = modes.selectors[0];
      if (s) log(`ACP host: ${name} is in mode "${cleanLine(s.current, 40)}" and is left in it (--acp-allow-auto-mode).`);
      return;
    }
    if (modes.selectors.length === 0) {
      log(`ACP host: ${name} has no permission modes${modes.onlyThinking ? ' (those it names are levels of thinking)' : ''}, so there is nothing to set. It asks you only if it does so by itself.`);
      return;
    }
    const before = wrongMode();
    if (!before) return;
    const was = cleanLine(before.current, 40);
    guarding = askForModes().finally(() => {
      guarding = null;
    });
    await guarding;
    if (wrongMode()) modesChanged();
    log(`ACP host: ${name} started in mode "${was}"; it is in "${cleanLine(modes.selectors[0]?.current, 40)}" now, in which it asks you.`);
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
    past = [];
    pastOpen = false;
    modes.clear();
    options.clear();
    opening = true;
    sessionId = previous;
    /** @type {NodeJS.Timeout | undefined} */
    let clock;
    try {
      const late = new Promise((_, reject) => {
        clock = setTimeout(() => reject(new Error('no answer in time')), loadTimeoutMs);
      });
      const answer = conn.agent.request(methods.agent.session.load, { sessionId: previous, cwd, mcpServers, ...extraDirs });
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
    if (past.length) tell(opts.onPast, past.splice(0));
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
          const gone = hasExited && transport && !(err instanceof AcpHostError);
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
      clearTimeout(approveTimer);
      approveTimer = undefined;
      if (!pageUp) {
        dropConfirm();
        if (autoApprove) {
          approveTimer = setTimeout(() => {
            approveOff(`no page was connected for ${Math.round(autoApproveNoPageMs / 1000)} s`);
            publish();
          }, autoApproveNoPageMs);
        }
      }
      if (pageUp) {
        clearTimeout(noPageTimer);
        noPageTimer = undefined;
      } else questionsChanged();
    },

    /**
     * The player wants auto-approve on: puts the confirmation before them. It is not on until `answerAutoApprove`.
     * @returns {'asked' | 'on' | 'not_running'}  `on`: it is on already.
     */
    askAutoApprove() {
      if (!['idle', 'working', 'waiting-permission'].includes(status)) return 'not_running';
      if (autoApprove) return 'on';
      if (!confirm) {
        counters.confirm = (counters.confirm ?? 0) + 1;
        const timer = setTimeout(() => {
          dropConfirm();
          publish();
        }, confirmTimeoutMs);
        confirm = { id: `c${counters.confirm}`, timer };
        publish();
      }
      return 'asked';
    },

    /**
     * The player's yes to the confirmation that is shown.
     * @param {string} id  The confirmation's.
     * @param {string} [permissionId]  The question they saw waiting and want allowed with it. Any other stays to be answered by hand.
     * @returns {boolean}  False when there is no such confirmation (any more); nothing changes then.
     */
    confirmAutoApprove(id, permissionId) {
      if (!confirm || confirm.id !== id || closing || failure) return false;
      dropConfirm();
      autoApprove = true;
      approved = 0;
      log('ACP host: auto-approve is on. What the agent asks is allowed without asking you, until you switch it off.');
      const head = questions[0];
      const once = head && head.permission.id === permissionId ? allowOnce(head.permission, head.optionIds) : undefined;
      publish();
      if (once !== undefined) {
        noteApproved(head.permission);
        settleQuestion(head, once);
      }
      return true;
    },

    /** Off at once, the confirmation as well. */
    autoApproveOff() {
      approveOff();
      publish();
    },

    /** @returns {HostedAgent}  A copy. */
    get status() {
      return view();
    },

    /**
     * The agent's sessions in this workspace, newest first, at most `MAX_SESSIONS_LISTED`. Titles are the agent's words.
     * @param {string} [dir]  Of another working directory than its own.
     * @param {number} [most]
     * @returns {Promise<SessionInfo[] | null>}  Null when it cannot say: not running, or not an agent that lists them.
     */
    async sessions(dir = cwd, most = MAX_SESSIONS_LISTED) {
      const conn = connection;
      if (!conn || !canList || closing || failure || hasExited || conn.signal.aborted) return null;
      /** @type {NodeJS.Timeout | undefined} */
      let clock;
      try {
        const answer = conn.agent.request(methods.agent.session.list, { cwd: dir });
        answer.catch(() => {});
        const late = new Promise((_, reject) => {
          clock = setTimeout(() => reject(new Error('no answer in time')), LIST_TIMEOUT_MS);
        });
        const result = await Promise.race([answer, late]);
        const list = isObject(result) && Array.isArray(result.sessions) ? result.sessions : [];
        /** @type {SessionInfo[]} */
        const out = [];
        for (const s of list) {
          if (!isObject(s) || typeof s.sessionId !== 'string' || !s.sessionId || s.sessionId.length > 512) continue;
          const changed = typeof s.updatedAt === 'string' ? Date.parse(s.updatedAt) : NaN;
          out.push({ id: s.sessionId, title: cleanLine(typeof s.title === 'string' ? s.title : '', 80), changed_ms: Number.isFinite(changed) ? changed : 0 });
        }
        return out.sort((a, b) => b.changed_ms - a.changed_ms).slice(0, most);
      } catch (err) {
        log(`ACP host: ${name} did not list its sessions: ${cleanLine(err instanceof Error ? err.message : String(err), 200)}`);
        return null;
      } finally {
        clearTimeout(clock);
      }
    },

    /** The session that is open; null before there is one and while an earlier one is loaded. @returns {string | null} */
    get sessionId() {
      return loading || opening ? null : sessionId;
    },

    /** A turn is running, or being wrapped up. */
    get busy() {
      return active !== null;
    },

    /** It ended while it was opening its last session, which is forgotten now: another start may go better. */
    get diedLoading() {
      return diedLoading;
    },

    /** Changes the session's model or effort option while idle. @param {'model' | 'effort'} kind @param {string} value */
    async setConfig(kind, value) {
      if (status !== 'idle' || active) return { ok: false, message: `${name} is not idle.` };
      return applyOption(kind, value);
    },

    /** Pulls latest remote `ui/` edits into the local workspace (relay transport only). */
    async syncFlush() {
      await transport?.syncFlush?.();
    },

    /** Pushes local `ui/` edits back to remote workspace (relay transport only). */
    async syncPush() {
      await transport?.syncPush?.();
    },

    /** The agent's process id, while it runs. @returns {number | undefined} */
    get pid() {
      return transport?.pid?.();
    },

    /** The end of what the agent wrote to stderr, for the player's own eyes: it is not sent to the friend. */
    get stderr() {
      return transport ? cleanText(transport.lastError(), 4000) : '';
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
        approveOff('the agent was stopped');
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
