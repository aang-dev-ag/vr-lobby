/**
 * The host of the agent's panels, one per conversation (`protocol/agent-ui.md`), which the legacy
 * bridge ran itself. The agent changes its panel through the `ui_*` tools, the player presses its
 * controls, and the one in front is shown through [`AgentUiCallbacks`].
 */
import type { Change } from '../../agentUi/types.ts';
import { CAPTURE_DEFAULT_WIDTH } from '../../scene/captureTypes.ts';
import type { UiFrame } from '../../world/agentLink.ts';
import type { AgentUiCallbacks, AgentUiHost, McpSession, MinimalStorage } from '../contracts.ts';
import { Panel, PanelError, systemClock, type Clock, type PanelEffects, type PanelEnv } from './panel.ts';
import { callUiTool, toolError, UI_TOOLS } from './tools.ts';

export interface AgentUiHostOptions extends AgentUiCallbacks, PanelEffects {
  storage: Pick<MinimalStorage, 'get' | 'put' | 'delete'>;
  /**
   * The conversation whose panel an MCP session may write; null for every program that is not the
   * hosted agent, which then has no `ui_*` tools.
   */
  convoOf: (session: McpSession) => string | null;
  /** The conversation in front from the start. */
  convo?: string;
  clock?: Clock;
  onError?: (error: unknown) => void;
}

export interface AgentUiPanels extends AgentUiHost {
  /** Shows the panel of `convo` (or none) from now on. */
  front(convo: string | null): void;
  /** Deletes the panel of a conversation that is gone for good. */
  forget(convo: string): void;
  /** When every panel is loaded and what changed so far is stored. */
  flushed(): Promise<void>;
}

/** At most 2 pictures of the panel a second. */
const SCREENSHOT_INTERVAL_MS = 500;

export function createAgentUiHost(opts: AgentUiHostOptions): AgentUiPanels {
  const clock = opts.clock ?? systemClock;
  const panels = new Map<string, Panel>();
  let inFront: string | null = null;
  let revision = 0;
  let lastShot = -Infinity;
  let disposed = false;

  const shown = (panel: Panel): boolean => !disposed && panel.convo === inFront;

  const env: PanelEnv = {
    storage: opts.storage,
    clock,
    ...(opts.prompt ? { prompt: opts.prompt } : {}),
    ...(opts.cancel ? { cancel: opts.cancel } : {}),
    ...(opts.invoke ? { invoke: opts.invoke } : {}),
    ...(opts.onTimerWake ? { onTimerWake: opts.onTimerWake } : {}),
    nextRevision: () => ++revision,
    frame: (panel: Panel, frame: UiFrame) => {
      if (shown(panel)) opts.onUi?.(frame);
    },
    change: (panel: Panel, change: Change | null) => {
      if (shown(panel)) opts.onAgentChange?.(change);
    },
    error: (error) => (opts.onError ? opts.onError(error) : console.error(error)),
  };

  const open = (convo: string): Panel => {
    const existing = panels.get(convo);
    if (existing) return existing;
    const panel = new Panel(convo, env);
    panels.set(convo, panel);
    // One that could not be read is tried again the next time it is asked for.
    void panel.ready.then((ok) => (ok ? undefined : panels.delete(convo))).catch((error: unknown) => env.error(error));
    return panel;
  };

  /** The panel in front, once it is there. */
  const frontPanel = (): Panel | null => {
    const panel = disposed || inFront === null ? undefined : panels.get(inFront);
    return panel?.loaded ? panel : null;
  };

  const front = (convo: string | null): void => {
    if (disposed) return;
    inFront = convo;
    if (convo === null) {
      opts.onAgentChange?.(null);
      opts.onUi?.({ revision: 0, panel: null, state: {}, errors: [] });
      return;
    }
    const panel = open(convo);
    panel.whenLoaded(() => {
      if (shown(panel)) panel.show();
    });
  };

  const screenshot = (panel: Panel, width: number = CAPTURE_DEFAULT_WIDTH) => {
    if (!shown(panel)) {
      throw new PanelError(
        'unavailable',
        'Your player is in another conversation now, so your panel is not on their screen and cannot be pictured. ui_get still tells you whether it is valid. Say that you could not look at it.',
      );
    }
    const now = clock.now();
    if (now - lastShot < SCREENSHOT_INTERVAL_MS) throw new PanelError('limit', 'At most 2 pictures of the panel a second. Wait a moment.');
    lastShot = now;
    const shot = opts.takeUiScreenshot?.(width);
    if (!shot) throw new PanelError('unavailable', 'This page cannot take a picture of the panel now. Tell the player that you could not look at it.');
    return shot;
  };

  const deleting = new Set<Promise<void>>();
  const forget = (convo: string): void => {
    const panel = panels.get(convo);
    panels.delete(convo);
    panel?.close();
    // After what it still writes, or that would bring it back.
    const done: Promise<void> = Promise.resolve(panel?.flushed())
      .then(() => opts.storage.delete('panels', convo))
      .catch((error: unknown) => env.error(error))
      .finally(() => void deleting.delete(done));
    deleting.add(done);
  };

  if (opts.convo !== undefined) front(opts.convo);

  return {
    front,
    forget,

    async flushed() {
      await Promise.all([...deleting, ...[...panels.values()].map((panel) => panel.flushed())]);
    },

    get agentChange() {
      return frontPanel()?.pendingChange ?? null;
    },

    sendUiInput(input) {
      const panel = frontPanel();
      panel?.input(input);
      return panel !== null;
    },

    resolveChange(action) {
      return frontPanel()?.resolveChange(action) ?? false;
    },

    beginTurn(convo) {
      if (disposed) return;
      const panel = open(convo);
      panel.whenLoaded(() => panel.beginTurn());
    },

    endTurn(convo) {
      if (disposed) return;
      const panel = open(convo);
      panel.whenLoaded(() => panel.endTurn());
    },

    tools: (session) => (opts.convoOf(session) === null ? [] : UI_TOOLS),

    async call(session, name, args, signal) {
      const convo = opts.convoOf(session);
      if (disposed || convo === null) return toolError('unavailable', 'this session has no panel');
      const panel = open(convo);
      if (!(await panel.ready)) return toolError('unavailable', 'the panel could not be read from the browser storage; try again');
      if (signal.aborted || disposed) return toolError('unavailable', 'the call was cancelled');
      return callUiTool({ panel, screenshot: (width) => screenshot(panel, width) }, name, args);
    },

    dispose() {
      disposed = true;
      for (const panel of panels.values()) panel.close();
    },
  };
}
