/**
 * The friend's face when their page sends none (the `has_face` bit of the avatar packet is off: a
 * client without a face driver, or one whose driver has no microphone) but their voice arrives: the
 * mouth is then moved here, from how loud the voice is. Far less than the sender's own driver gives,
 * since it hears the voice after compression and knows no vowels, but a mouth that moves.
 *
 * A face that was sent is passed through untouched (docs/research/06, section 3: the sender's is
 * always the better one).
 */
import { ARKIT52 } from '../protocol/arkit52.ts';
import { createNeutralFaceFrame, type FaceFrame } from './types.ts';

export interface VoiceLevels {
  /** The loudest sample of the friend's voice just now, 0..1. */
  getRemoteAudioPeak(peerKey: string): number;
}

/** Below this a voice is the room's noise. */
const QUIET = 0.02;

export class RemoteFaceFallback {
  private readonly frame = createNeutralFaceFrame(0);
  private jaw = 0;

  /** The face to draw for `received`: itself when it has one, else one made from the voice. */
  from(received: FaceFrame, voice: VoiceLevels, peerKey: string, dtSec: number): FaceFrame {
    if (received.hasFace) {
      this.jaw = 0;
      return received;
    }
    const peak = voice.getRemoteAudioPeak(peerKey);
    const target = peak > QUIET ? Math.min(1, (peak - QUIET) * 2.6) : 0;
    // Opens quickly and closes a little slower, as a jaw does.
    const tau = target > this.jaw ? 0.035 : 0.07;
    this.jaw += (target - this.jaw) * (1 - Math.exp(-Math.min(Math.max(dtSec, 0), 0.1) / tau));

    const out = this.frame;
    const w = out.arkit52;
    w.fill(0);
    const jaw = Math.round(this.jaw * 200);
    w[ARKIT52.jawOpen] = jaw;
    w[ARKIT52.mouthLowerDownLeft] = w[ARKIT52.mouthLowerDownRight] = Math.round(jaw * 0.4);
    w[ARKIT52.mouthUpperUpLeft] = w[ARKIT52.mouthUpperUpRight] = Math.round(jaw * 0.15);
    // Eyes, lids and the rest are what was sent: they travel beside the face, not in it.
    out.eyeGazeDeg[0] = received.eyeGazeDeg[0];
    out.eyeGazeDeg[1] = received.eyeGazeDeg[1];
    out.hasEyeGaze = received.hasEyeGaze;
    out.leftBlink = received.leftBlink;
    out.rightBlink = received.rightBlink;
    out.openness = received.openness;
    out.rms = this.jaw;
    out.speaking = received.speaking || this.jaw > 0.05;
    out.mediaTsMs = received.mediaTsMs;
    out.hasFace = false;
    return out;
  }
}

/** The one for the friend: the room has a single other player, as it has a single `avatarRegistry`. */
export const remoteFace = new RemoteFaceFallback();
