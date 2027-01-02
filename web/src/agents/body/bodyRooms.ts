import { roomNow } from '../../shared/roomNow.ts';
import type { BodyPlace, BodyPlaces } from './bodyPlaces.ts';

/**
 * Which room each agent is in (docs/ROOMS.md). It is the one where it was first seen, until it is called to
 * another: when the players leave, it stays, and has no puppet in the room they are in then.
 */
interface Stay {
  room: string;
  home: string | undefined;
  /** Where it stood when the players left. What has a `home` is also found by that, across a reload. */
  place?: BodyPlace;
}

/** An agent that is there, as `Talkable` in agentBodies.ts has it. */
interface Present {
  key: string;
  home?: string;
}

export class BodyRooms {
  private readonly stays = new Map<string, Stay>();
  /** Asked back by the player, and not there yet. */
  private readonly expected = new Set<string>();

  constructor(private readonly places: BodyPlaces) {}

  /** Once a look: who is there now. Those that have left are forgotten here, and known again by their `home`. */
  look(list: readonly Present[]): void {
    const here = new Set(list.map((t) => t.key));
    for (const key of this.stays.keys()) if (!here.has(key)) this.stays.delete(key);
    for (const { key, home } of list) {
      const had = this.stays.get(key);
      // A restarted bridge numbers its conversations anew: the key may be another's now.
      const same = had && (had.home === undefined || had.home === home) ? had : undefined;
      const kept = home === undefined ? undefined : this.places.roomOf?.(home);
      const room = this.expected.delete(key) ? roomNow() : (same?.room ?? kept ?? roomNow());
      this.stays.set(key, { ...same, room, home });
      if (home !== undefined && kept !== room) this.places.setRoom?.(home, room);
    }
  }

  /** One that was sent away is asked back: it comes into the players' room, and not into the one it was in. */
  expect(key: string): void {
    this.expected.add(key);
  }

  /** Whether it is in another room than the players. One that is not known is not. */
  isElsewhere(key: string): boolean {
    const stay = this.stays.get(key);
    return stay !== undefined && stay.room !== roomNow();
  }

  get anyElsewhere(): boolean {
    return [...this.stays.keys()].some((key) => this.isElsewhere(key));
  }

  /** It is in the players' room from now on, and stood nowhere there yet. */
  bring(key: string): void {
    const stay = this.stays.get(key);
    if (!stay) return;
    this.stays.set(key, { room: roomNow(), home: stay.home });
    if (stay.home !== undefined) this.places.setRoom?.(stay.home, roomNow());
  }

  /** It stays behind, standing there. */
  left(key: string, place: BodyPlace): void {
    const stay = this.stays.get(key);
    if (stay) stay.place = place;
  }

  placeOf(key: string): BodyPlace | undefined {
    return this.stays.get(key)?.place;
  }
}
