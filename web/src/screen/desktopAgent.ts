export type ScreenInputAction = 'move' | 'down' | 'up' | 'scroll';
export type ScreenInputButton = 'left' | 'right' | 'middle';

export const DEFAULT_AGENT_URL = 'ws://localhost:47800';

export type CaptureSurface = 'window' | 'monitor' | 'browser' | 'unknown';

export interface CaptureTarget {
  surface: CaptureSurface;
  /** Native id parsed from the capture track label (the HWND for a Windows window capture). */
  nativeId: number | null;
  width: number;
  height: number;
}

export interface AgentInput {
  action: ScreenInputAction;
  u: number;
  v: number;
  button?: ScreenInputButton;
  dy?: number;
}

export type AgentState = 'off' | 'connecting' | 'ready' | 'error';

/**
 * First helper version the game shelf accepts: it lists only VR games and leaves out games
 * hidden in Steam. Version 2 listed every installed game, so the page does not use it.
 */
export const AGENT_SHELF_VERSION = 3;

/** The helper version published with this page: `$ProtocolVersion` in desktop-agent.ps1. */
export const AGENT_LATEST_VERSION = 7;

/** First helper version that can keep programs other than Steam games. */
export const AGENT_PROGRAMS_VERSION = 5;

/** First helper version that can start the lobby bridge of the player's AI agent. */
export const AGENT_BRIDGE_VERSION = 7;

/** The helper's answer to `requestBridge`. */
export interface AgentBridgeAnswer {
  /** What was asked for. */
  on: boolean;
  /** With `on`: `url` and `token` can be used. Otherwise `message` says why not. */
  ok: boolean;
  /** Something answers on the bridge's port. False after a dry run of the helper. */
  running: boolean;
  /** The helper itself started the bridge that runs, so it ends with the helper. */
  started: boolean;
  /** The bridge's address for pages, and its pairing token. Unvalidated. */
  url: string;
  token: string;
  message: string;
}

/** Game-shelf replies from the helper. */
export type AgentShelfMessage =
  /**
   * `steam` is false when Steam is not installed on this PC. `games` is unvalidated.
   * `hiddenUnknown`: the helper could not check which games are hidden in Steam and so sent
   * none. `hiddenCount`: how many installed VR games it left out for being hidden.
   * `programs`: what the player added by hand (unvalidated; sent whatever the state of Steam).
   */
  | { t: 'library'; steam: boolean; games: unknown; programs: unknown; hiddenUnknown: boolean; hiddenCount: number }
  /**
   * The added programs after a change. `added` is the id of the one just picked, or 0.
   * `message` says why nothing was added ('' when the player simply cancelled).
   */
  | { t: 'programs'; programs: unknown; added: number; message: string }
  /** A game's cover as a data: URL, or null when Steam has none cached. */
  | { t: 'art'; id: number; dataUrl: string | null }
  | { t: 'launched'; id: number; ok: boolean }
  /**
   * Running games that have used the microphone, i.e. have their own voice chat (unvalidated).
   * Sent on connecting and on every change, by helper version 6 and later.
   */
  | { t: 'voice'; games: unknown };

/** Answer to `requestUpdate`. When `ok`, the helper is restarting as the new version. */
export interface AgentUpdateResult {
  ok: boolean;
  message: string;
}

/**
 * Describes what a getDisplayMedia() track captures so the desktop agent can map screen UVs to
 * desktop pixels. Chromium labels desktop capture tracks `window:<id>:<n>` / `screen:<id>:<n>`.
 */
export function describeCaptureTarget(
  label: string,
  settings: { displaySurface?: string; width?: number; height?: number },
): CaptureTarget {
  const m = /^(window|screen):(-?\d+):/.exec(label);
  let surface: CaptureSurface = 'unknown';
  if (settings.displaySurface === 'window' || settings.displaySurface === 'monitor' || settings.displaySurface === 'browser') {
    surface = settings.displaySurface;
  } else if (m) {
    surface = m[1] === 'window' ? 'window' : 'monitor';
  }
  return {
    surface,
    nativeId: m ? Number(m[2]) : null,
    width: settings.width ?? 0,
    height: settings.height ?? 0,
  };
}

const clamp01 = (n: number): number => (n < 0 ? 0 : n > 1 ? 1 : n);

/** Serialises one input event for the agent, clamping everything to safe ranges. */
export function encodeAgentInput(input: AgentInput): string {
  const base = { u: clamp01(input.u), v: clamp01(input.v) };
  switch (input.action) {
    case 'move':
      return JSON.stringify({ t: 'move', ...base });
    case 'down':
    case 'up':
      return JSON.stringify({ t: 'button', ...base, button: input.button ?? 'left', down: input.action === 'down' });
    case 'scroll':
      return JSON.stringify({ t: 'scroll', ...base, dy: Math.max(-10, Math.min(10, input.dy ?? 0)) });
  }
}

/**
 * WebSocket client for the local desktop input agent (tools/desktop-agent). A web page cannot
 * synthesise OS input itself, so pointer events aimed at a shared screen are forwarded to this
 * small helper running on the machine whose desktop is being shared.
 */
export class DesktopAgentClient {
  private ws: WebSocket | null = null;
  private wanted = false;
  private url = DEFAULT_AGENT_URL;
  private token = '';
  private target: CaptureTarget | null = null;
  private retryTimer: number | null = null;
  private _state: AgentState = 'off';
  private detail = '';
  private version = 0;
  private selfUpdate = false;
  private linked = false;

  constructor(
    private readonly onState: (state: AgentState, detail: string) => void,
    private readonly onShelf: (msg: AgentShelfMessage) => void = () => {},
    private readonly onUpdated: (result: AgentUpdateResult) => void = () => {},
    private readonly onBridge: (answer: AgentBridgeAnswer) => void = () => {},
  ) {}

  /** The helper is connected and new enough for the game shelf. */
  get shelfReady(): boolean {
    return this._state === 'ready' && this.version >= AGENT_SHELF_VERSION && this.ws?.readyState === WebSocket.OPEN;
  }

  /** The helper is connected but predates the game shelf: its setup has to be run again. */
  get shelfOutdated(): boolean {
    return this._state === 'ready' && this.version < AGENT_SHELF_VERSION;
  }

  /** The helper is connected and can keep programs other than Steam games. */
  get programsReady(): boolean {
    return this.shelfReady && this.version >= AGENT_PROGRAMS_VERSION;
  }

  /** The helper is connected and can start a lobby bridge, if one is linked. */
  get bridgeReady(): boolean {
    return this._state === 'ready' && this.version >= AGENT_BRIDGE_VERSION && this.ws?.readyState === WebSocket.OPEN;
  }

  /** A lobby bridge was linked to the helper on this PC when the helper answered. */
  get bridgeLinked(): boolean {
    return this._state === 'ready' && this.linked;
  }

  /** The helper is connected but this page comes with a newer one. */
  get outdated(): boolean {
    return this._state === 'ready' && this.version < AGENT_LATEST_VERSION;
  }

  /** The connected helper can replace itself; older ones need the setup to be run once more. */
  get canUpdate(): boolean {
    return this._state === 'ready' && this.selfUpdate;
  }

  /** Asks the helper to fetch its published version and restart; answered through `onUpdated`. */
  requestUpdate(): boolean {
    if (!this.canUpdate || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ t: 'update' }));
    return true;
  }

  /**
   * Asks the helper to start the lobby bridge the player has linked on this PC, or to stop it if the
   * helper started it; answered through `onBridge`. The page cannot say what is to be started.
   */
  requestBridge(on: boolean): boolean {
    if (!this.bridgeReady) return false;
    this.ws!.send(JSON.stringify({ t: 'bridge', on }));
    return true;
  }

  /** Asks for the installed Steam games; the answer arrives through `onShelf`. */
  requestLibrary(): boolean {
    return this.sendShelf({ t: 'library' });
  }

  requestArt(appId: number): boolean {
    return this.sendShelf({ t: 'art', id: appId });
  }

  /** Starts an installed game through Steam. The helper refuses anything not in its own list. */
  launchGame(appId: number): boolean {
    return this.sendShelf({ t: 'launch', id: appId });
  }

  /**
   * Opens a file dialog on this PC for the player to pick a program. The choice is made there
   * and stays there: the page only ever learns the program's id and name.
   */
  addProgram(): boolean {
    return this.programsReady && this.sendShelf({ t: 'program_add' });
  }

  removeProgram(id: number): boolean {
    return this.programsReady && this.sendShelf({ t: 'program_remove', id });
  }

  private sendShelf(msg: { t: string; id?: number }): boolean {
    if (!this.shelfReady) return false;
    this.ws!.send(JSON.stringify(msg));
    return true;
  }

  get state(): AgentState {
    return this._state;
  }

  get ready(): boolean {
    const t = this.target;
    if (this._state !== 'ready' || !t) return false;
    // A window can only be mapped to desktop pixels when its native handle is known; a browser
    // tab capture cannot be mapped at all.
    return t.surface === 'monitor' || t.surface === 'unknown' || (t.surface === 'window' && t.nativeId !== null);
  }

  get enabled(): boolean {
    return this.wanted;
  }

  connect(url: string, token: string): void {
    this.disconnect();
    this.wanted = true;
    this.url = url.trim() || DEFAULT_AGENT_URL;
    this.token = token.trim();
    this.open();
  }

  /**
   * Closes the connection. With `quit`, first tells an on-demand helper that the session is
   * over (no screen shared, game shelf off, no bridge in use) so it exits now instead of waiting out its idle
   * timeout.
   */
  disconnect(quit = false): void {
    this.wanted = false;
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      try {
        if (quit && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'quit' }));
        ws.close();
      } catch {
        // already closed
      }
    }
    this.setState('off', '');
  }

  /** Tells the agent which window/monitor the shared screen shows (null = not sharing). */
  setTarget(target: CaptureTarget | null): void {
    this.target = target;
    this.sendTarget();
    this.onState(this._state, this.detail);
  }

  send(input: AgentInput): void {
    if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodeAgentInput(input));
  }

  private sendTarget(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const t = this.target;
    this.ws.send(
      JSON.stringify(
        t
          ? { t: 'target', surface: t.surface, id: t.nativeId, width: t.width, height: t.height }
          : { t: 'target', surface: 'none' },
      ),
    );
  }

  private open(): void {
    let ws: WebSocket;
    try {
      const u = new URL(this.url);
      u.searchParams.set('token', this.token);
      ws = new WebSocket(u.toString());
    } catch (err) {
      this.setState('error', err instanceof Error ? err.message : String(err));
      return;
    }
    this.ws = ws;
    this.setState('connecting', '');
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as {
          t?: string;
          message?: string;
          version?: unknown;
          canUpdate?: unknown;
          steam?: unknown;
          games?: unknown;
          programs?: unknown;
          added?: unknown;
          problem?: unknown;
          hidden?: unknown;
          id?: unknown;
          data?: unknown;
          ok?: unknown;
          bridge?: unknown;
          on?: unknown;
          running?: unknown;
          started?: unknown;
          url?: unknown;
          token?: unknown;
        };
        if (msg.t === 'hello') {
          this.version = typeof msg.version === 'number' ? msg.version : 1;
          this.selfUpdate = msg.canUpdate === true;
          this.linked = msg.bridge === true;
          this.setState('ready', '');
          this.sendTarget();
        } else if (msg.t === 'library') {
          this.onShelf({
            t: 'library',
            steam: msg.steam !== false,
            games: msg.problem === 'hidden' ? [] : msg.games,
            programs: msg.programs,
            hiddenUnknown: msg.problem === 'hidden',
            hiddenCount: typeof msg.hidden === 'number' && msg.hidden > 0 ? Math.floor(msg.hidden) : 0,
          });
        } else if (msg.t === 'programs') {
          this.onShelf({
            t: 'programs',
            programs: msg.programs,
            added: typeof msg.added === 'number' ? msg.added : 0,
            message: String(msg.message ?? ''),
          });
        } else if (msg.t === 'art' && typeof msg.id === 'number') {
          const b64 = typeof msg.data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(msg.data) ? msg.data : '';
          this.onShelf({ t: 'art', id: msg.id, dataUrl: b64 ? `data:image/jpeg;base64,${b64}` : null });
        } else if (msg.t === 'launched' && typeof msg.id === 'number') {
          this.onShelf({ t: 'launched', id: msg.id, ok: msg.ok === true });
        } else if (msg.t === 'voice') {
          this.onShelf({ t: 'voice', games: msg.games });
        } else if (msg.t === 'updated') {
          this.onUpdated({ ok: msg.ok === true, message: String(msg.message ?? '') });
        } else if (msg.t === 'bridge') {
          this.onBridge({
            on: msg.on === true,
            ok: msg.ok === true,
            running: msg.running === true,
            started: msg.started === true,
            url: typeof msg.url === 'string' ? msg.url : '',
            token: typeof msg.token === 'string' ? msg.token : '',
            message: String(msg.message ?? ''),
          });
        } else if (msg.t === 'error') {
          this.detail = String(msg.message ?? 'agent error');
          this.onState(this._state, this.detail);
        }
      } catch {
        // ignore malformed agent message
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setState('error', 'helper not found on this PC');
      if (this.wanted) {
        this.retryTimer = window.setTimeout(() => {
          this.retryTimer = null;
          if (this.wanted) this.open();
        }, 4000);
      }
    };
  }

  private setState(state: AgentState, detail: string): void {
    this._state = state;
    this.detail = detail;
    this.onState(state, detail);
  }
}

export const HELPER_INSTALLER_FILE = 'vr-lobby-helper-setup.cmd';

/** The helper version inside a setup file, from the line vite.config.ts writes; 0 when it has none. */
export function installerVersion(installer: string): number {
  return Number(/^rem vr-lobby helper version (\d{1,6})\r?$/m.exec(installer)?.[1] ?? 0);
}

/**
 * The name a setup is saved under. It carries the version because browsers add "(1)" to a repeated
 * name, which leaves the plain name on the oldest file in the downloads folder.
 */
export function installerDownloadName(version: number): string {
  return `vr-lobby-helper-setup-v${version}.cmd`;
}

/** Link type the one-time setup registers; opening it starts the installed helper. */
export const HELPER_LAUNCH_URL = 'vrlobby-helper://start';

/**
 * Decides whether starting a screen share should probe/connect to the localhost helper or
 * trigger the `vrlobby-helper://` protocol handler. Users who never set up the helper get
 * zero localhost probes, zero LNA prompts, and zero unregistered-scheme errors.
 */
export function helperSharePlan(opts: { optedIn: boolean; hasToken: boolean }): {
  connect: boolean;
  launchIfStopped: boolean;
} {
  return {
    connect: opts.optedIn || opts.hasToken,
    launchIfStopped: opts.optedIn,
  };
}

/** Resolves true when a helper answers on `url` within `timeoutMs` (i.e. it is already running). */
export function probeHelper(url: string, token: string, timeoutMs = 700): Promise<boolean> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // already closed
      }
      resolve(ok);
    };
    const timer = window.setTimeout(() => finish(false), timeoutMs);
    try {
      const u = new URL(url.trim() || DEFAULT_AGENT_URL);
      u.searchParams.set('token', token.trim());
      ws = new WebSocket(u.toString());
    } catch {
      window.clearTimeout(timer);
      resolve(false);
      return;
    }
    ws.onmessage = () => finish(true);
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
  });
}

/**
 * Asks Windows to start the installed helper. Uses a hidden frame so this page is not
 * navigated; does nothing when the helper was never installed. Call from a click handler:
 * browsers only open app links in response to a user action.
 */
export function launchHelper(): void {
  const frame = document.createElement('iframe');
  frame.style.display = 'none';
  frame.src = HELPER_LAUNCH_URL;
  document.body.appendChild(frame);
  window.setTimeout(() => frame.remove(), 3000);
}

/** How long a launched helper gets: the browser's "Open?" prompt plus PowerShell's slow start. */
export const HELPER_START_TIMEOUT_MS = 20_000;

/** Probes until a helper answers (true), or `timeoutMs` passes or `cancelled` says stop (false). */
export async function waitForHelper(
  probe: () => Promise<boolean>,
  timeoutMs = HELPER_START_TIMEOUT_MS,
  cancelled: () => boolean = () => false,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!cancelled()) {
    if (await probe()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

/**
 * Pairs the installer template with the page it is downloaded from: the helper then accepts
 * this exact origin without a token (a browser cannot forge its origin to the helper), and
 * updates itself only from `pageUrl`'s folder.
 */
export function personaliseInstaller(template: string, origin: string, pageUrl = `${origin}/`): string {
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin)) throw new Error(`unsupported page origin: ${origin}`);
  if (!template.includes('__VRL_ORIGIN__')) throw new Error('installer template is missing its origin slot');
  const updateUrl = new URL('desktop-agent.ps1', pageUrl);
  // Left empty (no updating from the page) for an address the helper would not accept.
  const usable = updateUrl.origin === origin && /^(\/[A-Za-z0-9._~-]+)+$/.test(updateUrl.pathname);
  return template
    .replace('__VRL_ORIGIN__', origin)
    .replace('__VRL_UPDATE_URL__', usable ? origin + updateUrl.pathname : '');
}
