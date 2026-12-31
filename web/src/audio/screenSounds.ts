/**
 * Everything the room does with screens' sound, in one piece that is loaded when there is some: ours and the
 * friend's heard where the screens stand, and this PC's on its way to the friend.
 */
import { LobbyOutput } from './lobbyOutput.ts';
import { ScreenSound, type SoundingScreen } from './screenSound.ts';
import { ScreenSoundSend, splitScreenSound, type SoundOf } from './screenSoundSend.ts';

/** A forwarded screen's sound: its screen, its track, and where it is to be heard from. */
export type ForwardedSound = readonly [id: string, track: MediaStreamTrack, of: SoundOf];

/** A friend's screen's sound, and whether their page says it is free of ours. */
export interface FriendSound {
  track: MediaStreamTrack;
  clean?: boolean | undefined;
}

export class ScreenSounds {
  private readonly own: ScreenSound;
  private readonly friend: ScreenSound;
  private readonly sending: ScreenSoundSend;
  private readonly output: LobbyOutput;
  private elsewhere = new Map<string, MediaStreamTrack>();
  private ours: readonly ForwardedSound[] = [];
  private friendClean: boolean | undefined;

  constructor(
    context: () => Promise<AudioContext>,
    /** A track to send is there, or what it holds changed. */
    private readonly ready: () => void,
    talking: () => boolean,
    /** This page is the lobby's host. */
    host: () => boolean,
  ) {
    this.own = new ScreenSound(context);
    this.friend = new ScreenSound(context);
    this.sending = new ScreenSoundSend(context, ready, () => ({
      talking: talking(),
      friendPeak: this.friend.peak(),
      friendClean: this.friendClean,
      host: host(),
    }));
    this.output = new LobbyOutput(context, () => {
      this.apply();
      this.ready();
    });
  }

  set(ours: readonly ForwardedSound[], friends: ReadonlyMap<string, FriendSound>): void {
    this.ours = ours;
    const all = [...friends.values()];
    // The least that any of them says.
    this.friendClean = all.some((s) => s.clean === undefined) ? undefined : all.every((s) => s.clean === true);
    this.friend.set(new Map([...friends].map(([id, s]) => [id, s.track])));
    this.output.want(ours.flatMap(([, track, of]) => (of === 'room' ? [track] : [])));
    this.apply();
  }

  private apply(): void {
    const split = splitScreenSound(this.ours, this.output.separated);
    this.elsewhere = split.elsewhere;
    this.own.set(split.elsewhere);
    this.sending.set(split.ofThisPc);
  }

  /** What the friend is to hear of that screen of ours, and whether it is free of theirs. */
  toSend(id: string): { sound: MediaStreamTrack; soundClean: boolean } | null {
    const clean = this.elsewhere.get(id);
    if (clean) return { sound: clean, soundClean: true };
    const cut = this.sending.track(id);
    return cut ? { sound: cut, soundClean: false } : null;
  }

  /** Every frame: the speakers follow their screens. */
  follow(ours: (id: string) => SoundingScreen | null, friends: (id: string) => SoundingScreen | null): void {
    this.own.follow(ours);
    this.friend.follow(friends);
  }
}
