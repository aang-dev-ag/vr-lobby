/**
 * The page's connection to the desktop helper on this PC: where it listens, whether anything here needs it, and its
 * line and buttons on the page. What it says is for whoever asked for it (`says`).
 */
import { readStored, writeStored } from '../storedSettings.ts';
import { element } from '../ui/dom.ts';
import type { createFlatHudGate } from '../ui/flatHudGate.ts';
import { DEFAULT_AGENT_URL, DesktopAgentClient, helperSharePlan, launchHelper, probeHelper, type AgentState } from './desktopAgent.ts';
import type { FromHelper } from './helperMessages.ts';
import { createHelperUpkeep } from './helperUpkeep.ts';

const URL_KEY = 'vr-lobby.agentUrl';
const TOKEN_KEY = 'vr-lobby.agentToken';
const OPT_IN_KEY = 'vr-lobby.helperOptIn';

export interface PcHelperDeps {
  /** The page starts afresh, and not from a live update, which keeps what was typed. */
  fresh: boolean;
  hud: ReturnType<typeof createFlatHudGate>;
  say: (text: string) => void;
  /** A window or monitor of this PC is shared. */
  sharing: () => boolean;
  /** The game shelf is on. */
  shelf: () => boolean;
  /** A game with a voice chat of its own is running, and only the helper notices when it is closed. */
  gameTalks: () => boolean;
  /** The helper has answered (again). */
  connected: () => void;
  stateChanged: (ready: boolean) => void;
  says: (msg: FromHelper) => void;
  /** The player has just asked for the helper, which clicks on shared screens can use too. */
  optedIn: () => void;
  /** The connection is as it should be: tell it which screen is meant. */
  synced: () => void;
  /** This build has handed over to a newer one. */
  gone: () => boolean;
}

export type PcHelper = ReturnType<typeof createPcHelper>;

export function createPcHelper(deps: PcHelperDeps) {
  const { hud, say } = deps;
  const url = element<HTMLInputElement>('agent-url');
  const token = element<HTMLInputElement>('agent-token');
  const line = element('agent-status');
  const drawer = element('control-drawer');
  const start = element<HTMLButtonElement>('btn-helper-start');
  let wasReady = false;

  if (deps.fresh) {
    url.value = readStored(URL_KEY) || DEFAULT_AGENT_URL;
    token.value = readStored(TOKEN_KEY);
  }

  const plan = () => helperSharePlan({ optedIn: readStored(OPT_IN_KEY) === '1', hasToken: Boolean(token.value.trim()) });

  /** The player asked for something that needs the helper, and is remembered to have. */
  function optIn(): void {
    writeStored(OPT_IN_KEY, '1');
    deps.optedIn();
  }

  function lineText(state: AgentState, detail: string): string {
    if (state === 'off') return 'Helper: starts when you share a screen, open the game shelf or turn on your AI agent';
    if (state === 'connecting') return 'Helper: looking for it on this PC…';
    if (state !== 'ready') return `Helper: ${detail || 'not found'} — click Start helper (first time: Download helper and run it once)`;
    if (client.shelfOutdated && deps.shelf()) return 'Helper: connected, but too old for the game shelf — Download helper and run it once more';
    return `Helper: connected${detail ? ` (${detail})` : ''}`;
  }

  const client = new DesktopAgentClient(
    (state, detail) => {
      if (state === 'ready' && !token.value.trim()) writeStored(OPT_IN_KEY, '1');
      hud.text(line, lineText(state, detail));
      const ready = state === 'ready';
      const arrived = ready && !wasReady;
      wasReady = ready;
      if (arrived) {
        // First: when an update has just ended, this is what the helper is kept for.
        upkeep.connected();
        deps.connected();
      }
      deps.stateChanged(ready);
    },
    deps.says,
    (result) => {
      // On success the helper is restarting: its next hello settles the update.
      if (!result.ok) upkeep.updateFailed(result.message);
    },
  );

  /**
   * The helper is only needed, and only connected, while sharing (opted in / manual token), using
   * the game shelf, updating it, or waiting for a game with voice chat to be closed.
   */
  const needed = (): boolean => (deps.sharing() && plan().connect) || deps.shelf() || upkeep.wanted || deps.gameTalks();

  /** Connects or lets go, as is needed now. */
  function sync(): void {
    if (needed()) {
      if (!client.enabled) client.connect(url.value, token.value);
    } else if (client.enabled) {
      // Nothing is in use any more: the helper is no longer needed, so let it exit now.
      client.disconnect(true);
    }
    deps.synced();
  }

  const upkeep = createHelperUpkeep({
    agent: client,
    address: () => ({ url: url.value, token: token.value }),
    buttons: { download: element<HTMLButtonElement>('btn-helper-download'), start },
    line: (text) => {
      hud.text(line, text);
    },
    say,
    optIn,
    needed,
    sync,
    gone: deps.gone,
  });

  for (const [input, key] of [
    [url, URL_KEY],
    [token, TOKEN_KEY],
  ] as const) {
    input.onchange = () => {
      writeStored(key, input.value.trim());
      client.disconnect();
      sync();
    };
  }

  element<HTMLButtonElement>('btn-control-toggle').onclick = () => {
    drawer.classList.toggle('hidden');
  };

  return {
    client,
    upkeep,
    optIn,
    sync,
    /** Something has set the helper up, so it may be connected to. */
    get connects(): boolean {
      return plan().connect;
    },
    /**
     * For a click that shares a screen: looks for the helper without waiting, so that the click still counts for the
     * browser's window picker. What it gives starts the helper, unless one has answered.
     */
    startForShare: (): (() => Promise<void>) => {
      const probe = plan().launchIfStopped ? probeHelper(url.value, token.value) : null;
      return async () => {
        if (probe && !(await probe)) launchHelper();
      };
    },
    /** Shows the page's part about the helper. */
    show: (): void => drawer.classList.remove('hidden'),
    /** It is being looked for, started or updated. */
    get busy(): boolean {
      return upkeep.busy || start.disabled;
    },
    dispose(): void {
      upkeep.dispose();
      client.disconnect();
    },
  };
}
