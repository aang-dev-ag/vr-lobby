/** The page's button into VR, and what it says when that cannot be. */
import { element } from '../ui/dom.ts';

type Level = 'info' | 'warn' | 'error';

export interface VrButtonDeps {
  /** The scene is made after this: it is asked for once the page runs. */
  stage: () => { readonly inVR: boolean; enterVR(): Promise<unknown>; isVRSupported(): Promise<boolean>; warmUpXRContext(): Promise<unknown> };
  say: (text: string) => void;
  /** Sound may only start from a press, and this is one. */
  startSound: () => Promise<unknown>;
}

export type VrButton = ReturnType<typeof createVrButton>;

export function createVrButton({ stage, say, startSound }: VrButtonDeps) {
  const button = element<HTMLButtonElement>('btn-enter-vr');
  const banner = element<HTMLDivElement>('xr-banner');

  function setBanner(text: string | null, level: Level = 'info'): void {
    banner.textContent = text ?? '';
    banner.className = text === null ? 'xr-banner hidden' : `xr-banner ${level}`;
  }

  function failed(why: string): void {
    say(`Enter VR failed: ${why}`);
    setBanner(`Enter VR failed: ${why}`, 'error');
  }

  button.onclick = async () => {
    if (!navigator.xr) {
      failed(
        window.isSecureContext
          ? 'WebXR is not available in this browser.'
          : 'WebXR requires HTTPS or http://localhost:5173 (or Chrome unsafely-treat-insecure-origin-as-secure flag).',
      );
      return;
    }
    if (!stage().inVR) {
      button.disabled = true;
      button.textContent = 'Starting VR…';
    }

    // CRITICAL: Call enterVR() synchronously BEFORE any await so Chrome preserves user activation for requestSession().
    const entering = stage().enterVR();
    void startSound().catch((err) => {
      console.warn('[vr-lobby] AudioContext resume deferred:', err);
    });

    try {
      await entering;
    } catch (err) {
      console.error('[vr-lobby][xr] Enter VR failed:', err);
      failed(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    } finally {
      button.disabled = false;
      button.textContent = stage().inVR ? 'Exit VR' : 'Enter VR';
    }
  };

  /** Without failing where there is no VR: the page works flat too. */
  async function refreshSupport(): Promise<void> {
    const supported = await stage().isVRSupported();
    if (stage().inVR || button.disabled) return;
    if (supported) {
      button.textContent = 'Enter VR';
      button.title = '';
      void stage()
        .warmUpXRContext()
        .catch((err) => {
          console.warn('[vr-lobby][xr] Proactive XR context warmup failed:', err);
        });
    } else {
      button.textContent = 'Enter VR (no XR)';
      button.title = 'No immersive-vr runtime detected — flatscreen preview mode is active.';
    }
  }
  const pageShown = (): void => {
    if (!document.hidden) void refreshSupport();
  };

  return {
    setBanner,
    /** VR is being started. */
    get starting(): boolean {
      return button.disabled;
    },
    sessionChanged(active: boolean): void {
      button.textContent = active ? 'Exit VR' : 'Enter VR';
      button.classList.toggle('active', active);
      if (active) setBanner(null);
    },
    /** Looks for a headset now, and each time the page is shown again. */
    watch(): void {
      void refreshSupport();
      document.addEventListener('visibilitychange', pageShown);
    },
    dispose: (): void => document.removeEventListener('visibilitychange', pageShown),
  };
}
