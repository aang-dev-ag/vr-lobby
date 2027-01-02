/**
 * What the PC plays, as the browser captures it with a window or a screen. `clean`: this page is left out of
 * it, so it has nothing of the lobby in it (docs/SCREEN-AUDIO-ARCHITECTURE.md §5a).
 */
export interface CapturedSound {
  track: MediaStreamTrack;
  clean: boolean;
  /** It is another tab of the browser: its sound alone, not all the PC plays. */
  tab?: boolean;
}

export interface ScreenShareHandle {
  stream: MediaStream;
  track: MediaStreamTrack;
  width: number;
  height: number;
  label: string;
  stop: () => void;
  /** The PC's sound, when the player ticked it in the picker. */
  sound?: CapturedSound;
  /** It comes from the lobby bridge, not from a window of this PC: it cannot be clicked. */
  forwarded?: boolean;
}

interface MaybeCaptureController {
  setFocusBehavior?: (behavior: 'focus-captured-surface' | 'no-focus-change') => void;
}

type CaptureControllerCtor = new () => MaybeCaptureController;

/** What Chromium takes besides the standard options. */
type DisplayOptions = DisplayMediaStreamOptions & {
  surfaceSwitching?: 'include' | 'exclude';
  selfBrowserSurface?: 'include' | 'exclude';
  systemAudio?: 'include' | 'exclude';
  windowAudio?: 'system' | 'window' | 'exclude';
  monitorTypeSurfaces?: 'include' | 'exclude';
  controller?: MaybeCaptureController;
};

/**
 * The sound asked for with a capture: everything the PC plays except this page (`restrictOwnAudio`, Chrome 141
 * on Windows and macOS), in stereo and as it is. The PC goes on playing it itself.
 */
const PC_SOUND = {
  restrictOwnAudio: true,
  suppressLocalAudioPlayback: false,
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: 2,
} as MediaTrackConstraints;

/** What to ask for besides the picture so that the picker offers the PC's sound, also with a window. */
const WITH_SOUND = { audio: PC_SOUND, systemAudio: 'include', windowAudio: 'system' } as const;

/**
 * The sound that came with a capture, and whether the lobby is left out of it: the browser says it leaves this
 * page out, or what is captured is another tab, whose sound is only its own.
 */
export function capturedSound(stream: MediaStream): CapturedSound | undefined {
  const track = stream.getAudioTracks()[0];
  if (!track) return undefined;
  const settings: MediaTrackSettings & { restrictOwnAudio?: boolean } = track.getSettings();
  const tab = stream.getVideoTracks()[0]?.getSettings().displaySurface === 'browser';
  return { track, clean: tab || settings.restrictOwnAudio === true, ...(tab ? { tab } : {}) };
}

export interface PcSoundCapture extends CapturedSound {
  stop: () => void;
}

/**
 * Captures what this PC plays, without a picture for the room: for a player whose screens come from the lobby
 * bridge. A browser gives sound only with a picture, so a small, slow one is taken and not shown. `first`: what the
 * picker opens with; the player can go to the others from there.
 */
export async function startPcSoundCapture(onEnded: () => void, first: 'monitor' | 'window' = 'monitor'): Promise<PcSoundCapture> {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('this browser cannot capture the PC’s sound.');
  const options: DisplayOptions = {
    video: { displaySurface: first, frameRate: { ideal: 1, max: 5 }, width: { max: 640 }, height: { max: 360 } },
    ...WITH_SOUND,
    monitorTypeSurfaces: 'include',
    selfBrowserSurface: 'exclude',
  };
  const stream = await navigator.mediaDevices.getDisplayMedia(options);
  const stop = (): void => stream.getTracks().forEach((t) => t.stop());
  const sound = capturedSound(stream);
  if (!sound) {
    stop();
    throw new Error('no sound came with it. Pick again and tick “Also share system audio” (“tab audio” for a tab).');
  }
  let stopped = false;
  const ended = (): void => {
    if (stopped) return;
    stopped = true;
    stop();
    onEnded();
  };
  // "Stop sharing" in the browser ends both.
  for (const track of stream.getTracks()) track.addEventListener('ended', ended);
  return {
    ...sound,
    stop: () => {
      stopped = true;
      stop();
    },
  };
}

/**
 * Starts screen/window capture optimized for sharing the Steam window. With `sound`, the picker offers the PC's
 * sound with it. Keeps OS focus on Chrome/SteamVR Desktop View via CaptureController where supported.
 */
export async function startSteamWindowCapture(
  onEnded?: () => void,
  sound = false,
): Promise<ScreenShareHandle> {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('getDisplayMedia is not available in this browser context.');
  }

  let controller: MaybeCaptureController | undefined;
  const Ctor = (globalThis as { CaptureController?: CaptureControllerCtor }).CaptureController;
  if (typeof Ctor === 'function') {
    try {
      controller = new Ctor();
      controller.setFocusBehavior?.('no-focus-change');
    } catch {
      controller = undefined;
    }
  }

  const constraints: DisplayOptions = {
    video: {
      displaySurface: 'window',
      width: { ideal: 3840, max: 3840 },
      height: { ideal: 2160, max: 2160 },
      frameRate: { ideal: 60, max: 60 },
    },
    ...(sound ? WITH_SOUND : { audio: false }),
    surfaceSwitching: 'include',
    selfBrowserSurface: 'exclude',
  };
  if (controller) {
    constraints.controller = controller;
  }

  const stream = await navigator.mediaDevices.getDisplayMedia(constraints);
  const track = stream.getVideoTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('No video track returned from getDisplayMedia.');
  }

  try {
    track.contentHint = 'detail';
  } catch {
    // read-only on some engines
  }

  const settings = track.getSettings();
  const width = settings.width ?? 1920;
  const height = settings.height ?? 1080;
  const label = track.label || 'Steam Window';

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    stream.getTracks().forEach((t) => t.stop());
  };

  track.addEventListener('ended', () => {
    if (!stopped) {
      stopped = true;
      onEnded?.();
    }
  });

  const heard = capturedSound(stream);
  return { stream, track, width, height, label, stop, ...(heard ? { sound: heard } : {}) };
}
