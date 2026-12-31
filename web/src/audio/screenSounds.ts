/**
 * Everything the room does with screens' sound, in one piece that is loaded when there is some: ours and the
 * friend's heard where the screens stand, this PC's on its way to the friend, and whose PC is the one heard
 * (audio/pcSound.ts).
 */
import { echoDuck, echoTailMs, LOOK_MS, PcSoundTurn, pcSoundLine, TAIL_MS, type AtStore, type EchoPath } from './pcSound.ts';
import type { PcSoundClaim } from '../protocol/packets.ts';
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

/** Another computer's screen counts as sounding above this peak: it is then in the friend's capture too. */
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
  /** For tests. */
  store?: AtStore;
  roomPlaying?: () => boolean;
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
  private ours: readonly ForwardedSound[] = [];
  private friends: ReadonlyMap<string, FriendSound> = new Map();
  /** Our screens the friend sees, in order. */
  private shared: readonly string[] = [];
  /** The friend's screen whose sound is their PC's and is played here; null while this PC is the one heard. */
  private friendPc: string | null = null;
  /** The friend's PC sound is silent now, because the room sounds. */
  private silent = false;
  private tailMs = TAIL_MS;
  private pathAt = -Infinity;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly opts: ScreenSoundsOptions) {
    this.turn = new PcSoundTurn(opts.store);
    this.own = new ScreenSound(opts.context, (id) => soundLevels.gain(screenSoundKey('local', id)));
    this.friend = new ScreenSound(opts.context, (id) => soundLevels.gain(screenSoundKey('remote', id)));
    this.sending = new ScreenSoundSend(opts.context, opts.ready, () => !this.turn.friendAgrees && opts.talking());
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
    const before = this.turn.holds(this.opts.host());
    this.turn.hear(theirs);
    this.apply();
    if (before !== this.turn.holds(this.opts.host())) this.opts.ready();
  }

  /** The player chose that this PC is the one heard. */
  take(): void {
    this.turn.take();
    this.apply();
    this.opts.ready();
  }

  /** What the friend is told of this PC's sound. */
  get claim(): PcSoundClaim {
    return this.turn.claim;
  }

  /** The menu's line on whose PC is heard, and whether "Take" does anything; null where no PC's sound is about. */
  get pcSound(): { line: string; take: boolean } | null {
    const friendSends = [...this.friends.values()].some((s) => s.clean !== true);
    const of = this.turn.of(this.opts.host(), friendSends);
    return of === 'none' && !this.claim.want ? null : pcSoundLine(of, this.claim.want, this.silent);
  }

  /**
   * Either this PC's sound is sent or the friend's is played, never both: with that, sound cannot go round
   * between the two PCs, whatever the friend's page does.
   */
  private apply(): void {
    const split = splitScreenSound(this.ours, this.shared);
    this.elsewhere = split.elsewhere;
    this.pc = split.ofThisPc;
    this.turn.setWant(this.pc !== null);
    const holds = this.turn.holds(this.opts.host());
    this.own.set(split.elsewhere);
    this.sending.set(new Map(holds && this.pc ? [this.pc] : []));
    const played = new Map<string, MediaStreamTrack>();
    let friendPc: string | null = null;
    for (const [id, sound] of this.friends) {
      if (sound.clean === true) played.set(id, sound.track);
      // A PC has one sound: a page that sends it with every screen is heard once.
      else if (!holds && friendPc === null) played.set((friendPc = id), sound.track);
    }
    this.friendPc = friendPc;
    this.friend.set(played);
    if (friendPc === null) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.silent = false;
      this.friend.duck(null);
    } else {
      this.timer ??= setInterval(() => this.look(), LOOK_MS);
      this.look();
    }
  }

  /**
   * The friend's PC plays what their lobby plays, and this page plays most of that too. While it does, and for
   * as long after as the way there and back takes, their PC's sound is silent here: it is not heard twice.
   */
  private look(): void {
    const now = performance.now();
    if (now - this.pathAt >= PATH_EVERY_MS) {
      this.pathAt = now;
      void this.opts
        .path()
        .then((path) => (this.tailMs = echoTailMs(path)))
        .catch(() => {});
    }
    const room =
      (this.opts.roomPlaying ?? roomPlaying)() ||
      // Another computer's screen that both lobbies play: ours that the friend sees, and theirs.
      this.own.peak((id) => this.shared.includes(id)) > AUDIBLE ||
      this.friend.peak((id) => id !== this.friendPc) > AUDIBLE;
    this.silent = this.echo.cut(room, this.tailMs, now);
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
    return ofPc ? { sound: ofPc, soundClean: false } : null;
  }

  /** Every frame: the speakers follow their screens. */
  follow(ours: (id: string) => SoundingScreen | null, friends: (id: string) => SoundingScreen | null): void {
    this.own.follow(ours);
    this.friend.follow(friends);
  }
}
