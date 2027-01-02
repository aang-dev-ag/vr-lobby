/**
 * The pictures the player shows their agent. Share what I see takes one a moment after the button is pressed, so
 * that they can look away from their wrist; it is kept (pictureHistory.ts) and attached to the next thing
 * they type or say. One taken before can be attached again, and several at once.
 */
import type * as THREE from 'three';
import { formatClock } from '../audio/dictationHistory.ts';
import { CAPTURE_MAX_WIDTH } from '../scene/captureTypes.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { MenuState } from '../xr/menu/types.ts';
import type { PuppetView } from '../world/puppets/puppetView.ts';
import type { Puppets } from '../world/puppets/puppets.ts';
import type { AgentLink } from './agentLink.ts';
import { blobToBase64 } from '../world/base64.ts';
import type { Picture } from './linkFrames.ts';
import { PictureHistory } from './pictureHistory.ts';
import { takePhotos } from '../photos/channel.ts';
import { asOwnWords } from '../ui/guest.ts';
import type { WorldView } from '../world/worldView.ts';

export const COUNTDOWN_S = 3;
/** An attached picture that nothing was said about for this long is of something else by now; it stays kept. */
export const HOLD_MS = 120_000;
/** One request carries this many at most. */
export const MAX_ATTACHED = 4;

export interface RequestPictureOptions {
  /** Why no picture can be sent now, or null. */
  unavailable(): string | null;
  /** One request can carry several. */
  several(): boolean;
  take(): Promise<Picture>;
  /** A line for the player to read. */
  say(text: string): void;
  history: PictureHistory;
}

export class RequestPicture {
  private counting: number | null = null;
  /** Ids of the pictures that go with the next request, in the order they were attached. */
  private attached: string[] = [];
  private expiry: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Raised to drop a picture that is still being taken. */
  private serial = 0;
  private taking = false;

  constructor(private readonly opts: RequestPictureOptions) {
    takePhotos(({ mime, data_b64, from, note }) => {
      opts.history.add({ mime, data_b64 }, Date.now(), { from, ...(note ? { note } : {}), unseen: true });
      opts.say(`New photo from ${from}. Wrist menu, Clipboard, Pictures.`);
    });
  }

  /** The player opened it. */
  seen(id: string): void {
    this.opts.history.seen(id);
  }

  /** The button: takes a picture, or drops what is on its way or attached. */
  press(): void {
    if (this.counting !== null || this.taking || this.attached.length) {
      this.drop();
      this.opts.say('Picture dropped');
      return;
    }
    const why = this.opts.unavailable();
    if (why) return this.opts.say(why);
    this.count(COUNTDOWN_S);
  }

  /** Attaches a kept picture to the next request, or takes it off again. */
  attach(id: string): void {
    if (this.attached.includes(id)) return this.hold(this.attached.filter((a) => a !== id));
    const why = this.opts.unavailable();
    if (why) return this.opts.say(why);
    if (!this.opts.history.get(id)) return;
    if (this.attached.length && !this.opts.several()) return this.opts.say('Your lobby bridge takes one picture at a time. Update it to send more.');
    if (this.attached.length >= MAX_ATTACHED) return this.opts.say(`At most ${MAX_ATTACHED} pictures at a time`);
    this.hold([...this.attached, id]);
    this.opts.say('Picture attached. It goes with what you say next.');
  }

  /** Deletes a kept picture. */
  forget(id: string): void {
    if (this.attached.includes(id)) this.hold(this.attached.filter((a) => a !== id));
    this.opts.history.remove(id);
  }

  forgetAll(): void {
    this.hold([]);
    this.opts.history.clear();
  }

  /** What goes with the next request. */
  get pictures(): Picture[] {
    return this.attached.flatMap((id) => this.opts.history.get(id)?.picture ?? []);
  }

  /**
   * Sends a request with the attached pictures. They stay attached when the request did not go out, or
   * when no picture can go out now: the request then goes without.
   */
  send(request: (pictures: Picture[] | undefined) => boolean): boolean {
    const ids = this.opts.unavailable() ? [] : this.attached.slice(0, this.opts.several() ? MAX_ATTACHED : 1);
    const pictures = ids.flatMap((id) => this.opts.history.get(id)?.picture ?? []);
    // What goes out here is what the player typed or said themself, which the link is told (ui/guest.ts).
    const sent = asOwnWords(() => request(pictures.length ? pictures : undefined));
    if (sent) this.hold(this.attached.filter((id) => !ids.includes(id)));
    return sent;
  }

  /** What the wrist menu says of it. */
  menu(): Pick<MenuState, 'pictureLabel' | 'pictureStatus' | 'pictures'> {
    const [pictureLabel, pictureStatus] = this.button();
    const pictures = this.opts.history.entries.map(({ id, at, preview, from, note, unseen }) => ({
      id,
      at: formatClock(new Date(at)),
      image: preview,
      attached: this.attached.includes(id),
      ...(from ? { from } : {}),
      ...(note ? { note } : {}),
      ...(unseen ? { unseen } : {}),
    }));
    return { pictureLabel, pictureStatus, pictures };
  }

  /** Lets go of what is on its way or attached; the kept pictures stay. */
  drop(): void {
    this.serial++;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = this.counting = null;
    this.taking = false;
    this.hold([]);
  }

  private button(): [string, string] {
    if (this.counting !== null) return [`Picture in ${this.counting}…`, 'Look at what you mean'];
    if (this.taking) return ['Taking picture…', ''];
    const n = this.attached.length;
    if (n === 1) return ['Drop picture', 'Picture goes with what you say next'];
    if (n > 1) return ['Drop pictures', `${n} pictures go with what you say next`];
    return ['Share what I see', 'Takes a picture of your view'];
  }

  private hold(ids: string[]): void {
    if (this.expiry !== null) clearTimeout(this.expiry);
    this.attached = ids;
    this.expiry = ids.length
      ? setTimeout(() => {
          this.hold([]);
          this.opts.say('Picture dropped: nothing was said about it');
        }, HOLD_MS)
      : null;
  }

  private count(left: number): void {
    if (left > 0) {
      this.counting = left;
      this.opts.say(`Picture in ${left}: look at what you mean`);
      this.timer = setTimeout(() => this.count(left - 1), 1000);
      return;
    }
    this.counting = this.timer = null;
    this.taking = true;
    const serial = this.serial;
    this.opts.take().then(
      (picture) => {
        // Taken is taken: it is kept even when it was dropped meanwhile.
        const id = this.opts.history.add(picture);
        if (serial !== this.serial) return;
        this.taking = false;
        this.hold([id]);
        this.opts.say('Picture attached. It goes with what you say next.');
      },
      (err: unknown) => {
        if (serial !== this.serial) return;
        this.taking = false;
        this.opts.say(`No picture: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  }
}

/** What the wrist menu's presses do; `of` is read late, the button being made after the menu. */
export function pictureActions(of: () => RequestPicture) {
  return {
    agent_picture: () => of().press(),
    picture_attach: (id: string) => of().attach(id),
    picture_delete: (id: string) => of().forget(id),
    picture_seen: (id: string) => of().seen(id),
    picture_clear: () => of().forgetAll(),
  };
}

/** The button as the lobby has it. All of it is read late: the link and the room are made after the button. */
export function createRequestPicture(lobby: {
  on(): boolean;
  link(): Pick<AgentLink, 'state' | 'canSendPictures' | 'canSendSeveralPictures'>;
  say(text: string): void;
  room(): {
    lobbyScene: Pick<LobbyScene, 'captureRoom'>;
    world: { view: Pick<WorldView, 'update'> };
    puppets: Pick<Puppets, 'shown'>;
    puppetView: Pick<PuppetView, 'update'>;
  };
  /** Left out of the picture, as the wrist menu is. */
  hidden(): THREE.Object3D[];
}): RequestPicture {
  return new RequestPicture({
    history: new PictureHistory(),
    several: () => lobby.link().canSendSeveralPictures,
    unavailable: () => {
      if (!lobby.on()) return 'Personas are off. Turn them on under All settings, Personas.';
      if (lobby.link().state !== 'connected') return 'No picture: the lobby bridge is not connected.';
      if (!lobby.link().canSendPictures) return 'No picture: your lobby bridge is too old to send one. Update it.';
      return null;
    },
    take: async () => {
      const { lobbyScene, world, puppets, puppetView } = lobby.room();
      const shot = await lobbyScene.captureRoom({
        view: 'player',
        width: CAPTURE_MAX_WIDTH,
        noMenu: true,
        hide: lobby.hidden(),
        faceLabels: (eye) => {
          world.view.update(0, eye);
          puppetView.update(puppets.shown(), eye, performance.now());
        },
      });
      return { mime: 'image/jpeg', data_b64: await blobToBase64(shot.jpeg) };
    },
    say: (text) => lobby.say(text),
  });
}
