import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitCommandLine } from './acp/argv.js';
import { createAcpHost } from './acp/host.js';
import { MCP_SERVER_NAME, mcpServersFor } from './acp/mcpStdio.js';
import { nameOfCommand } from './acp/naming.js';
import { createSessionStore } from './acp/sessionStore.js';
import { cleanLine, clip } from './acp/text.js';
import { createHttpTransport, createRelayTransport, createWsTransport } from './acp/transport.js';
import { PageError } from './pageLink.js';
import {
  HOSTED_AGENT_ID, MAX_AGENT_NAME_CHARS, MAX_REQUEST_CHARS, MAX_SAY_CHARS, isObject,
  readAgentConfig, readAutoApprove, readChangeAction, readPermissionAnswer, readProviderSelect, readSessionOpen, readUiInput,
} from './protocol.js';
import { tokenMatches } from './security.js';
import { createUiHost } from './ui/index.js';

/**
 * The agent the bridge hosts itself (`--acp-agent`, or `providers` in `config.json`): one active
 * ACP connection at a time (`stdio`, `relay`, `ws`, or `http`) and the shared panel it writes for
 * its player (`ui/`), tied to the page and per-provider conversation buckets of `bridge.js`.
 * Contract: protocol/agent-ui.md. Design: docs/ACP-AGENT-UI.md.
 *
 * @typedef {import('./protocol.js').PlayerRequest} PlayerRequest
 * @typedef {import('./protocol.js').ChatMessage} ChatMessage
 * @typedef {import('./acp/host.js').HostedAgent} HostedAgent
 * @typedef {import('./config.js').NormalizedProvider} NormalizedProvider
 * @typedef {import('./config.js').McpConfig} McpConfig
 *
 * @typedef {object} HostedOptions
 * @property {string} workspaceDir  The agent's working directory; made if it is not there.
 * @property {boolean} [askRoomTools]  Ask the player about the agent's use of the room's tools as well (default false).
 * @property {NormalizedProvider[]} [providers]  Configured ACP providers (enables multi-provider switching & `providers` frame).
 * @property {string | null} [defaultProvider]  Initial provider id when `providers` is set.
 * @property {McpConfig} [mcp]  Optional remote MCP endpoint config for generic `ws`/`http` ACP servers.
 *
 * @typedef {HostedOptions & Omit<import('./acp/host.js').AcpHostOptions,
 *   'cwd' | 'uiDir' | 'readOnlyPaths' | 'mcpServers' | 'firstPrompt' | 'log' | 'onStatus' | 'onReply' | 'onUpdate' | 'onFileWritten' |
 *   'beforeTurn' | 'afterTurn' | 'knownAs' | 'counters' | 'session' | 'ownTools' | 'transport' | 'providerId' | 'defaultModel' |
 *   'defaultEffort' | 'modelFilter'>} AcpOptions
 */

const SHIM = fileURLToPath(new URL('../bin/lobby-bridge-mcp-stdio.js', import.meta.url));
const SCREENSHOT_INTERVAL_MS = 500;
const MAX_STATE_CHARS = 2000;
/** Two failed restarts within this long, and a request no longer starts the agent by itself. */
const RESTART_WINDOW_MS = 60_000;
/** So many requests of the player wait for a busy agent; one more is not delivered. */
const MAX_WAITING = 20;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
/**
 * The bridge's own tools that the hosted agent uses without the player being asked: they change the room and the
 * panel, which is what the agent is there for, and the page checks every argument. Not among them is
 * `world_upload_asset`, which with a `path` reads a file of the player's and can show it to their friend. A tool
 * that is added to `tools.js` is asked about until it is listed here.
 */
export const UNASKED_ROOM_TOOLS = Object.freeze([
  'world_spawn', 'world_update', 'world_remove', 'world_clear', 'world_get', 'world_set_physics', 'world_events', 'world_assets',
  'world_play_sound', 'lobby_next_request', 'lobby_say', 'lobby_screenshot', 'rules_load', 'rules_unload', 'rules_list', 'ui_check',
  'ui_screenshot',
]);

const FIRST_PROMPT = `You are hosted in a VR lobby: a small room two people share. You help one of them, your player. This directory is your workspace. Read its AGENTS.md before you do anything else; it says how to build your player a panel by writing files under ui/, and which rules hold. Edit nothing outside ui/. Before you write a widget, read the recipe in recipes/ that is nearest to it. After every edit call ui_check, then ui_screenshot, before you say that it is done.
You change the room itself with the tools of the MCP server vr-lobby (world_*, rules_*, lobby_*). What your player types or says arrives as a prompt like this one, so do not call lobby_next_request. Your answer is shown to them in a headset: keep it to a sentence or two.
The player's first request:`;

/** @param {NormalizedProvider} p */
const providerKey = (p) => (p.transport === 'stdio' ? p.command ?? '' : `${p.transport}:${p.url ?? ''}:${p.agent ?? ''}`);

/**
 * @param {object} deps
 * @param {AcpOptions} deps.options
 * @param {(line: string) => void} deps.log
 * @param {import('./pageLink.js').PageLink} deps.page
 * @param {(line: Omit<ChatMessage, 'id' | 'at_ms'>) => unknown} deps.record  Adds a line to the conversation.
 * @param {(agent: { id: string, name: string }, args: Record<string, unknown>) => Promise<unknown>} deps.say  Shows a caption from an agent and records it.
 * @param {() => void} deps.changed  The agent's entry in the list may have changed.
 * @param {() => void} deps.disconnect  Ends the agent's own MCP sessions.
 * @param {(providerId: string | null) => void} [deps.onProviderSwitch]  Swaps per-provider chat history in `bridge.js`.
 */
export function createHosted({ options, log, page, record, say, changed, disconnect, onProviderSwitch }) {
  const { workspaceDir, askRoomTools = false, providers: configuredProviders, defaultProvider, mcp, ...legacyHostOptions } = options;
  const dir = resolve(workspaceDir);
  const multiProvider = Array.isArray(configuredProviders);

  /** @type {NormalizedProvider[]} */
  const providerList = multiProvider
    ? configuredProviders
    : [{
        id: 'default',
        name: clip(cleanLine(legacyHostOptions.name ?? '', 60), MAX_AGENT_NAME_CHARS) || (() => {
          try {
            return nameOfCommand(splitCommandLine(legacyHostOptions.command ?? ''));
          } catch {
            return 'Agent';
          }
        })(),
        transport: 'stdio',
        command: legacyHostOptions.command ?? '',
        allowAutoMode: legacyHostOptions.allowAutoMode === true,
        autoAllowEdits: legacyHostOptions.autoAllowEdits !== false,
        askRoomTools,
        ...(legacyHostOptions.installHint ? { installHint: legacyHostOptions.installHint } : {}),
        ...(legacyHostOptions.mode ? { mode: legacyHostOptions.mode } : {}),
        ...(legacyHostOptions.askMode ? { askMode: legacyHostOptions.askMode } : {}),
        ...(legacyHostOptions.autoModes ? { autoModes: legacyHostOptions.autoModes } : {}),
        ...(legacyHostOptions.env ? { env: legacyHostOptions.env } : {}),
      }];

  const providersById = new Map(providerList.map((p) => [p.id, p]));
  /** @type {string | null} */
  let activeId = multiProvider
    ? (defaultProvider === null ? null : (defaultProvider && providersById.has(defaultProvider) ? defaultProvider : (providerList[0]?.id ?? null)))
    : (providerList[0]?.id ?? null);
  /** Remembers last selected model/effort per provider during this bridge run. @type {Map<string, { model?: string, effort?: string }>} */
  const overrides = new Map();
  let switchSeq = 0;

  const activeProvider = () => (activeId !== null ? providersById.get(activeId) ?? null : null);
  const legacyGivenName = !multiProvider ? clip(cleanLine(legacyHostOptions.name ?? '', 60), MAX_AGENT_NAME_CHARS) : '';

  /** Tells this agent's own MCP sessions from those of others. Another one for every process. */
  let nonce = '';
  let remoteBearer = '';
  const renewNonce = () => {
    nonce = randomBytes(24).toString('base64url');
    remoteBearer = randomBytes(24).toString('base64url');
  };
  renewNonce();

  /** As the page's list of agents takes it. @type {{ id: string, name: string, client?: string }} */
  const agent = { id: HOSTED_AGENT_ID, name: activeProvider()?.name ?? 'Agent' };
  const ref = () => ({ id: agent.id, name: agent.name });

  /** @returns {import('./protocol.js').ProviderInfo[]} */
  const publicProviders = () => providerList.map((p) => ({ id: p.id, name: p.name, transport: p.transport }));
  const tellProviders = () => {
    if (multiProvider) page.notify({ event: 'providers', active: activeId, providers: publicProviders() });
  };

  /** @type {ReturnType<typeof createAcpHost> | null} */
  let host = null;
  /** Why there is no host. @type {HostedAgent['error']} */
  let failure;
  /** The agent used `lobby_say` in this turn: its answer needs no caption of its own. */
  let spoke = false;
  let shotAt = -Infinity;
  let closed = false;
  let port = 0;
  /** Between one process and the next: to the page the agent is starting. */
  let between = false;
  /** A start under way. Resolves with whether the agent is ready; never rejects. @type {Promise<boolean> | null} */
  let launching = null;
  let restartFailedAt = -Infinity;
  /** Restarting failed twice in a short while: only the player's explicit wish starts it again. */
  let onlyWhenTold = false;
  /** Turns and questions go on counting across processes: the page takes a known question id for answered. */
  const counters = { turn: 0, question: 0, confirm: 0 };

  /**
   * To the page a start has failed only when it is over (see launch): from then on Restart and requests do something again.
   * @returns {HostedAgent}
   */
  const status = () => {
    const providerMeta = multiProvider && activeId ? { provider_id: activeId } : {};
    if (between || (launching && !closed && host?.status.status === 'error')) {
      return { name: agent.name, status: 'starting', ...providerMeta };
    }
    if (host) return { ...host.status, ...providerMeta };
    return { name: agent.name, status: failure ? 'error' : 'stopped', ...providerMeta, ...(failure ? { error: failure } : {}) };
  };

  /** @param {HostedAgent} now */
  const tellStatus = (now) => {
    agent.name = clip(now.name, MAX_AGENT_NAME_CHARS);
    page.notify({ event: 'agent', agent: now });
    changed();
    if (waiting.length) setImmediate(drain);
  };

  /**
   * What the player asked while the agent was busy or starting, oldest first.
   * @type {Array<{ send: () => { ok: boolean, code?: string }, settle: (line: Partial<ChatMessage>) => void }>}
   */
  const waiting = [];
  const giveUp = () => {
    for (const { settle } of waiting.splice(0)) settle({ undelivered: true });
  };
  const drain = () => {
    while (waiting.length && !closed) {
      if (isDown()) {
        if (!activeProvider() || onlyWhenTold) giveUp();
        else void restart().then((ok) => (ok ? drain() : giveUp()));
        return;
      }
      if (status().status !== 'idle') return;
      const next = waiting[0];
      const sent = next.send();
      if (!sent.ok && sent.code === 'busy') return;
      waiting.shift();
      next.settle(sent.ok ? { taken_by: ref() } : { undelivered: true });
      if (sent.ok) return;
    }
  };

  /** Starts a turn, and records what was asked if it did. @param {string} text @param {string} [context] */
  const prompt = (text, context) =>
    host ? host.prompt(context ? `${text}\n\n${context}` : text) : { ok: /** @type {const} */ (false), message: failure?.message ?? `${agent.name} is not running.` };

  const ui = createUiHost({
    dir,
    log,
    onUi: (frame) => page.notify({ event: 'ui', ...frame }),
    onChange: (change) => page.notify({ event: 'agent_change', change }),
    invokeWorld: (op, args) => (op === 'say' ? say(agent, args) : page.request(/** @type {any} */ (op), /** @type {any} */ (args))),
    prompt(text) {
      const sent = prompt(text);
      if (sent.ok) record({ from: 'player', text, panel: true, agent: ref(), taken_by: ref() });
      return sent;
    },
    cancel: () => void host?.cancel(),
  });

  /** @param {import('./acp/host.js').Reply} reply */
  const onReply = (reply) => {
    page.notify({ event: 'agent_reply', ...reply });
    if (!reply.done) return;
    // A new conversation is among the agent's sessions, and has its title, once it has an answer in it.
    setTimeout(() => void tellSessions(), 500).unref();
    const text = clip(reply.text.trim(), MAX_REQUEST_CHARS);
    if (!text) return;
    record({ from: 'agent', text, agent: ref() });
    if (spoke || closed || !page.connected || reply.stop === 'cancelled' || reply.stop === 'error') return;
    page.request('say', { text: clip(text, MAX_SAY_CHARS), agent: ref() }).catch((err) => log(`The answer could not be shown as a caption: ${err.message}`));
  };

  /** Makes the workspace and the panel ready. @returns {boolean} */
  const openWorkspace = () => {
    try {
      mkdirSync(dir, { recursive: true });
      ui.start();
      failure = undefined;
      return true;
    } catch (err) {
      failure = { code: 'workspace', message: clip(`The workspace ${dir} cannot be used: ${err instanceof Error ? err.message : String(err)}`, 400) };
      log(`Agent workspace: ${failure.message}`);
      return false;
    }
  };

  /** @param {NormalizedProvider} p */
  const makeTransport = (p) => {
    if (p.transport === 'relay') {
      return () => createRelayTransport({
        url: /** @type {string} */ (p.url),
        token: p.token,
        agent: p.agent,
        cwd: dir,
        bridgePort: port,
        onRemoteUiChanged: () => ui.refresh(),
        log,
      });
    }
    if (p.transport === 'ws') {
      return () => createWsTransport({
        url: /** @type {string} */ (p.url),
        token: p.token,
        headers: p.headers,
        cwd: dir,
        remoteCwd: p.remoteCwd,
      });
    }
    if (p.transport === 'http') {
      return () => createHttpTransport({
        url: /** @type {string} */ (p.url),
        token: p.token,
        headers: p.headers,
        cwd: dir,
        remoteCwd: p.remoteCwd,
      });
    }
    return undefined;
  };

  /** @param {NormalizedProvider} p */
  const sessionStoreFor = (p) => createSessionStore({
    dir,
    command: providerKey(p),
    providerId: multiProvider ? p.id : undefined,
    log,
  });

  /** @param {NormalizedProvider} p */
  const newHost = (p) => {
    renewNonce();
    const session = sessionStoreFor(p);
    const ov = overrides.get(p.id);
    const usePublicMcp = (p.transport === 'ws' || p.transport === 'http') && Boolean(mcp?.publicUrl);
    const mcpServers = mcpServersFor({
      port,
      bridgeBin: SHIM,
      query: `acp=${nonce}`,
      publicUrl: usePublicMcp ? mcp?.publicUrl : undefined,
      bearer: usePublicMcp ? remoteBearer : undefined,
    });
    const customTransport = makeTransport(p);
    const givenName = multiProvider ? p.name : (legacyGivenName || undefined);
    const mine = createAcpHost({
      ...legacyHostOptions,
      ...(customTransport ? { transport: customTransport } : { command: p.command }),
      name: givenName,
      knownAs: p.name,
      providerId: multiProvider ? p.id : undefined,
      defaultModel: ov?.model ?? p.model,
      defaultEffort: ov?.effort ?? p.effort,
      modelFilter: p.models,
      installHint: p.installHint,
      autoAllowEdits: p.autoAllowEdits,
      mode: p.mode,
      askMode: p.askMode,
      autoModes: p.autoModes,
      allowAutoMode: p.allowAutoMode,
      env: p.env,
      counters,
      session,
      cwd: dir,
      uiDir: join(dir, 'ui'),
      readOnlyPaths: ['AGENTS.md', 'recipes'],
      mcpServers,
      ownTools: p.askRoomTools ? undefined : { server: MCP_SERVER_NAME, allow: UNASKED_ROOM_TOOLS },
      firstPrompt: FIRST_PROMPT,
      log,
      onStatus: (now) => {
        if (between || host !== mine || (launching && !closed && now.status === 'error')) return;
        tellStatus(now);
      },
      onReply,
      onFileWritten: () => ui.refresh(),
      onUpdate({ kind, status: state }) {
        if (kind === 'tool_call_update' && (state === 'completed' || state === 'failed')) ui.refresh();
      },
      beforeTurn() {
        spoke = false;
        ui.beginTurn();
      },
      async afterTurn() {
        await mine.syncFlush();
        ui.endTurn();
      },
    });
    host = mine;
    mine.pageConnected(page.connected);
    return mine;
  };

  /** Ends what is left of the last process: the program/socket and its connection to the tools. */
  const tearDown = async () => {
    if (!host) return;
    between = true;
    tellStatus(status());
    await host.close();
    host = null;
    renewNonce();
    disconnect();
    delete agent.client;
  };

  /** Starts the currently active provider. What goes wrong is its status. */
  const launch = () => {
    launching ??= (async () => {
      await tearDown();
      if (closed) return false;
      const usable = openWorkspace();
      if (!usable) {
        between = false;
        return false;
      }
      const p = activeProvider();
      if (!p) {
        between = false;
        failure = undefined;
        tellStatus(status());
        return false;
      }
      agent.name = p.name;
      between = false;
      let mine = newHost(p);
      const ready = () => mine.start().then(() => true, () => false);
      if (await ready()) return !closed;
      if (closed || !mine.diedLoading) return false;
      log(`${agent.name} did not survive opening its last session; starting it once more with a fresh one.`);
      await tearDown();
      if (closed || activeProvider()?.id !== p.id) return false;
      between = false;
      mine = newHost(p);
      return (await ready()) && !closed;
    })().then((ok) => {
      launching = null;
      if (!ok && !closed) tellStatus(status());
      if (!closed) void tellSessions();
      return ok;
    });
    return launching;
  };

  /** The conversations the page was last told of: only one of them can be opened. @type {import('./acp/host.js').SessionInfo[]} */
  let listed = [];
  /** Those the player last heard listed: the numbers they say count in this. @type {import('./acp/host.js').SessionInfo[]} */
  let spoken = [];
  let switching = false;
  /** The page was last told that there are conversations to choose from. */
  let offered = false;

  /** Tells the page which conversations the agent has here, and which is open. @returns {Promise<import('./acp/host.js').SessionInfo[]>} */
  const tellSessions = async () => {
    // While it is started again there is nothing to say: the list follows as soon as it is up.
    if (between || launching) return listed;
    const mine = host;
    const sessions = mine ? await mine.sessions() : null;
    if (closed || host !== mine) return listed;
    listed = sessions ?? [];
    // An agent that is not running has none to offer, which the page knows from its status: said once, not at every turn of events.
    if (sessions === null && !offered) return listed;
    offered = sessions !== null;
    const open = mine?.sessionId ?? null;
    page.notify({ event: 'sessions', sessions: listed, current: listed.some((s) => s.id === open) ? open : null, can: sessions !== null });
    return listed;
  };

  /**
   * Goes on in another conversation of the agent, or (null) in a new one. The agent is started again for it, which ends
   * a turn that runs; what waits for it is asked in the conversation that opens.
   * @param {string | null} id  One the page was told of. @returns {Promise<boolean>}  Whether the agent is ready in it.
   */
  const openSession = async (id) => {
    const p = activeProvider();
    if (!p || closed || switching || (id !== null && !listed.some((s) => s.id === id))) return false;
    switching = true;
    try {
      if (launching) await launching;
      // Only once the old process is gone: a turn that ends late would write its own session down again.
      await tearDown();
      if (closed || activeProvider()?.id !== p.id) return false;
      sessionStoreFor(p).save(id);
      spoken = [];
      log(id === null ? `${agent.name} starts a new conversation.` : `${agent.name} goes on with another conversation.`);
      const ok = await launch();
      if (ok) {
        restartFailedAt = -Infinity;
        onlyWhenTold = false;
      }
      return ok;
    } finally {
      switching = false;
    }
  };

  /** A word from the lobby itself to the player, as a caption and a line of the conversation. @param {string} text */
  const note = (text) => {
    if (closed) return;
    say({ id: 'lobby', name: 'Lobby' }, { text: clip(text, MAX_SAY_CHARS) }).catch((err) => log(`The lobby's answer could not be shown: ${err instanceof Error ? err.message : String(err)}`));
  };

  /** Its process is gone, or never came up, and nothing is being done about it. */
  const isDown = () => !closed && !launching && ['error', 'stopped'].includes(status().status);

  /** Only ever for something the player did. @returns {Promise<boolean>}  Whether the agent is ready. */
  const restart = async () => {
    const p = activeProvider();
    if (!p) return false;
    log(`Starting ${agent.name} again.`);
    const ok = await launch();
    if (ok) {
      restartFailedAt = -Infinity;
      onlyWhenTold = false;
    } else if (!closed) {
      const now = performance.now();
      onlyWhenTold = now - restartFailedAt < RESTART_WINDOW_MS;
      restartFailedAt = now;
      if (onlyWhenTold) log(`${agent.name} could not be started again twice in a row. It stays off until you press Restart in the lobby.`);
    }
    return ok;
  };

  /** Hot-switches to another configured provider, keeping the UI panel and isolating conversations. @param {string} id */
  const selectProvider = async (id) => {
    const next = providersById.get(id);
    if (!next || closed) return;
    if (id === activeId && !isDown()) {
      tellProviders();
      page.notify({ event: 'agent', agent: status() });
      return;
    }
    const seq = ++switchSeq;
    // Mark outgoing waiting requests undelivered inside the outgoing provider's chat bucket before switching.
    giveUp();
    if (launching) {
      await launching;
      if (seq !== switchSeq || closed) return;
    }
    await tearDown();
    if (seq !== switchSeq || closed) return;
    activeId = next.id;
    agent.name = next.name;
    failure = undefined;
    restartFailedAt = -Infinity;
    onlyWhenTold = false;
    listed = [];
    spoken = [];
    if (offered) {
      offered = false;
      page.notify({ event: 'sessions', sessions: [], current: null, can: false });
    }
    onProviderSwitch?.(activeId);
    tellProviders();
    between = false;
    void launch();
  };

  return {
    agent,
    get activeProviderId() {
      return activeId;
    },

    /** Once the bridge listens. Does not wait for the agent, and never fails: what goes wrong is its status. @param {number} listeningOn */
    start(listeningOn) {
      port = listeningOn;
      void launch();
    },

    /** Whether an MCP session with this query is the hosted agent's own. @param {string | undefined} query */
    owns: (query) => tokenMatches(new URLSearchParams(query).get('acp'), nonce),

    /** Whether a bearer token matches the active remote hosted agent's MCP token. @param {string | undefined} bearer */
    ownsBearer: (bearer) => tokenMatches(bearer ?? null, remoteBearer),

    get listening() {
      return status().status === 'idle';
    },

    /** The agent called `lobby_say`. */
    spoke() {
      spoke = true;
    },

    /** @param {PlayerRequest} request */
    ask(request) {
      if (!activeProvider()) return { undelivered: true };
      /** @type {string[]} */
      const context = [];
      if (request.pointing_at && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(request.pointing_at)) {
        context.push(`The player was pointing at the entity "${request.pointing_at}".`);
      }
      if (request.spoken) context.push('This was written down from speech, so words may be misheard.');
      const send = () => prompt(request.text, context.length ? `(From the lobby: ${context.join(' ')})` : undefined);
      if (waiting.length === 0 && (!isDown() || onlyWhenTold)) {
        const sent = send();
        if (sent.ok) return { taken_by: ref() };
        const held = ('code' in sent && sent.code === 'busy') || status().status === 'starting';
        if (!held) return { undelivered: true };
      }
      if (closed || waiting.length >= MAX_WAITING) return { undelivered: true };
      return new Promise((settle) => {
        waiting.push({ send, settle });
        setImmediate(drain);
      });
    },

    /**
     * The player said a command for the lobby itself (`hostCommands.js`). Off is off; on only brings up the confirmation, as
     * speech can be misheard.
     * @param {import('./hostCommands.js').HostCommand} command
     * @returns {string}  What came of it, for the conversation.
     */
    command(command) {
      if (command.kind === 'session_new') {
        void openSession(null).then((ok) => note(ok ? 'A new conversation has started.' : 'A new conversation could not be started.'));
        return 'starting a new conversation';
      }
      if (command.kind === 'session_list') {
        void tellSessions().then((list) => {
          spoken = list;
          if (list.length === 0) return note('There are no earlier conversations to go back to.');
          const open = host?.sessionId;
          const lines = list.map((s, i) => `${i + 1}. ${clip(s.title || 'Untitled', 40)}${s.id === open ? ' (open now)' : ''}`);
          return note(`Conversations: ${lines.join(' · ')}. Say "conversation" and its number, or "new conversation".`);
        });
        return 'listing your conversations';
      }
      if (command.kind === 'session_open') {
        const { number } = command;
        void (async () => {
          const list = spoken.length ? spoken : await tellSessions();
          const chosen = list[number - 1];
          if (!chosen) return note(`There is no conversation ${number}. Say "list conversations" to hear them.`);
          const ok = await openSession(chosen.id);
          return note(ok ? `Now in: ${clip(chosen.title || 'Untitled', 60)}.` : 'That conversation could not be opened.');
        })();
        return `opening conversation ${number}`;
      }
      if (!command.on) {
        host?.autoApproveOff();
        return 'auto-approve is off';
      }
      const asked = host?.askAutoApprove() ?? 'not_running';
      if (asked === 'on') return 'auto-approve is on already';
      return asked === 'asked' ? 'auto-approve: confirm it on the panel' : 'auto-approve needs a running agent';
    },

    /** A page has connected: tells it everything. */
    greet() {
      host?.pageConnected(true);
      const { ui: frame, change } = ui.snapshotForPage();
      tellProviders();
      page.notify({ event: 'agent', agent: status() });
      page.notify({ event: 'agent_change', change });
      page.notify({ event: 'ui', ...frame });
      void tellSessions();
    },

    pageGone() {
      host?.pageConnected(page.connected);
    },

    /** @param {Record<string, unknown>} msg */
    receive(msg) {
      if (msg.event === 'ui_input') {
        const input = readUiInput(msg);
        if (!input) return;
        void ui.input(input).then((done) => {
          if (done.ok || done.stale || closed) return;
          const { revision, state } = ui.snapshotForPage().ui;
          page.notify({ event: 'ui', revision, state });
        });
      } else if (msg.event === 'session_browse') {
        void tellSessions();
      } else if (msg.event === 'session_open') {
        const wish = readSessionOpen(msg);
        // Whatever became of it, the page is not left showing a choice that was not taken.
        if (wish) void openSession(wish.session).then((ok) => (ok ? undefined : tellSessions()));
        else void tellSessions();
      } else if (msg.event === 'agent_cancel') {
        host?.cancel();
      } else if (msg.event === 'agent_restart') {
        if (isDown() && activeProvider()) void restart();
        else page.notify({ event: 'agent', agent: status() });
      } else if (msg.event === 'provider_select') {
        const id = readProviderSelect(msg);
        if (!id || !providersById.has(id)) {
          tellProviders();
          return;
        }
        void selectProvider(id);
      } else if (msg.event === 'agent_config') {
        const cfg = readAgentConfig(msg);
        if (!cfg || !host) {
          page.notify({ event: 'agent', agent: status() });
          return;
        }
        const curProviderId = activeId;
        void host.setConfig(cfg.kind, cfg.value).then((res) => {
          if (res.ok && curProviderId !== null) {
            const ov = overrides.get(curProviderId) ?? {};
            ov[cfg.kind] = cfg.value;
            overrides.set(curProviderId, ov);
          } else if (!res.ok) {
            log(`ACP host: ${res.message}`);
            page.notify({ event: 'agent', agent: status() });
          }
        });
      } else if (msg.event === 'agent_auto_approve') {
        const wish = readAutoApprove(msg);
        if (wish?.on === false) host?.autoApproveOff();
        else if (wish && wish.id !== undefined) host?.confirmAutoApprove(wish.id, wish.permission_id);
        else if (wish) host?.askAutoApprove();
        page.notify({ event: 'agent', agent: status() });
      } else if (msg.event === 'permission_answer') {
        const answer = readPermissionAnswer(msg);
        if (answer && host?.answerPermission(answer.id, answer.option_id)) return;
        if (!(typeof msg.id === 'string' && host?.askAgain(msg.id))) page.notify({ event: 'agent', agent: status() });
      } else if (msg.event === 'change_action') {
        const action = readChangeAction(msg);
        if (!action) return;
        const done = ui.changeAction(action);
        if (action === 'undo' && done.ok) void host?.syncPush();
        if (!done.ok) {
          log(`The agent's change: ${done.message}`);
          page.notify({ event: 'agent_change', change: ui.snapshotForPage().change });
        }
      }
    },

    /** For the MCP tools. */
    panel: {
      async check() {
        await host?.syncFlush();
        return ui.check();
      },
      /** @param {number} width */
      async screenshot(width) {
        if (!page.connected) throw new PageError('unavailable', 'No lobby page is connected, so nobody sees the panel now. Tell the player that you could not look at it.');
        const now = Date.now();
        if (now - shotAt < SCREENSHOT_INTERVAL_MS) throw new PageError('limit', 'At most 2 pictures of the panel a second. Wait a moment.');
        shotAt = now;
        await host?.syncFlush();
        const check = ui.check();
        const shot = await page.request('ui_screenshot', { width });
        if (!isObject(shot) || typeof shot.data_b64 !== 'string' || !IMAGE_TYPES.includes(shot.mime)) {
          throw new PageError('internal', 'The page answered with something that is not a picture.');
        }
        const { revision, state } = ui.snapshotForPage().ui;
        const widgets = check.widgets.map((w) => w.id).join(', ');
        const summary =
          `The panel as your player sees it, ${shot.width} x ${shot.height}, revision ${revision}. Widgets: ${widgets || 'none'}. ` +
          `${check.ok ? 'No errors.' : `${check.errors.length} error(s): call ui_check.`} State: ${clip(JSON.stringify(state), MAX_STATE_CHARS)}`;
        return { shot, summary };
      },
    },

    /** Stops the agent's turn and its process, then the panel. Resolves once the process is gone. */
    async close() {
      closed = true;
      giveUp();
      await host?.close();
      await launching;
      ui.close();
    },
  };
}
