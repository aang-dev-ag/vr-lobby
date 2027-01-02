/**
 * The screens of both players over one peer connection (protocol/README.md): one send-only video
 * transceiver for each of ours, the `screens` message that says which is which, and the friend's list put
 * together with their tracks. A friend on version 1 gets our first screen only, as `screen_state`.
 */
import { netLimit } from './limits.ts';
import { MAX_SHARED_SCREENS, type ControlMessage, type PcSoundClaim, type Placement, type WireScreen } from '../protocol/controlMessages.ts';
import { PROTOCOL_VERSION } from '../protocol/signalingMessages.ts';
import {
  DEFAULT_SCREEN_LIMITS,
  SHARE_BITRATE_PROFILES,
  encodingFor,
  type ScreenLimits,
  type ShareBitrateProfile,
} from '../screen/shareQuality.ts';

/** One of our screens, as it is to be shared. */
export interface SharedScreen {
  id: string;
  track: MediaStreamTrack;
  /** The picture arrived encoded (from the lobby bridge) rather than from a capture here. */
  forwarded: boolean;
  label: string;
  width: number;
  height: number;
  placement: Placement;
  /** The friend can press it and type in it. */
  usable?: boolean;
  /** It turns to whoever looks at it. */
  turns?: boolean;
  /** A picture of a window or panel of the room: mostly still, so it takes nothing from what the screens get. */
  mirrored?: boolean;
  /** What the screen plays, for a friend who can take it. */
  sound?: MediaStreamTrack;
  /** `sound` is another computer's; false when it is a capture of this PC, the lobby in it. */
  soundClean?: boolean;
}

/** One of the friend's. */
export interface FriendScreen {
  id: string;
  label: string;
  width: number;
  height: number;
  /** Null from a friend on version 1: it stands in its default place. */
  placement: Placement | null;
  stream: MediaStream | null;
  /** We can press it and type in it. */
  usable?: boolean;
  /** It turns to us. */
  turns?: boolean;
  /** What it plays. */
  sound?: MediaStreamTrack;
  /** As their page says of `sound`; absent from one that does not say. */
  soundClean?: boolean;
}

/** What survives a live update; platform objects and plain data only. */
export interface ScreenHandoff {
  senders: Array<[string, RTCRtpSender]>;
  spare: RTCRtpSender[];
  friendVersion: number;
  friendList: WireScreen[] | null;
  friendState: { label: string; width: number; height: number } | null;
  limits: ScreenLimits;
  /** Absent from a build that sent no screen sound, as are the three below. */
  soundSenders?: Array<[string, RTCRtpSender]>;
  spareSound?: RTCRtpSender[];
  friendHears?: boolean;
  /** Absent from a build before one PC's sound was in the room at a time. */
  friendPcSound?: PcSoundClaim | null;
}

export interface ScreenChannelDeps {
  /** The audio section that is the voice; every other one is a screen's sound. */
  voice: () => RTCRtpTransceiver | undefined;
  peerId: number;
  pc: () => RTCPeerConnection | null;
  send: (msg: ControlMessage) => void;
  renegotiate: () => Promise<void>;
  prepare: (transceiver: RTCRtpTransceiver) => void;
  onFriendScreens: (screens: FriendScreen[]) => void;
}

/** The smallest a screen is asked to shrink to because there are several. */
const MIN_SHARE_PIXELS = 960 * 540;

export class ScreenChannel {
  private screens: readonly SharedScreen[] = [];
  private readonly senders = new Map<string, RTCRtpSender>();
  /** Senders of screens that are gone, to be used again: a connection never drops a media section. */
  private spare: RTCRtpSender[] = [];
  private friendVersion = 1;
  private readonly soundSenders = new Map<string, RTCRtpSender>();
  private spareSound: RTCRtpSender[] = [];
  /** The friend said they can take a screen's sound. */
  private friendHears = false;
  /** The friend's screen sound by `mid`. */
  private readonly sounds = new Map<string, MediaStreamTrack>();
  private limits: ScreenLimits = DEFAULT_SCREEN_LIMITS;
  private bitrateProfile: ShareBitrateProfile = 'max';
  private readonly applied = new Map<RTCRtpSender, string>();
  /** The friend's video by `mid`. */
  private readonly tracks = new Map<string, { track: MediaStreamTrack; stream: MediaStream }>();
  private friendList: WireScreen[] | null = null;
  private friendState: ScreenHandoff['friendState'] = null;
  private queue: Promise<void> = Promise.resolve();
  private saidSharing = false;
  /** What is said of this PC's sound with every list of screens. */
  private pcSound: PcSoundClaim = { want: false, at: 0 };
  /** What the friend's page said of theirs; null from one that says nothing. */
  private theirPcSound: PcSoundClaim | null = null;

  constructor(private readonly deps: ScreenChannelDeps) {}

  /** The version both ends speak. */
  get version(): number {
    return Math.min(PROTOCOL_VERSION, this.friendVersion);
  }

  /** Ours that the friend can get. */
  private get sendable(): readonly SharedScreen[] {
    return this.screens.slice(0, this.version >= 2 ? MAX_SHARED_SCREENS : 1);
  }

  /** True when that is news. */
  setFriendVersion(version: unknown): boolean {
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version === this.friendVersion) return false;
    this.friendVersion = version;
    void this.apply();
    return true;
  }

  /** True when that is news. */
  setFriendHears(hears: boolean): boolean {
    if (hears === this.friendHears) return false;
    this.friendHears = hears;
    void this.apply();
    return true;
  }

  /** It carries the sound of one of our screens, or did: the voice must not go on it. */
  carriesSound(sender: RTCRtpSender): boolean {
    return this.spareSound.includes(sender) || [...this.soundSenders.values()].includes(sender);
  }

  set(screens: readonly SharedScreen[], pcSound: PcSoundClaim = this.pcSound): Promise<void> {
    this.screens = screens;
    this.pcSound = pcSound;
    return this.apply();
  }

  /** What the friend's page last said of its PC's sound (audio/pcSound.ts). */
  get friendPcSound(): PcSoundClaim | null {
    return this.theirPcSound;
  }

  /** A connection was made after the screens were chosen. */
  refresh(): Promise<void> {
    return this.screens.length > 0 ? this.apply() : Promise.resolve();
  }

  /** Makes the connection carry `screens`; one change at a time. */
  private apply(): Promise<void> {
    this.queue = this.queue.then(() => this.sync()).catch((err: unknown) => console.warn('[vr-lobby] sharing the screens failed:', err));
    return this.queue;
  }

  private async sync(): Promise<void> {
    const pc = this.deps.pc();
    if (!pc) return;
    const wanted = this.sendable;
    let changed = false;
    for (const [id, sender] of this.senders) {
      if (wanted.some((s) => s.id === id)) continue;
      this.senders.delete(id);
      this.spare.push(sender);
      await sender.replaceTrack(null);
      const tr = pc.getTransceivers().find((t) => t.sender === sender);
      if (tr) tr.direction = 'inactive';
      changed = true;
    }
    for (const screen of wanted) {
      let sender = this.senders.get(screen.id);
      if (sender) {
        if (sender.track !== screen.track) await sender.replaceTrack(screen.track);
      } else {
        const spare = this.spare.shift();
        let tr = spare && pc.getTransceivers().find((t) => t.sender === spare);
        if (spare && tr) {
          await spare.replaceTrack(screen.track);
          tr.direction = 'sendonly';
        } else {
          tr = pc.addTransceiver(screen.track, { direction: 'sendonly', streams: [new MediaStream([screen.track])] });
        }
        sender = tr.sender;
        this.deps.prepare(tr);
        this.senders.set(screen.id, sender);
        this.applied.delete(sender);
        changed = true;
      }
      await this.tune(sender, screen);
    }
    changed = (await this.syncSound(pc, wanted)) || changed;
    if (changed) await this.deps.renegotiate();
    this.announce();
  }

  /**
   * One send-only audio section for each of our screens that has sound, for a friend who can take it. A section
   * that is there stays as it is when its sound goes or comes back: only its track is taken out or put in, so
   * turning sound on or off, or the other PC taking over, negotiates nothing and leaves the picture alone.
   */
  private async syncSound(pc: RTCPeerConnection, screens: readonly SharedScreen[]): Promise<boolean> {
    const wanted = new Map(this.friendHears ? screens.flatMap((s) => (s.sound ? [[s.id, s.sound] as const] : [])) : []);
    let changed = false;
    for (const [id, sender] of this.soundSenders) {
      if (wanted.has(id)) continue;
      this.soundSenders.delete(id);
      this.spareSound.push(sender);
      await sender.replaceTrack(null);
    }
    for (const [id, track] of wanted) {
      const sender = this.soundSenders.get(id);
      if (sender) {
        if (sender.track !== track) await sender.replaceTrack(track);
        continue;
      }
      const spare = this.spareSound.shift();
      let tr = spare && pc.getTransceivers().find((t) => t.sender === spare);
      if (spare && tr) {
        await spare.replaceTrack(track);
        // One that an earlier build had closed is opened again.
        if (tr.direction !== 'sendonly') {
          tr.direction = 'sendonly';
          changed = true;
        }
      } else {
        tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [new MediaStream([track])] });
        changed = true;
      }
      this.soundSenders.set(id, tr.sender);
    }
    return changed;
  }

  private encoding(screen: SharedScreen): ReturnType<typeof encodingFor> {
    const { width = 0, height = 0 } = screen.track.getSettings();
    const count = screen.mirrored ? 1 : Math.max(1, this.sendable.filter((s) => !s.mirrored).length);
    const minFloor = this.limits.maxPixels >= 2560 * 1440 ? 1920 * 1080 : MIN_SHARE_PIXELS;
    const maxPixels = Math.min(this.limits.maxPixels, Math.max(minFloor, this.limits.maxPixels / count));
    const { capture, forwarded, ceiling } = SHARE_BITRATE_PROFILES[this.bitrateProfile];
    const most = netLimit('screenRate') * 1_000_000;
    return encodingFor(
      width,
      height,
      { ...this.limits, maxPixels },
      screen.forwarded ? forwarded : capture,
      // The highest quality has the player's own cap; the lower ones keep theirs under it.
      this.bitrateProfile === 'max' ? most : Math.min(ceiling, most),
    );
  }

  setBitrateProfile(profile: ShareBitrateProfile): void {
    if (profile === this.bitrateProfile) return;
    this.bitrateProfile = profile;
    this.refreshTuning();
  }

  private async tune(sender: RTCRtpSender, screen: SharedScreen): Promise<void> {
    const encoding = this.encoding(screen);
    const key = JSON.stringify(encoding);
    if (this.applied.get(sender) === key) return;
    this.applied.set(sender, key);
    try {
      const params = sender.getParameters();
      params.degradationPreference = 'maintain-resolution';
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      Object.assign(params.encodings[0], encoding);
      await sender.setParameters(params);
    } catch (err) {
      this.applied.delete(sender);
      console.warn('[vr-lobby] Unable to apply full screen-share sender tuning:', err);
    }
  }

  /** What the friend can take of our screens. */
  setLimits(limits: ScreenLimits): void {
    this.limits = limits;
    this.refreshTuning();
  }

  /** Re-fits the encoders when the limits or a shared window's size changed; cheap to call often. */
  refreshTuning(): void {
    for (const screen of this.sendable) {
      const sender = this.senders.get(screen.id);
      if (sender) void this.tune(sender, screen);
    }
  }

  /** Tells the friend what our media sections are. Call again whenever a `mid` may have been given. */
  announce(): void {
    const pc = this.deps.pc();
    if (!pc) return;
    const peer_id = this.deps.peerId;
    if (this.version < 2) {
      const first = this.sendable[0];
      // Nothing to take back when nothing was ever said.
      if (!first && !this.saidSharing) return;
      this.saidSharing = first !== undefined;
      this.deps.send({
        type: 'screen_state',
        peer_id,
        sharing: first !== undefined,
        width: Math.round(first?.width ?? 0),
        height: Math.round(first?.height ?? 0),
        ...(first ? { label: first.label.slice(0, 128) } : {}),
      });
      return;
    }
    const screens = this.sendable.flatMap((s): WireScreen[] => {
      const sender = this.senders.get(s.id);
      const mid = sender && pc.getTransceivers().find((t) => t.sender === sender)?.mid;
      if (mid === undefined || mid === null) return [];
      const { pos, yaw, pitch, size } = s.placement;
      const soundSender = this.soundSenders.get(s.id);
      const soundMid = soundSender && pc.getTransceivers().find((t) => t.sender === soundSender)?.mid;
      const sound = soundMid ? { sound_mid: soundMid, ...(s.soundClean === undefined ? {} : { sound_clean: s.soundClean }) } : {};
      const extra = { ...(s.usable ? { usable: true } : {}), ...(s.turns ? { turns: true } : {}), ...sound };
      return [{ id: s.id, mid, label: s.label.slice(0, 128), width: s.width, height: s.height, pos, yaw, pitch, size, ...extra }];
    });
    // A friend whose word on theirs is not known is asked for it: this page may be new, as after a live update.
    const ask = this.theirPcSound === null ? { ask: true } : {};
    this.deps.send({ type: 'screens', peer_id, screens, pc_sound: { ...this.pcSound, ...ask } });
  }

  /** The control channel opened: say it all again. */
  opened(): void {
    this.saidSharing = false;
    this.announce();
  }

  friendTrack(mid: string | null, track: MediaStreamTrack, stream: MediaStream): void {
    if (mid === null) return;
    this.tracks.set(mid, { track, stream });
    this.report();
  }

  friendSound(mid: string | null, track: MediaStreamTrack): void {
    if (mid === null) return;
    this.sounds.set(mid, track);
    this.report();
  }

  /** Takes a message of the friend's about screens; false for any other. */
  handle(msg: ControlMessage): boolean {
    if (msg.type === 'screen_limits') {
      this.setLimits({ maxPixels: msg.max_pixels, maxFps: msg.max_fps });
      return true;
    }
    if (msg.type === 'screens') {
      // Only a friend who speaks version 2 sends it.
      this.setFriendVersion(Math.max(2, this.friendVersion));
      this.friendList = msg.screens;
      const { want, at, build, heard, clean } = msg.pc_sound ?? {};
      const said = { ...(build === undefined ? {} : { build }), ...(heard === undefined ? {} : { heard }), ...(clean === undefined ? {} : { clean }) };
      this.theirPcSound = want === undefined || at === undefined ? null : { want, at, ...said };
      if (msg.pc_sound?.ask === true) this.announce();
    } else if (msg.type === 'screen_state') {
      this.friendList = null;
      this.friendState = msg.sharing ? { label: msg.label ?? 'Steam Window', width: msg.width, height: msg.height } : null;
    } else {
      return false;
    }
    this.report();
    return true;
  }

  private report(): void {
    let screens: FriendScreen[] = [];
    if (this.friendList) {
      screens = this.friendList.map((s) => ({
        ...(s.sound_mid !== undefined && this.sounds.has(s.sound_mid) ? { sound: this.sounds.get(s.sound_mid)! } : {}),
        ...(typeof s.sound_clean === 'boolean' ? { soundClean: s.sound_clean } : {}),
        id: s.id,
        label: s.label,
        width: s.width,
        height: s.height,
        placement: { pos: s.pos, yaw: s.yaw, pitch: s.pitch, size: s.size },
        stream: this.tracks.get(s.mid)?.stream ?? null,
        ...(s.usable === true ? { usable: true } : {}),
        ...(s.turns === true ? { turns: true } : {}),
      }));
    } else if (this.friendState) {
      const live = [...this.tracks.values()].find((t) => t.track.readyState === 'live');
      screens = [{ id: 'screen', ...this.friendState, placement: null, stream: live?.stream ?? null }];
    }
    this.deps.onFriendScreens(screens);
  }

  detach(): ScreenHandoff {
    return {
      senders: [...this.senders],
      spare: this.spare,
      friendVersion: this.friendVersion,
      friendList: this.friendList,
      friendState: this.friendState,
      limits: this.limits,
      soundSenders: [...this.soundSenders],
      spareSound: this.spareSound,
      friendHears: this.friendHears,
      friendPcSound: this.theirPcSound,
    };
  }

  adopt(h: ScreenHandoff): void {
    for (const [id, sender] of h.senders) this.senders.set(id, sender);
    this.spare = [...h.spare];
    this.friendVersion = h.friendVersion;
    this.friendList = h.friendList;
    this.friendState = h.friendState;
    this.limits = h.limits;
    for (const [id, sender] of h.soundSenders ?? []) this.soundSenders.set(id, sender);
    this.spareSound = [...(h.spareSound ?? [])];
    this.friendHears = h.friendHears ?? false;
    this.theirPcSound = h.friendPcSound ?? null;
    this.saidSharing = this.senders.size > 0;
  }

  /** From a build that shared one screen: its sender carries `id`; what the friend said is not kept. */
  adoptSingle(id: string, sender: RTCRtpSender | null): void {
    if (!sender) return;
    if (sender.track) {
      this.senders.set(id, sender);
      this.saidSharing = true;
    } else {
      this.spare.push(sender);
    }
  }

  /** The tracks of an adopted connection, then what they are. */
  announceAdopted(): void {
    for (const tr of this.deps.pc()?.getTransceivers() ?? []) {
      const { track } = tr.receiver;
      const receiving = tr.currentDirection === 'recvonly' || tr.currentDirection === 'sendrecv';
      if (track?.readyState !== 'live' || !receiving || tr.mid === null) continue;
      if (track.kind === 'audio') {
        if (tr !== this.deps.voice()) this.sounds.set(tr.mid, track);
        continue;
      }
      this.tracks.set(tr.mid, { track, stream: new MediaStream([track]) });
      // A build of version 1 handed over while showing this one.
      if (!this.friendList) this.friendState ??= { label: 'Steam Window', width: 0, height: 0 };
    }
    this.report();
  }

  close(): void {
    this.senders.clear();
    this.spare = [];
    this.applied.clear();
    this.tracks.clear();
    this.soundSenders.clear();
    this.spareSound = [];
    this.sounds.clear();
    this.friendHears = false;
    this.theirPcSound = null;
    this.friendList = null;
    this.friendState = null;
    this.saidSharing = false;
  }
}
