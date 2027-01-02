/**
 * Getting this PC's desktop helper running and keeping it up to date: the page's "Start helper" and
 * "Download helper" buttons, and the wrist menu's "Update helper". The connection itself is
 * `desktopAgent.ts`; whether one is wanted at all is the page's to say.
 */
import {
  HELPER_INSTALLER_FILE,
  installerDownloadName,
  installerVersion,
  launchHelper,
  personaliseInstaller,
  probeHelper,
  waitForHelper,
  type DesktopAgentClient,
} from './desktopAgent.ts';
import { HELPER_VERSION } from './helperMessages.ts';

/** How long a helper may take to answer, and to come back after it replaced itself. */
const FIND_TIMEOUT_MS = 15_000;
const UPDATE_TIMEOUT_MS = 60_000;

export interface HelperUpkeepDeps {
  agent: Pick<DesktopAgentClient, 'state' | 'enabled' | 'outdated' | 'shelfOutdated' | 'requestUpdate'>;
  /** Where the helper listens and the token that goes with it, as typed on the page. */
  address: () => { url: string; token: string };
  buttons: { download: HTMLButtonElement; start: HTMLButtonElement };
  /** The helper's own status line on the page. */
  line: (text: string) => void;
  /** The page's status line. */
  say: (text: string) => void;
  /** The player asked for the helper, and is remembered to have. */
  optIn: () => void;
  /** Whether the page wants a connection now, and makes or drops it to match. */
  needed: () => boolean;
  sync: () => void;
  /** This build has handed over to a newer one. */
  gone: () => boolean;
}

export interface HelperUpkeep {
  /** An update is under way. */
  readonly busy: boolean;
  /** A connection is kept for the helper to be looked for or updated. */
  readonly wanted: boolean;
  /**
   * Brings the helper up to date. One that can replace itself does so. An older one needs its setup run
   * once more, so that is downloaded.
   */
  update(): Promise<void>;
  /** The helper has answered (again). */
  connected(): void;
  /** The helper said that it could not replace itself. */
  updateFailed(message: string | undefined): void;
  /** Starts the installed helper unless one already answers. Needs a recent click or key press. */
  startIfMissing(): Promise<void>;
  /** The wrist menu's helper button. */
  menuText(): { helperLabel: string; helperStatus: string };
  /** For the Setup tab: what the last press led to, and whether it was looked for and not found. */
  readonly found: { note: string; missing: boolean };
  dispose(): void;
}

export function createHelperUpkeep(deps: HelperUpkeepDeps): HelperUpkeep {
  const { agent, buttons } = deps;
  let wanted = false;
  let busy = false;
  /** The running helper has been told to replace itself. */
  let updateSent = false;
  /** No helper answered the last press: the next one downloads the setup. */
  let missing = false;
  let note = '';
  let timer: ReturnType<typeof setTimeout> | undefined;

  const probe = (): Promise<boolean> => {
    const { url, token } = deps.address();
    return probeHelper(url, token);
  };

  const setNote = (text: string): void => {
    note = text;
    if (text) deps.say(`Helper: ${text}`);
  };

  const end = (text: string, keepConnection = false): void => {
    clearTimeout(timer);
    busy = false;
    updateSent = false;
    wanted = keepConnection;
    setNote(text);
    deps.sync();
  };

  const arm = (ms: number, onTimeout: () => void): void => {
    clearTimeout(timer);
    timer = setTimeout(onTimeout, ms);
  };

  /**
   * Downloads the newest helper setup. Running it installs the helper, or replaces an older one.
   * A copy older than this page expects (a cache just after a release) is refused, not offered.
   */
  const download = async (): Promise<boolean> => {
    try {
      const res = await fetch(`./${HELPER_INSTALLER_FILE}?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const template = await res.text();
      const version = installerVersion(template);
      if (version < HELPER_VERSION) {
        throw new Error(`version ${HELPER_VERSION} is still being published, try again in a few minutes`);
      }
      const fileName = installerDownloadName(version);
      const file = personaliseInstaller(template, window.location.origin, window.location.href);
      const url = URL.createObjectURL(new Blob([file], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      deps.optIn();
      deps.line(
        agent.shelfOutdated
          ? `Helper: update downloaded — run ${fileName} to replace the old helper; this page reconnects by itself`
          : `Helper: downloaded — run ${fileName} once, then share a window`,
      );
      return true;
    } catch (err) {
      deps.line(`Helper: download failed (${err instanceof Error ? err.message : String(err)})`);
      return false;
    }
  };

  const downloadForUpdate = async (): Promise<void> => {
    const ok = await download();
    // Stay connected so the page notices by itself when the setup has been run.
    end(ok ? 'setup downloaded. Run it once on your PC' : 'download failed. Press to try again', ok);
  };

  const startIfMissing = async (): Promise<void> => {
    if (agent.state === 'ready') return;
    if (!(await probe())) launchHelper();
  };

  /** Carries an update on once the helper answers. */
  const carryOn = async (): Promise<void> => {
    if (!wanted) return;
    missing = false;
    if (!agent.outdated) {
      end('up to date');
    } else if (!busy) {
      // The setup was downloaded but the old helper is still the one answering.
    } else if (updateSent) {
      end('the update did not take effect. Press to try again');
    } else if (agent.requestUpdate()) {
      updateSent = true;
      setNote('updating…');
      arm(UPDATE_TIMEOUT_MS, () => end('it did not come back after the update'));
    } else {
      await downloadForUpdate();
    }
  };

  buttons.download.onclick = () => void download();

  buttons.start.onclick = async () => {
    deps.optIn();
    if (deps.needed()) deps.sync();
    if (agent.state === 'ready') return; // the status already says it is connected
    // While a screen or the game shelf is in use, the agent client reports the status itself.
    const report = (text: string): void => {
      if (!agent.enabled && !deps.gone()) deps.line(`Helper: ${text}`);
    };
    buttons.start.disabled = true;
    try {
      report('starting… (if your browser asks, choose Open)');
      let running = await probe();
      if (!running) {
        launchHelper();
        running = await waitForHelper(probe, undefined, () => deps.gone() || agent.state === 'ready');
      }
      report(
        running
          ? 'running — share a window to use it (it stops by itself after about 2 minutes unused)'
          : 'did not start — click Download helper and run the file once, then try again',
      );
    } finally {
      buttons.start.disabled = false;
    }
  };

  return {
    get busy() {
      return busy;
    },
    get wanted() {
      return wanted;
    },
    async update() {
      if (busy) return;
      if (missing) {
        missing = false;
        await downloadForUpdate();
        return;
      }
      busy = true;
      wanted = true;
      setNote('looking for it on this PC…');
      arm(FIND_TIMEOUT_MS, () => {
        missing = true;
        end('not found. Press to download its setup');
      });
      await startIfMissing();
      if (!busy) return;
      deps.sync();
      // Already connected: no new connection event will carry on from here.
      if (agent.state === 'ready') await carryOn();
    },
    connected: () => void carryOn(),
    updateFailed(message) {
      if (busy) end(`Update failed: ${message || 'unknown reason'}`);
    },
    startIfMissing,
    menuText() {
      const helperLabel = busy ? 'Updating helper' : missing ? 'Get helper' : 'Update helper';
      if (note) return { helperLabel, helperStatus: note.charAt(0).toUpperCase() + note.slice(1) };
      if (agent.outdated) return { helperLabel, helperStatus: 'A newer version is available' };
      return { helperLabel, helperStatus: agent.state === 'ready' ? 'Up to date' : 'Checks for a newer version' };
    },
    get found() {
      return { note: note.charAt(0).toUpperCase() + note.slice(1), missing };
    },
    dispose() {
      clearTimeout(timer);
    },
  };
}
