/**
 * Everything the room does with screens' sound, in one piece that is loaded when there is some: ours and the
 * friend's heard where the screens stand, and this PC's on its way to the friend.
 */
import { ScreenSound, type SoundingScreen } from './screenSound.ts';
import { ScreenSoundSend, splitScreenSound } from './screenSoundSend.ts';

/** A forwarded screen's sound: its screen, its track, and whether it is another computer's. */
export type ForwardedSound = readonly [id: string, track: MediaStreamTrack, here: boolean];

export class ScreenSounds {
  private readonly own: ScreenSound;
  private readonly friend: ScreenSound;
  private readonly sending: ScreenSoundSend;
  private elsewhere = new Map<string, MediaStreamTrack>();

  constructor(
    context: () => Promise<AudioContext>,
    /** A track to send is there. */
    ready: () => void,
    talking: () => boolean,
  ) {
    this.own = new ScreenSound(context);
    this.friend = new ScreenSound(context);
    this.sending = new ScreenSoundSend(context, ready, talking);
  }

  set(ours: readonly ForwardedSound[], friends: ReadonlyMap<string, MediaStreamTrack>): void {
    const split = splitScreenSound(ours);
    this.elsewhere = split.elsewhere;
    this.own.set(split.elsewhere);
    this.sending.set(split.ofThisPc);
    this.friend.set(friends);
  }

  /** What the friend is to hear of that screen of ours. */
  toSend(id: string): MediaStreamTrack | null {
    return this.elsewhere.get(id) ?? this.sending.track(id);
  }

  /** Every frame: the speakers follow their screens. */
  follow(ours: (id: string) => SoundingScreen | null, friends: (id: string) => SoundingScreen | null): void {
    this.own.follow(ours);
    this.friend.follow(friends);
  }
}
