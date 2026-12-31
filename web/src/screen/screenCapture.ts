export interface ScreenShareHandle {
  stream: MediaStream;
  track: MediaStreamTrack;
  width: number;
  height: number;
  label: string;
  stop: () => void;
  /** It comes from the lobby bridge, not from a window of this PC: it cannot be clicked. */
  forwarded?: boolean;
}

interface MaybeCaptureController {
  setFocusBehavior?: (behavior: 'focus-captured-surface' | 'no-focus-change') => void;
}

type CaptureControllerCtor = new () => MaybeCaptureController;

/**
 * Starts video-only screen/window capture optimized for sharing the Steam window.
 * Keeps OS focus on Chrome/SteamVR Desktop View via CaptureController where supported.
 */
export async function startSteamWindowCapture(
  onEnded?: () => void,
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

  const constraints: DisplayMediaStreamOptions & {
    surfaceSwitching?: 'include' | 'exclude';
    selfBrowserSurface?: 'include' | 'exclude';
    controller?: MaybeCaptureController;
  } = {
    video: {
      displaySurface: 'window',
      width: { ideal: 3840, max: 3840 },
      height: { ideal: 2160, max: 2160 },
      frameRate: { ideal: 60, max: 60 },
    },
    audio: false,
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

  return { stream, track, width, height, label, stop };
}
