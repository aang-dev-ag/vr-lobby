/** How much video of a shared screen this computer can take, told to the friend who sends it (shareQuality.ts). */
import type { Session } from '../app/feature.ts';
import { shareTierFor, type DisplaySettings } from '../scene/displaySettings.ts';
import { ShareGovernor } from './shareQuality.ts';

/** Seconds. The limits are repeated because a friend whose page has just updated itself has forgotten them. */
const REPEAT_EVERY = 5;

export function createScreenLimits(session: Session, settings: DisplaySettings) {
  const governor = new ShareGovernor(shareTierFor(settings.receiveQuality), settings.autoReduce);
  let age = 0;

  function send(): void {
    const { maxPixels, maxFps } = governor.limits;
    session.send({ type: 'screen_limits', peer_id: session.localPeerId, max_pixels: maxPixels, max_fps: maxFps });
  }

  return {
    get limits() {
      return governor.limits;
    },
    send,
    setPolicy(next: DisplaySettings): void {
      if (governor.setPolicy(shareTierFor(next.receiveQuality), next.autoReduce)) send();
    },
    /** `playing`: a screen of the friend's is being decoded. */
    update(nowMs: number, playing: boolean, inVR: boolean): void {
      if (!governor.frame(nowMs, playing, inVR)) return;
      const { maxPixels, maxFps } = governor.limits;
      console.info(`[vr-lobby] Shared screen: now asking for at most ${maxPixels} px at ${maxFps} fps`);
      send();
    },
    /** Once a second while the friend shares. */
    repeat(): void {
      if (++age % REPEAT_EVERY === 0) send();
    },
  };
}
