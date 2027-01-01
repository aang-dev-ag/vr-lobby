/**
 * Everything the room does with screens' sound, in one piece that is loaded when there is some: ours and the
 * friend's heard where the screens stand, this PC's on its way to the friend, and whose PC is the one heard
 * (audio/pcSound.ts).
 */
import { echoDuck, echoTailMs, LOOK_MS, PcSoundTurn, pcSoundLine, pcSoundReport, pcSoundTrouble, QUIET_MS, TAIL_MS, type AtStore, type EchoPath, type PcSoundState } from './pcSound.ts';
import type { PcSoundClaim } from '../protocol/controlMessages.ts';
import { roomPlaying } from '../ui/roomPlaying.ts';
import { ScreenSound, type SoundingScreen } from './screenSound.ts';
import { ScreenSoundSend, splitScreenSound, type SoundOf } from './screenSoundSend.ts';
import type { ScreenOwner } from '../screen/screenRoom.ts';
import { soundLevels } from './soundLevels.ts';

/** The key of the gizmo of a screen: ours, or the friend's. */
export const screenSoundKey = (whose: ScreenOwner, id: string): string => (whose === 'local' ? `screen:${id}` : `friend-screen:${id}`);

/** A forwarded screen's sound: its screen, its track, and whose it is. */
export type ForwardedSound = readonly [id: string, track: MediaStreamTrack, of: SoundOf];

/** A friend's screen's sound. `clean`: their page says it is another computer's, not a capture of their PC. */
export interface FriendSound {
  track: MediaStreamTrack;
  clean?: boolean | undefined;
}

/**
 * This PC's sound as the browser captures it (screen/screenCapture.ts). `clean`: the browser leaves this page
 * out of it, so it has nothing of the lobby in it.
 */
export interface CapturedPcSound {
  track: MediaStreamTrack;
  clean: boolean;
}

/** A screen's sound counts as sounding above this peak. */
export const AUDIBLE = 0.003;
/** How often the connection is asked how long the way there and back is. */
const PATH_EVERY_MS = 2000;

export interface ScreenSoundsOptions {
  context: () => Promise<AudioContext>;
  /** A track to send is there, or what is sent or said to the friend changed. */
  ready: () => void;
  /** The lobby plays somebody's words on this PC: for a friend whose page is older (screenSoundSend.ts). */
  talking: () => boolean;
  /** This page is the lobby's host. */
  host: () => boolean;
  /** What the connection says of the way to the friend and back; null without one. */
  path: () => Promise<EchoPath | null>;
  /** Which build this page is: the friend's page is told, and the menu says both. */
  build?: string;
  /** For tests. */
  store?: AtStore;
  roomPlaying?: () => string | null;
}

export class ScreenSounds {
  private readonly own: ScreenSound;
  private readonly friend: ScreenSound;
  private readonly sending: ScreenSoundSend;
  private readonly turn: PcSoundTurn;
  private readonly echo = echoDuck();
  private elsewhere = new Map<string, MediaStreamTrack>();
  /** The one screen this PC's sound goes with, and that sound. */
  private pc: readonly [string, MediaStreamTrack] | null = null;
  /** That sound has nothing of the lobby in it. */
  private pcClean = false;
  /** What the browser captures of this PC's sound, which then is the PC's sound in place of the bridge's. */
  private captured: CapturedPcSound | null = null;
  private ours: readonly ForwardedSound[] = [];
  private friends: ReadonlyMap<string, FriendSound> = new Map();
  /** Our screens the friend sees, in order. */
  private shared: readonly string[] = [];
  /** The friend's screen whose sound is their PC's and is played here; null while this PC is the one heard. */
  private friendPc: string | null = null;
  /** What sounds in the room, for which the friend's PC sound is low now; null while it is not. */
  private silent: string | null = null;
  /** What sounded in the room last. */
  private source = 'the room';
  private tailMs = TAIL_MS;
  /** This PC's sound is sent now. */
  private sends = false;
  /** When what is sent, and what arrives of the friend's PC, last sounded, or began. */
  private sentAt = 0;
  private sentSince = 0;
  private gotAt = 0;
  /** The friend's PC sound has sounded here in the last seconds: their page is told. */
  private heard = false;
  private heardAt = -Infinity;
  /** Bytes of screens' sound the connection had carried when it was last asked, and whether they grow. */
  private bytes: { sent: number | null; got: number | null } = { sent: null, got: null };
  private flows: { sent: boolean | null; got: boolean | null } = { sent: null, got: null };
  private pathAt = -Infinity;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly opts: ScreenSoundsOptions) {
    this.turn = new PcSoundTurn(opts.store);
    this.own = new ScreenSound(opts.context, (id) => soundLevels.gain(screenSoundKey('local', id)));
    this.friend = new ScreenSound(opts.context, (id) => soundLevels.gain(screenSoundKey('remote', id)));
    // Sound that has nothing of the lobby in it is never cut: no word of anybody's is in it.
    this.sending = new ScreenSoundSend(opts.context, opts.ready, () => !this.pcClean && !this.turn.friendAgrees && opts.talking());
  }

  /** What the browser captures of this PC's sound now; null when it does not. */
  capture(sound: CapturedPcSound | null): void {
    if (sound?.track === this.captured?.track && sound?.clean === this.captured?.clean) return;
    this.captured = sound;
    this.apply();
    this.opts.ready();
  }

  set(ours: readonly ForwardedSound[], friends: ReadonlyMap<string, FriendSound>): void {
    this.ours = ours;
    this.friends = friends;
    this.apply();
  }

  /** Our screens the friend sees now. To be said before `toSend` and `claim` are asked. */
  share(shared: readonly string[]): void {
    if (shared.length === this.shared.length && shared.every((id, i) => id === this.shared[i])) return;
    this.shared = [...shared];
    this.apply();
  }

  /** What the friend's page said of its PC's sound; null from one that says nothing, and with no friend. */
  hear(theirs: PcSoundClaim | null): void {
    const before = this.sendsNow;
    this.turn.hear(theirs);
    this.apply();
    if (before !== this.sendsNow) this.opts.ready();
  }

  /** This PC's sound goes to the friend: it is the one heard, or both are and neither has the lobby in it. */
  private get sendsNow(): boolean {
    return this.pc !== null && (this.turn.both || this.turn.holds(this.opts.host()));
  }

  /** The player chose that this PC is the one heard. */
  take(): void {
    this.turn.take();
    this.apply();
    this.opts.ready();
  }

  /** What the friend is told of this PC's sound. */
  get claim(): PcSoundClaim {
    return { ...this.turn.claim, ...(this.opts.build === undefined ? {} : { build: this.opts.build }), heard: this.heard };
  }

  /** The menu's line on whose PC is heard, and whether "Take" does anything; null where no PC's sound is about. */
  get pcSound(): { line: string; take: boolean } | null {
    const state = this.state;
    return state.of === 'none' && !this.claim.want ? null : pcSoundLine(state.of, this.claim.want, this.silent, pcSoundTrouble(state));
  }

  /** All of it, for saying why a PC's sound is or is not heard. */
  get state(): PcSoundState {
    const now = performance.now();
    const friendSends = [...this.friends.values()].some((s) => s.clean !== true);
    const friend = this.turn.friend;
    return {
      of: this.turn.of(this.opts.host(), friendSends),
      ours: this.pc === null ? 'none' : this.sends ? 'sent' : 'waits',
      sentForMs: Math.max(0, now - this.sentSince),
      sentQuietMs: Math.max(0, now - this.sentAt),
      sentFlows: this.flows.sent,
      sentCut: this.sending.isCut,
      clean: this.pc !== null && this.pcClean,
      friendAgrees: this.turn.friendAgrees,
      // Sound without the lobby in it is played there like any screen's, and their page does not say of it.
      friendHeard: this.pcClean ? undefined : friend?.heard,
      theirs: this.friendPc !== null ? 'played' : friendSends ? 'unplayed' : !friend?.want ? 'none' : this.turn.holds(this.opts.host()) ? 'waits' : 'said',
      gotQuietMs: Math.max(0, now - this.gotAt),
      gotFlows: this.flows.got,
      low: this.silent,
      spent: this.echo.spent,
      build: this.opts.build ?? 'unknown',
      friendBuild: friend?.build,
    };
  }

  /** The same in plain sentences (Settings > Sound, which agents read too). */
  get report(): string[] {
    return pcSoundReport(this.state);
  }

  /**
   * Either this PC's sound is sent or the friend's is played, never both: with that, sound cannot go round
   * between the two PCs, whatever the friend's page does. Sound that has nothing of the lobby in it is not
   * part of that: it carries nothing back, so when both pages have it both send and both play.
   */
  private apply(): void {
    const split = splitScreenSound(this.ours, this.shared);
    this.elsewhere = split.elsewhere;
    this.pc = split.ofThisPc;
    this.pcClean = false;
    if (this.captured) {
      // It goes with the first screen of this PC the friend sees: a window before a panel of the wrist menu.
      const ofPc = this.shared.filter((id) => !split.elsewhere.has(id));
      const first = ofPc.find((id) => !id.startsWith('w-')) ?? ofPc[0];
      this.pc = first === undefined ? null : [first, this.captured.track];
      this.pcClean = this.captured.clean;
    }
    this.turn.setWant(this.pc !== null, this.pcClean);
    const sends = this.sendsNow;
    this.own.set(split.elsewhere);
    this.sending.set(new Map(sends && this.pc ? [this.pc] : []));
    const played = new Map<string, MediaStreamTrack>();
    let friendPc: string | null = null;
    for (const [id, sound] of this.friends) {
      if (sound.clean === true) played.set(id, sound.track);
      // A PC has one sound: a page that sends it with every screen is heard once.
      else if (!sends && friendPc === null) played.set((friendPc = id), sound.track);
    }
    const now = performance.now();
    if (sends && !this.sends) this.sentAt = this.sentSince = now;
    this.sends = sends;
    if (friendPc !== this.friendPc) {
      this.gotAt = now;
      this.heardAt = -Infinity;
    }
    this.friendPc = friendPc;
    this.friend.set(played);
    if (friendPc === null) {
      this.silent = null;
      this.friend.duck(null);
    }
    if (friendPc === null && !sends) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.heard = false;
    } else {
      this.timer ??= setInterval(() => this.look(), LOOK_MS);
      this.look();
    }
  }

  /**
   * The friend's PC plays what their lobby plays, and this page plays most of that too. While it plays a voice
   * or a short sound, and for as long after as the way there and back takes, their PC's sound is low here.
   */
  private look(): void {
    const now = performance.now();
    if (now - this.pathAt >= PATH_EVERY_MS) {
      this.pathAt = now;
      void this.opts
        .path()
        .then((path) => {
          this.tailMs = echoTailMs(path);
          const bytes = { sent: path?.sentBytes ?? null, got: path?.gotBytes ?? null };
          const grows = (was: number | null, is: number | null): boolean | null => (was === null || is === null ? null : is > was);
          this.flows = { sent: grows(this.bytes.sent, bytes.sent), got: grows(this.bytes.got, bytes.got) };
          this.bytes = bytes;
        })
        .catch(() => {});
    }
    if (this.sends && this.sending.peak() > AUDIBLE) this.sentAt = now;
    if (this.friendPc !== null && this.friend.peak((id) => id === this.friendPc) > AUDIBLE) this.gotAt = this.heardAt = now;
    const heard = now - this.heardAt < QUIET_MS;
    if (heard !== this.heard) {
      this.heard = heard;
      // The friend's page is told, so that it can say whether its PC is heard here.
      this.opts.ready();
    }
    if (this.friendPc === null) return;
    const room = (this.opts.roomPlaying ?? roomPlaying)();
    if (room) this.source = room;
    this.silent = this.echo.cut(room !== null, this.tailMs, now) ? this.source : null;
    this.friend.duck(this.silent ? this.friendPc : null);
  }

  /** Whether this player hears that screen's sound from the lobby, and so can set how loud. */
  hears(whose: ScreenOwner, id: string): boolean {
    return (whose === 'local' ? this.own : this.friend).has(id);
  }

  /** What the friend is to hear of that screen of ours, and whether it is another computer's. */
  toSend(id: string): { sound: MediaStreamTrack; soundClean: boolean } | null {
    const clean = this.elsewhere.get(id);
    if (clean) return { sound: clean, soundClean: true };
    const ofPc = this.pc?.[0] === id ? this.sending.track(id) : null;
    return ofPc ? { sound: ofPc, soundClean: this.pcClean } : null;
  }

  /** Every frame: the speakers follow their screens. */
  follow(ours: (id: string) => SoundingScreen | null, friends: (id: string) => SoundingScreen | null): void {
    this.own.follow(ours);
    this.friend.follow(friends);
  }
}
