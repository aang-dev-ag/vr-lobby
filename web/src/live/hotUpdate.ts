/**
 * Live update: the deployed site publishes `version.json` next to `index.html`. A running page
 * polls it and, when the build id changes, loads the new build's entry module *into the same
 * page* instead of reloading. The outgoing build parks its live resources (RTCPeerConnection,
 * data channels, media tracks, signaling, XRSession) on `window` and the incoming build adopts
 * them, so the peer connection and the VR session survive the update.
 */

declare const __BUILD_ID__: string;

export const BUILD_ID: string = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';

export function createPageBoot(liveUpdate: boolean): { id: string; kind: 'reload' | 'live_update'; build: string } {
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    kind: liveUpdate ? 'live_update' : 'reload',
    build: BUILD_ID,
  };
}

/** Bump only if the shape of the handoff object changes incompatibly. */
export const HANDOFF_CONTRACT = 1;

const HANDOFF_KEY = '__vrLobbyHandoff';
const HOT_LOADING_KEY = '__vrLobbyHotLoading';

export interface HandoffEnvelope<T> {
  contract: number;
  fromBuild: string;
  payload: T;
}

type HandoffWindow = Window & {
  [HANDOFF_KEY]?: HandoffEnvelope<unknown>;
  [HOT_LOADING_KEY]?: boolean;
};

/** Marks a module import as a pre-handoff fetch so the incoming bundle waits for `mountApp(handoff)`. */
export function setHotLoading(active: boolean): void {
  if (typeof window === 'undefined') return;
  (window as HandoffWindow)[HOT_LOADING_KEY] = active;
}

export function isHotLoading(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean((window as HandoffWindow)[HOT_LOADING_KEY]);
}

/** Live updates apply by themselves; `?autoupdate=0` pins the page to the build it opened with. */
export function shouldAutoUpdate(search: string): boolean {
  return new URLSearchParams(search).get('autoupdate') !== '0';
}

/** How long the player must have been idle before a swap. */
export const QUIET_MS = 1500;
/** How long an update waits for a quiet moment before the player is told that it is waiting. */
export const UPDATE_NOTICE_MS = 60_000;
export const UPDATE_WAITING_NOTICE = 'A new version is ready. It loads when you finish what you are doing.';
/** Longer while a text field has the focus, so a pause between words does not count as idle. */
export const QUIET_TYPING_MS = 10_000;

/** Resolves once `busy()` has been false for `quietMs()` in a row, or with false if `cancelled()`. */
export async function waitForQuiet(opts: {
  busy: () => boolean;
  quietMs: () => number;
  cancelled: () => boolean;
  /** Time of the player's last key press, click or scroll (performance.now() clock). */
  lastInputMs: () => number;
  pollMs?: number;
}): Promise<boolean> {
  let lastBusyMs = -Infinity;
  for (;;) {
    if (opts.cancelled()) return false;
    const now = performance.now();
    if (opts.busy()) lastBusyMs = now;
    else if (now - Math.max(lastBusyMs, opts.lastInputMs()) >= opts.quietMs()) return true;
    await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 100));
  }
}

const RELOADED_FOR_KEY = 'vr-lobby.reloadedFor';

/** True the first time it is asked about a build, so a page that cannot get past it never reload-loops. */
export function claimReloadFor(moduleUrl: string): boolean {
  try {
    if (window.sessionStorage.getItem(RELOADED_FOR_KEY) === moduleUrl) return false;
    window.sessionStorage.setItem(RELOADED_FOR_KEY, moduleUrl);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ignores clicks/keypresses inside the HUD or form controls so changing nickname, TURN config,
 * or clicking toolbar buttons never hijacks the interaction into auto-joining an invite link.
 */
export function shouldTriggerAutoJoin(target: { closest?: (selector: string) => unknown } | null): boolean {
  if (!target || typeof target.closest !== 'function') return true;
  return !target.closest('input, textarea, select, button, label, a, #hud, #control-dock, .hud-top, #secure-banner');
}

/** Takes (and clears) the handoff left by the previous build, if it is one this build understands. */
export function takeHandoff<T>(): T | null {
  const w = window as HandoffWindow;
  const env = w[HANDOFF_KEY];
  delete w[HANDOFF_KEY];
  if (!env || env.contract !== HANDOFF_CONTRACT) return null;
  return env.payload as T;
}

export interface PublishedBuild {
  buildId: string;
}

export async function fetchPublishedBuild(): Promise<PublishedBuild | null> {
  try {
    const res = await fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<PublishedBuild>;
    return typeof data.buildId === 'string' && data.buildId ? { buildId: data.buildId } : null;
  } catch {
    return null;
  }
}

export interface EntryAssets {
  moduleUrl: string;
  stylesheetUrls: string[];
  /** The new build's page markup (scripts removed), so new controls appear without a reload. */
  body: HTMLElement;
}

/** Finds the entry module, stylesheets and markup of a built `index.html`, resolved against `baseUrl`. */
export function parseEntryAssets(html: string, baseUrl: string): EntryAssets | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const script = doc.querySelector('script[type="module"][src]');
  const src = script?.getAttribute('src');
  if (!src) return null;
  const stylesheetUrls: string[] = [];
  doc.querySelectorAll('link[rel="stylesheet"][href]').forEach((link) => {
    stylesheetUrls.push(new URL(link.getAttribute('href')!, baseUrl).toString());
  });
  doc.body.querySelectorAll('script').forEach((el) => el.remove());
  return { moduleUrl: new URL(src, baseUrl).toString(), stylesheetUrls, body: doc.body };
}

export async function fetchEntryAssets(): Promise<EntryAssets | null> {
  const base = new URL('./', window.location.href).toString();
  const res = await fetch(`${base}index.html?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) return null;
  return parseEntryAssets(await res.text(), base);
}

/** Panels the player opens and closes; the markup ships them closed. */
const PANEL_SELECTOR = '.turn-drawer[id], .invite-row[id]';

/**
 * Replaces the page markup with the new build's, keeping what the user typed or toggled in
 * any form control that still exists (matched by id), which panels are open, and the focus.
 */
export function swapBody(next: HTMLElement): void {
  const values = new Map<string, { value: string; checked: boolean }>();
  document.body.querySelectorAll<HTMLInputElement>('input[id]').forEach((el) => {
    values.set(el.id, { value: el.value, checked: el.checked });
  });
  const openPanels = Array.from(document.body.querySelectorAll(PANEL_SELECTOR))
    .filter((el) => !el.classList.contains('hidden'))
    .map((el) => el.id);
  const focused = document.activeElement;
  const focusId = focused?.id ?? '';
  const caret = focused instanceof HTMLInputElement ? [focused.selectionStart, focused.selectionEnd] : null;
  document.body.replaceChildren(...Array.from(next.childNodes).map((n) => document.importNode(n, true)));
  document.body.querySelectorAll<HTMLInputElement>('input[id]').forEach((el) => {
    const prev = values.get(el.id);
    if (!prev) return;
    if (el.type === 'checkbox' || el.type === 'radio') el.checked = prev.checked;
    else el.value = prev.value;
  });
  for (const id of openPanels) document.getElementById(id)?.classList.remove('hidden');
  const refocus = focusId ? document.getElementById(focusId) : null;
  refocus?.focus({ preventScroll: true });
  if (refocus instanceof HTMLInputElement && caret && caret[0] !== null) refocus.setSelectionRange(caret[0], caret[1]);
}

/** Swaps in the new build's stylesheets, removing the previous build's once they have loaded. */
export async function swapStylesheets(urls: string[]): Promise<void> {
  const old = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'));
  const have = new Set(old.map((l) => l.href));
  const fresh = urls.filter((u) => !have.has(u));
  await Promise.all(
    fresh.map(
      (href) =>
        new Promise<void>((resolve) => {
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = href;
          link.onload = () => resolve();
          link.onerror = () => resolve();
          document.head.appendChild(link);
        }),
    ),
  );
  if (fresh.length > 0) old.filter((l) => !urls.includes(l.href)).forEach((l) => l.remove());
}

/**
 * Polls for a newer published build and calls `applyUpdate` when there is one, one call at a time.
 * An update that did not go in (it resolved false) is tried again at the next poll. Returns a
 * stop function. Does nothing in dev (no version.json).
 */
export function watchForUpdates(
  applyUpdate: () => Promise<boolean>,
  /** Told once if the update is found and then has to wait long for the player to finish something. */
  tell: (notice: string) => void = () => {},
  intervalMs = 30_000,
): () => void {
  let checking = false;
  let stopped = false;
  const check = async () => {
    if (stopped || checking) return;
    checking = true;
    try {
      const published = await fetchPublishedBuild();
      if (!stopped && published && published.buildId !== BUILD_ID) {
        const notice = window.setTimeout(() => tell(UPDATE_WAITING_NOTICE), UPDATE_NOTICE_MS);
        await applyUpdate().finally(() => window.clearTimeout(notice));
      }
    } finally {
      checking = false;
    }
  };
  const timer = window.setInterval(() => void check(), intervalMs);
  const onVisible = () => void check();
  document.addEventListener('visibilitychange', onVisible);
  return () => {
    stopped = true;
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
