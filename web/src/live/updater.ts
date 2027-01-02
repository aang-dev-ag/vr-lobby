/** Swaps a newer build in without dropping the connection or the VR session (hotUpdate.ts has the steps). */
import {
  HANDOFF_CONTRACT,
  QUIET_MS,
  QUIET_TYPING_MS,
  claimReloadFor,
  fetchEntryAssets,
  setHotLoading,
  swapBody,
  swapStylesheets,
  waitForQuiet,
} from './hotUpdate.ts';

export interface UpdaterDeps<Handoff> {
  /** Where the running build was loaded from. */
  ownUrl: string;
  inVR: () => boolean;
  /** Something is under way that a swap would cut off or lose. */
  busy: () => boolean;
  /** There is a session that a reload of the page would lose. */
  inUse: () => boolean;
  /** Stops this build and returns its live resources, leaving them all running. */
  detach: () => Handoff;
  gone: () => boolean;
}

export function createUpdater<Handoff>({ ownUrl, inVR, busy, inUse, detach, gone }: UpdaterDeps<Handoff>) {
  let updating = false;
  let lastInputMs = -Infinity;
  const noteInput = (): void => {
    lastInputMs = performance.now();
  };
  const INPUTS = ['pointerdown', 'pointerup', 'keydown', 'wheel', 'input'] as const;
  for (const type of INPUTS) window.addEventListener(type, noteInput, { capture: true, passive: true });

  /**
   * Loads the published build in the background, waits for a moment when the player is not in the
   * middle of anything, then swaps it in. Resolves false if this build is still the one running.
   */
  async function apply(): Promise<boolean> {
    if (updating || gone()) return false;
    updating = true;
    try {
      const assets = await fetchEntryAssets();
      // The same module means index.html has not caught up with version.json yet.
      if (!assets || assets.moduleUrl === ownUrl) return false;
      // Fetch and validate the incoming module BEFORE tearing down the running build or XR session.
      let next: { mountApp?: (handoff: Handoff | null) => void; HANDOFF_CONTRACT?: number };
      setHotLoading(true);
      try {
        next = (await import(/* @vite-ignore */ assets.moduleUrl)) as typeof next;
      } finally {
        setHotLoading(false);
      }
      const quiet = await waitForQuiet({
        busy,
        quietMs: () => (!inVR() && document.activeElement instanceof HTMLInputElement ? QUIET_TYPING_MS : QUIET_MS),
        cancelled: gone,
        lastInputMs: () => lastInputMs,
      });
      if (!quiet) return false;
      if (typeof next.mountApp !== 'function' || next.HANDOFF_CONTRACT !== HANDOFF_CONTRACT) {
        // Only a reload can get to this build, so it waits until there is no session to lose.
        if (!inUse() && claimReloadFor(assets.moduleUrl)) window.location.reload();
        return false;
      }
      await swapStylesheets(assets.stylesheetUrls);
      const handoff = detach();
      swapBody(assets.body);
      try {
        next.mountApp(handoff);
      } catch (err) {
        // The old build is already stopped, so a full reload is the only way back to a working page.
        console.error('[vr-lobby] Live update mount failed; reloading:', err);
        window.location.reload();
      }
      return true;
    } catch (err) {
      console.warn('[vr-lobby] Update could not be loaded; trying again later:', err);
      return false;
    } finally {
      updating = false;
    }
  }

  return {
    apply,
    dispose(): void {
      for (const type of INPUTS) window.removeEventListener(type, noteInput, { capture: true });
    },
  };
}
