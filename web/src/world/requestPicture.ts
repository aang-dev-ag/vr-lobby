/**
 * The picture the player shows their agent: taken a moment after the button is pressed, so that they
 * can look away from their wrist, and held until it goes with the next thing they type or say.
 */
import type * as THREE from 'three';
import { CAPTURE_MAX_WIDTH } from '../scene/captureTypes.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { ActorView } from './actorView.ts';
import type { Actors } from './actors.ts';
import type { AgentLink } from './agentLink.ts';
import { blobToBase64 } from './base64.ts';
import type { Picture } from './bridgeV2.ts';
import type { WorldView } from './worldView.ts';

export const COUNTDOWN_S = 3;
/** A picture that nothing was said about for this long is of something else by now. */
export const HOLD_MS = 120_000;

export interface RequestPictureOptions {
  /** Why no picture can be sent now, or null. */
  unavailable(): string | null;
  take(): Promise<Picture>;
  /** A line for the player to read. */
  say(text: string): void;
}

export class RequestPicture {
  private counting: number | null = null;
  private held: { picture: Picture; timer: ReturnType<typeof setTimeout> } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Raised to drop a picture that is still being taken. */
  private serial = 0;
  private taking = false;

  constructor(private readonly opts: RequestPictureOptions) {}

  /** The button: takes a picture, or drops the one that is on its way or held. */
  press(): void {
    if (this.counting !== null || this.taking || this.held) {
      this.drop();
      this.opts.say('Picture dropped');
      return;
    }
    const why = this.opts.unavailable();
    if (why) return this.opts.say(why);
    this.count(COUNTDOWN_S);
  }

  /** The held picture, if there is one. */
  get picture(): Picture | undefined {
    return this.held?.picture;
  }

  /**
   * Sends a request with the held picture. It stays held when the request did not go out, or when no
   * picture can go out now: the request then goes without.
   */
  send(request: (picture: Picture | undefined) => boolean): boolean {
    const picture = this.opts.unavailable() ? undefined : this.picture;
    const sent = request(picture);
    if (sent && picture && this.held?.picture === picture) this.drop();
    return sent;
  }

  /** What the button says. */
  menu(): { label: string; status: string } {
    if (this.counting !== null) return { label: `Picture in ${this.counting}…`, status: 'Look at what you mean' };
    if (this.taking) return { label: 'Taking picture…', status: '' };
    if (this.held) return { label: 'Drop picture', status: 'Picture goes with what you say next' };
    return { label: 'Show agent', status: 'Takes a picture of your view' };
  }

  drop(): void {
    this.serial++;
    if (this.timer !== null) clearTimeout(this.timer);
    if (this.held) clearTimeout(this.held.timer);
    this.timer = this.held = this.counting = null;
    this.taking = false;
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
        if (serial !== this.serial) return;
        this.taking = false;
        const timer = setTimeout(() => {
          this.drop();
          this.opts.say('Picture dropped: nothing was said about it');
        }, HOLD_MS);
        this.held = { picture, timer };
        this.opts.say('Picture taken. Now talk to your agent about it');
      },
      (err: unknown) => {
        if (serial !== this.serial) return;
        this.taking = false;
        this.opts.say(`No picture: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
  }
}

/** The button as the lobby has it. All of it is read late: the link and the room are made after the button. */
export function createRequestPicture(lobby: {
  on(): boolean;
  link(): Pick<AgentLink, 'state' | 'canSendPictures'>;
  say(text: string): void;
  room(): {
    lobbyScene: Pick<LobbyScene, 'captureRoom'>;
    world: { view: Pick<WorldView, 'update'> };
    actors: Pick<Actors, 'shown'>;
    actorView: Pick<ActorView, 'update'>;
  };
  /** Left out of the picture, as the shared screens and the wrist menu are. */
  hidden(): THREE.Object3D[];
}): RequestPicture {
  return new RequestPicture({
    unavailable: () => {
      if (!lobby.on()) return 'Your AI agent is off. Turn it on under "AI Agent" on the page to show it things.';
      if (lobby.link().state !== 'connected') return 'No picture: the lobby bridge is not connected.';
      if (!lobby.link().canSendPictures) return 'No picture: your lobby bridge is too old to send one. Update it.';
      return null;
    },
    take: async () => {
      const { lobbyScene, world, actors, actorView } = lobby.room();
      const shot = await lobbyScene.captureRoom({
        view: 'player',
        width: CAPTURE_MAX_WIDTH,
        noMenu: true,
        hide: lobby.hidden(),
        faceLabels: (eye) => {
          world.view.update(0, eye);
          actorView.update(actors.shown(), eye, performance.now());
        },
      });
      return { mime: 'image/jpeg', data_b64: await blobToBase64(shot.jpeg) };
    },
    say: (text) => lobby.say(text),
  });
}
