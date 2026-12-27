import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAcpHost } from './acp/host.js';
import { mcpServersFor } from './acp/mcpStdio.js';
import { cleanLine, clip } from './acp/text.js';
import { PageError } from './pageLink.js';
import {
  HOSTED_AGENT_ID, MAX_AGENT_NAME_CHARS, MAX_REQUEST_CHARS, MAX_SAY_CHARS, isObject, readChangeAction, readPermissionAnswer, readUiInput,
} from './protocol.js';
import { tokenMatches } from './security.js';
import { createUiHost } from './ui/index.js';

/**
 * The agent the bridge hosts itself (`--acp-agent`): one coding agent over ACP (`acp/`) and the
 * panel it writes for its player (`ui/`), tied to the page and the conversation of `bridge.js`.
 * Contract: protocol/agent-ui.md. Design: docs/ACP-AGENT-UI.md.
 *
 * @typedef {import('./protocol.js').PlayerRequest} PlayerRequest
 * @typedef {import('./protocol.js').ChatMessage} ChatMessage
 * @typedef {import('./acp/host.js').HostedAgent} HostedAgent
 *
 * @typedef {object} HostedOptions
 * @property {string} workspaceDir  The agent's working directory; made if it is not there.
 *
 * @typedef {HostedOptions & Omit<import('./acp/host.js').AcpHostOptions,
 *   'cwd' | 'uiDir' | 'readOnlyPaths' | 'mcpServers' | 'firstPrompt' | 'log' | 'onStatus' | 'onReply' | 'onUpdate' | 'onFileWritten' |
 *   'beforeTurn' | 'afterTurn'>} AcpOptions  `command` and what else `createAcpHost` takes that is not the bridge's own business.
 */

const SHIM = fileURLToPath(new URL('../bin/lobby-bridge-mcp-stdio.js', import.meta.url));
const SCREENSHOT_INTERVAL_MS = 500;
const MAX_STATE_CHARS = 2000;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

const FIRST_PROMPT = `You are hosted in a VR lobby: a small room two people share. You help one of them, your player. This directory is your workspace. Read its AGENTS.md before you do anything else; it says how to build your player a panel by writing files under ui/, and which rules hold. Edit nothing outside ui/. Before you write a widget, read the recipe in recipes/ that is nearest to it. After every edit call ui_check, then ui_screenshot, before you say that it is done.
You change the room itself with the tools of the MCP server vr-lobby (world_*, rules_*, lobby_*). What your player types or says arrives as a prompt like this one, so do not call lobby_next_request. Your answer is shown to them in a headset: keep it to a sentence or two.
The player's first request:`;

/**
 * @param {object} deps
 * @param {AcpOptions} deps.options
 * @param {(line: string) => void} deps.log
 * @param {import('./pageLink.js').PageLink} deps.page
 * @param {(line: Omit<ChatMessage, 'id' | 'at_ms'>) => unknown} deps.record  Adds a line to the conversation.
 * @param {(agent: { id: string, name: string }, args: Record<string, unknown>) => Promise<unknown>} deps.say  Shows a caption from an agent and records it.
 * @param {() => void} deps.changed  The agent's entry in the list may have changed.
 */
export function createHosted({ options, log, page, record, say, changed }) {
  const { workspaceDir, ...hostOptions } = options;
  const dir = resolve(workspaceDir);
  /** Tells this agent's own MCP sessions from those of others. */
  const nonce = randomBytes(24).toString('base64url');
  /** As the page's list of agents takes it. @type {{ id: string, name: string, client?: string }} */
  const agent = { id: HOSTED_AGENT_ID, name: clip(cleanLine(options.name ?? '', 60), MAX_AGENT_NAME_CHARS) || 'Agent' };
  const ref = () => ({ id: agent.id, name: agent.name });

  /** @type {ReturnType<typeof createAcpHost> | null} */
  let host = null;
  /** Why there is no host. @type {HostedAgent['error']} */
  let failure;
  /** The agent used `lobby_say` in this turn: its answer needs no caption of its own. */
  let spoke = false;
  let shotAt = -Infinity;
  let closed = false;

  /** @returns {HostedAgent} */
  const status = () => host?.status ?? { name: agent.name, status: failure ? 'error' : 'stopped', ...(failure ? { error: failure } : {}) };
  /** @param {HostedAgent} now */
  const tellStatus = (now) => {
    page.notify({ event: 'agent', agent: now });
    changed();
  };

  /** Starts a turn, and records what was asked if it did. @param {string} text @param {string} [context] */
  const prompt = (text, context) =>
    host ? host.prompt(context ? `${text}\n\n${context}` : text) : { ok: /** @type {const} */ (false), message: failure?.message ?? `${agent.name} is not running.` };

  const ui = createUiHost({
    dir,
    log,
    onUi: (frame) => page.notify({ event: 'ui', ...frame }),
    onChange: (change) => page.notify({ event: 'agent_change', change }),
    // The runtime lets only the ops of the contract through, and the page checks the arguments.
    invokeWorld: (op, args) => (op === 'say' ? say(agent, args) : page.request(/** @type {any} */ (op), /** @type {any} */ (args))),
    prompt(text) {
      const sent = prompt(text);
      // Only what was sent: a button pressed again and again while the agent works would fill the conversation.
      if (sent.ok) record({ from: 'player', text, panel: true, agent: ref(), taken_by: ref() });
      return sent;
    },
    cancel: () => void host?.cancel(),
  });

  /** @param {import('./acp/host.js').Reply} reply */
  const onReply = (reply) => {
    page.notify({ event: 'agent_reply', ...reply });
    if (!reply.done) return;
    const text = clip(reply.text.trim(), MAX_REQUEST_CHARS);
    if (!text) return;
    record({ from: 'agent', text, agent: ref() });
    // Nobody wants to hear the rest of what they stopped, and an error is on the panel.
    if (spoke || closed || !page.connected || reply.stop === 'cancelled' || reply.stop === 'error') return;
    page.request('say', { text: clip(text, MAX_SAY_CHARS), agent: ref() }).catch((err) => log(`The answer could not be shown as a caption: ${err.message}`));
  };

  return {
    agent,

    /** Once the bridge listens. Does not wait for the agent, and never fails: what goes wrong is its status. @param {number} port */
    start(port) {
      try {
        mkdirSync(dir, { recursive: true });
        ui.start();
      } catch (err) {
        failure = { code: 'workspace', message: clip(`The workspace ${dir} cannot be used: ${err instanceof Error ? err.message : String(err)}`, 400) };
        log(`Agent workspace: ${failure.message}`);
        return tellStatus(status());
      }
      host = createAcpHost({
        ...hostOptions,
        name: agent.name,
        cwd: dir,
        uiDir: join(dir, 'ui'),
        readOnlyPaths: ['AGENTS.md', 'recipes'],
        mcpServers: mcpServersFor({ port, bridgeBin: SHIM, query: `acp=${nonce}` }),
        firstPrompt: FIRST_PROMPT,
        log,
        onStatus: tellStatus,
        onReply,
        onFileWritten: () => ui.refresh(),
        onUpdate({ kind, status: state }) {
          if (kind === 'tool_call_update' && (state === 'completed' || state === 'failed')) ui.refresh();
        },
        beforeTurn() {
          spoke = false;
          ui.beginTurn();
        },
        afterTurn: () => void ui.endTurn(),
      });
      // The host has logged and published why; the bridge goes on without the agent.
      host.start().catch(() => {});
    },

    /** Whether an MCP session with this query is the hosted agent's own. @param {string | undefined} query */
    owns: (query) => tokenMatches(new URLSearchParams(query).get('acp'), nonce),

    get listening() {
      return host?.status.status === 'idle';
    },

    /** The agent called `lobby_say`. */
    spoke() {
      spoke = true;
    },

    /**
     * What the player typed or said, as a prompt. Refused, not queued, while the agent is busy.
     * @param {PlayerRequest} request
     * @returns {Partial<ChatMessage>}  What became of it, for its line in the conversation.
     */
    ask(request) {
      /** @type {string[]} */
      const context = [];
      // Ids are like this (web/src/world/types.ts); anything else is not one.
      if (request.pointing_at && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(request.pointing_at)) {
        context.push(`The player was pointing at the entity "${request.pointing_at}".`);
      }
      if (request.spoken) context.push('This was written down from speech, so words may be misheard.');
      const sent = prompt(request.text, context.length ? `(From the lobby: ${context.join(' ')})` : undefined);
      return sent.ok ? { taken_by: ref() } : { undelivered: true };
    },

    /** A page has connected: tells it everything. */
    greet() {
      host?.pageConnected(true);
      const { ui: frame, change } = ui.snapshotForPage();
      page.notify({ event: 'agent', agent: status() });
      page.notify({ event: 'agent_change', change });
      page.notify({ event: 'ui', ...frame });
    },

    /** A page has gone, perhaps for another one. */
    pageGone() {
      host?.pageConnected(page.connected);
    },

    /** A frame from the page that is about this agent; others are ignored. @param {Record<string, unknown>} msg */
    receive(msg) {
      if (msg.event === 'ui_input') {
        const input = readUiInput(msg);
        if (!input) return;
        void ui.input(input).then((done) => {
          // The page shows a toggle or slider where the player left it: put it right. A stale input was answered with the panel.
          if (done.ok || done.stale || closed) return;
          const { revision, state } = ui.snapshotForPage().ui;
          page.notify({ event: 'ui', revision, state });
        });
      } else if (msg.event === 'agent_cancel') {
        host?.cancel();
      } else if (msg.event === 'permission_answer') {
        const answer = readPermissionAnswer(msg);
        if (answer && host?.answerPermission(answer.id, answer.option_id)) return;
        // Not usable. If it was meant for the open question, that is asked again under a new id, as the page takes the
        // old one for answered; otherwise the page is shown what is open.
        if (!(typeof msg.id === 'string' && host?.askAgain(msg.id))) page.notify({ event: 'agent', agent: status() });
      } else if (msg.event === 'change_action') {
        const action = readChangeAction(msg);
        if (!action) return;
        const done = ui.changeAction(action);
        if (!done.ok) {
          log(`The agent's change: ${done.message}`);
          page.notify({ event: 'agent_change', change: ui.snapshotForPage().change });
        }
      }
    },

    /** For the MCP tools. */
    panel: {
      check: () => ui.check(),
      /** @param {number} width */
      async screenshot(width) {
        if (!page.connected) throw new PageError('unavailable', 'No lobby page is connected, so nobody sees the panel now. Tell the player that you could not look at it.');
        const now = Date.now();
        if (now - shotAt < SCREENSHOT_INTERVAL_MS) throw new PageError('limit', 'At most 2 pictures of the panel a second. Wait a moment.');
        shotAt = now;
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
      await host?.close();
      ui.close();
    },
  };
}
