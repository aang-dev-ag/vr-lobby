import { createChangeSessions } from './changes.js';
import { createUiRuntime } from './runtime.js';
import { createUiWorkspace } from './workspace.js';

/**
 * The agent UI host: the one object the bridge uses for an ACP-hosted agent's panel. It ties the
 * workspace (files → panel document), the runtime (state, timers, actions) and the change
 * sessions (Keep and Undo) together. Contract: protocol/agent-ui.md.
 *
 * When `onUi` carries what:
 * - with `panel` and `errors` (the full `ui` frame): the document changed, so `revision` grew; or
 *   only the errors changed, with the same `revision`; or a page sent an input for a stale
 *   revision. Defaults that a new document brings are in that frame's `state` already.
 * - with `revision` and `state` alone: a press, a toggle, a slider or a timer changed the state.
 * `start()` itself calls neither `onUi` nor `onChange`: a page that connects is given
 * `snapshotForPage()`.
 */

/**
 * @typedef {import('./schema.js').Scalar} Scalar
 * @typedef {import('./workspace.js').RevisedPanel} RevisedPanel
 * @typedef {import('./workspace.js').UiCheck} UiCheck
 * @typedef {import('./changes.js').Change} Change
 * @typedef {import('./runtime.js').Refusal} Refusal
 * @typedef {import('./runtime.js').PromptResult} PromptResult
 *
 * @typedef {{ revision: number, panel: RevisedPanel | null, state: Record<string, Scalar>, errors: string[] }} UiFullFrame
 * @typedef {{ revision: number, state: Record<string, Scalar> }} UiStateFrame
 * @typedef {{ ok: true } | { ok: false, message: string, stale?: true }} UiResult
 *
 * @typedef {object} UiHost
 * @property {() => void} start  Seeds the workspace, loads state and a change left pending, starts watching.
 * @property {() => void} refresh  Reads `ui/` now. Call after every update from the agent.
 * @property {() => { ui: UiFullFrame, change: Change | null }} snapshotForPage  What a page gets when it connects.
 * @property {(input: unknown) => Promise<UiResult>} input  A `ui_input` frame. Never rejects.
 * @property {() => void} beginTurn  Before the agent's turn. Keeps a pending change.
 * @property {() => Change | null} endTurn  After it, however it ended.
 * @property {(action: unknown) => UiResult} changeAction  `'keep'` or `'undo'`.
 * @property {() => UiCheck & { refused_actions: Refusal[] }} check  The `ui_check` result.
 * @property {() => void} close
 */

/**
 * @param {object} options
 * @param {string} options.dir  The workspace: the agent's working directory.
 * @param {(line: string) => void} [options.log]
 * @param {(frame: UiFullFrame | UiStateFrame) => void} options.onUi  The `ui` frame to send, without `event`.
 * @param {(change: Change | null) => void} options.onChange  The `agent_change` frame's `change`.
 * @param {(op: string, args: Record<string, unknown>) => Promise<unknown>} options.invokeWorld
 * @param {(text: string) => PromptResult | Promise<PromptResult>} options.prompt
 * @param {() => void} options.cancel
 * @param {() => number} [options.now]  For tests.
 * @param {(fn: () => void, ms: number) => (() => void)} [options.setTimer]  For tests.
 * @param {number} [options.debounceMs]
 * @param {number} [options.pollMs]
 * @param {boolean} [options.watch]
 * @returns {UiHost}
 */
export function createUiHost({ dir, log = () => {}, onUi, onChange, invokeWorld, prompt, cancel, now, setTimer, debounceMs, pollMs, watch }) {
  /** @type {import('./runtime.js').UiRuntime | null} */
  let runtime = null;
  let muted = false;
  let closed = false;
  let sentErrors = '[]';
  let sentChange = 'null';

  /** @param {() => void} send @param {string} what */
  const safely = (send, what) => {
    try {
      send();
    } catch (e) {
      log(`ui: ${what} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** @returns {UiFullFrame} */
  const fullFrame = () => {
    const { revision, panel, errors } = workspace.current();
    return { revision, panel, state: runtime ? runtime.state() : {}, errors: [...errors] };
  };

  function sendFull() {
    const frame = fullFrame();
    sentErrors = JSON.stringify(frame.errors);
    if (!closed) safely(() => onUi(frame), 'onUi');
  }

  /** Gives the runtime the defaults and keys of the document now shown, without a frame of its own. */
  function adopt() {
    if (!runtime) return;
    const { defaults, keys, timers } = workspace.composed();
    muted = true;
    try {
      runtime.applyDefaults(defaults, { keys, timers });
    } finally {
      muted = false;
    }
  }

  const workspace = createUiWorkspace({
    dir,
    log,
    debounceMs,
    pollMs,
    watch,
    onPanel(state, changed) {
      adopt();
      if (changed.panel || JSON.stringify(state.errors) !== sentErrors) sendFull();
    },
  });
  const changes = createChangeSessions({ dir, log });

  /** @param {Change | null} change */
  function sendChange(change) {
    const json = JSON.stringify(change);
    if (json === sentChange || closed) return;
    sentChange = json;
    safely(() => onChange(change), 'onChange');
  }

  return {
    start() {
      if (runtime || closed) return;
      workspace.start();
      runtime = createUiRuntime({
        dir,
        log,
        invokeWorld,
        prompt,
        cancel,
        ...(now ? { now } : {}),
        ...(setTimer ? { setTimer } : {}),
        onState(state) {
          if (!muted && !closed) safely(() => onUi({ revision: workspace.current().revision, state }), 'onUi');
        },
      });
      adopt();
      sentErrors = JSON.stringify(workspace.current().errors);
      sentChange = JSON.stringify(changes.load());
    },
    refresh() {
      workspace.refresh();
    },
    snapshotForPage: () => ({ ui: fullFrame(), change: changes.pending() }),
    async input(input) {
      try {
        if (!runtime || closed) return { ok: false, message: 'The panel is not running.' };
        const raw = typeof input === 'object' && input !== null ? /** @type {Record<string, unknown>} */ (input) : {};
        if (raw.revision !== workspace.current().revision) {
          sendFull();
          return { ok: false, stale: true, message: 'The panel has changed; it was sent again.' };
        }
        return await runtime.dispatch({ widget: /** @type {string} */ (raw.widget), node: /** @type {string} */ (raw.node), value: raw.value }, workspace.composed().actions);
      } catch (e) {
        log(`ui: input failed: ${e instanceof Error ? e.message : String(e)}`);
        return { ok: false, message: 'The input failed inside the bridge.' };
      }
    },
    beginTurn() {
      if (closed) return;
      changes.snapshot();
      sendChange(null);
    },
    endTurn() {
      if (closed) return null;
      workspace.refresh();
      const change = changes.diff();
      sendChange(change);
      return change;
    },
    changeAction(action) {
      if (closed) return { ok: false, message: 'The panel is not running.' };
      if (action !== 'keep' && action !== 'undo') return { ok: false, message: 'The action must be "keep" or "undo".' };
      if (!changes.pending()) return { ok: false, message: `There is no change to ${action}.` };
      if (action === 'keep') {
        changes.keep();
        sendChange(null);
        return { ok: true };
      }
      const result = changes.undo();
      workspace.refresh();
      sendChange(changes.pending());
      return result;
    },
    check: () => ({ ...workspace.check(), refused_actions: runtime ? runtime.refused() : [] }),
    close() {
      if (closed) return;
      closed = true;
      workspace.close();
      runtime?.close();
    },
  };
}

export { LIMITS, formatValue, sanitizeText, validateLayout, validateWidget } from './schema.js';
