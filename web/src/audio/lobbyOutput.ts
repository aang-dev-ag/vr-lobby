/**
 * Where the lobby is heard on this PC, for a sharer who hears their screen from the screen. The host is asked
 * not to play its sound (`mute_host_audio`): Sunshine or Apollo then makes a virtual device the default, so
 * the PC's programs play there and are captured. The lobby is kept on the headset, by name, and so is neither
 * captured nor silenced (minimal-bridge/README.md, "Screen sound").
 */

/** Devices that nobody hears, and that a capture host plays into. */
const VIRTUAL = /steam streaming|virtual|vb-audio|voicemeeter/i;
/** The headset of last time: after a reload the default may still be the virtual device. */
const REMEMBERED = 'vr-lobby.headset-output';
/** How often the devices are looked at, besides when the browser says they changed. */
export const DEVICES_LOOK_MS = 500;

type Device = Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>;

const outputs = (devices: readonly Device[]): Device[] =>
  devices.filter((d) => d.kind === 'audiooutput' && d.label !== '' && d.deviceId !== 'default' && d.deviceId !== 'communications');

/** Chromium calls the default entry "Default - " and the device's own name, in its own language. */
const isDefault = (devices: readonly Device[], device: Device): boolean =>
  devices.find((d) => d.kind === 'audiooutput' && d.deviceId === 'default')?.label.endsWith(device.label) === true;

/** The device the lobby is to stay on: the default now, or else the one of last time. */
export function pickHeadset(devices: readonly Device[], remembered: string | null): string | null {
  const all = outputs(devices);
  const current = all.find((d) => isDefault(devices, d) && !VIRTUAL.test(d.label));
  return (current ?? all.find((d) => d.deviceId === remembered))?.deviceId ?? null;
}

/**
 * Whether what the PC's programs play goes somewhere else than the lobby does. A host captures the default
 * device, so then the capture has nothing of the lobby's, and the headset nothing of the programs'.
 */
export function outputSeparated(devices: readonly Device[], deviceId: string): boolean {
  const device = outputs(devices).find((d) => d.deviceId === deviceId);
  return device !== undefined && devices.some((d) => d.kind === 'audiooutput' && d.deviceId === 'default') && !isDefault(devices, device);
}

/** Also kept here, for a browser that stores nothing. */
let last: string | null = null;

const remembered = (): string | null => {
  try {
    return last ?? localStorage.getItem(REMEMBERED);
  } catch {
    return last;
  }
};

/** The headset, found and remembered; null where the lobby cannot be kept on it. To be asked before the host is. */
export async function headsetOutput(): Promise<string | null> {
  if (typeof AudioContext === 'undefined' || !('setSinkId' in AudioContext.prototype)) return null;
  const found = pickHeadset(await navigator.mediaDevices.enumerateDevices(), remembered());
  if (found === null) return null;
  last = found;
  try {
    localStorage.setItem(REMEMBERED, found);
  } catch {
    // Then it is found again only while it is still the default.
  }
  return found;
}

type SinkContext = AudioContext & { readonly sinkId?: string; setSinkId(id: string): Promise<void> };

/** Keeps the room's audio on the headset while it is wanted, and says whether that separates it. */
export class LobbyOutput {
  separated = false;
  /** The sounds that want it. One ends with its bridge link, as by a live update, and tells nobody. */
  private tracks: readonly MediaStreamTrack[] = [];
  private ctx: SinkContext | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private readonly onLook = () => void this.look();

  constructor(
    private readonly context: () => Promise<AudioContext>,
    private readonly changed: () => void,
  ) {}

  /** These are to be heard from where their screens stand, and so the lobby is to stay on the headset. */
  want(tracks: readonly MediaStreamTrack[]): void {
    this.tracks = tracks;
    if (tracks.length > 0 && this.timer === undefined) {
      this.timer = setInterval(this.onLook, DEVICES_LOOK_MS);
      navigator.mediaDevices.addEventListener('devicechange', this.onLook);
    }
    if (this.timer !== undefined) void this.look();
  }

  private stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    navigator.mediaDevices.removeEventListener('devicechange', this.onLook);
  }

  private async look(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      // Once: a build that was replaced must not make itself another.
      const ctx = (this.ctx ??= (await this.context()) as SinkContext);
      if (ctx.state === 'closed') return this.stop();
      const devices = await navigator.mediaDevices.enumerateDevices();
      const id = remembered();
      const separated = id !== null && outputSeparated(devices, id);
      if (this.tracks.some((t) => t.readyState !== 'ended')) {
        const there = id !== null && devices.some((d) => d.kind === 'audiooutput' && d.deviceId === id);
        const to = there ? id : '';
        if ((ctx.sinkId ?? '') !== to) await ctx.setSinkId(to);
        this.say(separated && ctx.sinkId === id);
      } else if (!separated) {
        // The default is the headset again: the lobby may follow it as before.
        if (ctx.sinkId) await ctx.setSinkId('');
        this.stop();
        this.say(false);
      }
    } catch (err) {
      console.warn('[vr-lobby] the lobby cannot be kept on the headset:', err);
      this.say(false);
    } finally {
      this.busy = false;
    }
  }

  private say(separated: boolean): void {
    if (separated === this.separated) return;
    this.separated = separated;
    this.changed();
  }
}
