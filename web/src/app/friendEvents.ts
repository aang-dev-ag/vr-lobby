/**
 * What the friend's page does, told to the features it is about: it arrived, it left, it says something. The order
 * matters where one feature knows a message before the next would misread it.
 */
import { playEarcon } from '../audio/earcon.ts';
import type { createPlayerVoice } from '../audio/playerVoice.ts';
import type { createSharedChats } from '../agents/chat/sharedChats.ts';
import type { createOwnerQuestions } from '../approval/ownerQuestions.ts';
import type { createGames } from '../games/games.ts';
import type { Plugins } from '../plugins/door.ts';
import type { createRoomPlacements } from '../place/room.ts';
import type { ControlMessage } from '../protocol/controlMessages.ts';
import type { createBackdropChoice } from '../scene/backdropChoice.ts';
import type { Fireworks } from '../scene/fireworks/door.ts';
import type { createLocalScreenControls } from '../screen/localScreenControls.ts';
import type { createScreenLimits } from '../screen/screenLimits.ts';
import type { createScreenLink } from '../screen/screenLink.ts';
import type { BuiltWorld } from '../world/builtWorld.ts';
import type { RoomPuppets } from '../world/puppets/roomPuppets.ts';
import type { createRuleSets } from '../world/rules/ruleSets.ts';
import type { Session } from './feature.ts';
import type { PlayerAvatars } from './playerAvatars.ts';

export interface FriendEventsDeps {
  session: Session;
  avatars: PlayerAvatars;
  backdrop: ReturnType<typeof createBackdropChoice>;
  fireworks: Fireworks;
  games: ReturnType<typeof createGames>;
  keeping: BuiltWorld['keeping'];
  personas: ReturnType<typeof createOwnerQuestions>['personas'];
  plugins: Plugins;
  room: Pick<ReturnType<typeof createRoomPlacements>, 'receive'>;
  roomPuppets: RoomPuppets;
  ruleSets: ReturnType<typeof createRuleSets>;
  screenControls: ReturnType<typeof createLocalScreenControls>;
  screenLimits: ReturnType<typeof createScreenLimits>;
  screenLink: ReturnType<typeof createScreenLink>;
  sharedChats: ReturnType<typeof createSharedChats>;
  voice: ReturnType<typeof createPlayerVoice>;
  world: BuiltWorld;
  /** None of the friend's screens is here any more. */
  screensGone(): void;
}

export function createFriendEvents(page: FriendEventsDeps) {
  const { session, avatars, backdrop, fireworks, games, keeping, personas, plugins, room, roomPuppets, ruleSets, screenControls, screenLimits, screenLink, sharedChats, voice, world } = page;

  /** The friend's page can hear this one: bring it up to date with how things stand here. */
  function arrived(chatTrace = false): void {
    personas.peerArrived();
    sharedChats.peerArrived(chatTrace);
    keeping.peerArrived();
    plugins.part?.host.peerArrived();
    screenLimits.send();
    backdrop.peerArrived();
    // A friend who comes in during the show sees the rest of it, from the same moment.
    fireworks.greet();
    voice.peerArrived();
    games.peerArrived();
  }

  /** The connection is about to be closed. */
  function leaving(): void {
    sharedChats.peerLeft();
    roomPuppets.puppets.peerClosed();
    roomPuppets.voices.share.peerClosed();
    personas.peerLeft();
    screenLink.peerLeft();
    keeping.peerLeft();
    plugins.part?.host.peerLeft();
  }

  /** `ended`: the lobby is closed too, and not only the connection with this friend. */
  function left(ended: boolean): void {
    avatars.peerLeft();
    voice.peerLeft();
    page.screensGone();
    if (ended) world.forgetFriend();
    games.peerLeft();
    screenControls.refreshControl();
  }

  function control(msg: ControlMessage): void {
    if (screenLink.receive(msg) || voice.receive(msg) || games.receive(msg) || sharedChats.receive(msg)) return;
    switch (msg.type) {
      case 'persona':
        personas.receive(msg);
        break;
      case 'sync':
        keeping.receive(msg);
        break;
      case 'plugin':
        plugins.part?.host.receive(msg);
        break;
      case 'layout_change':
        // Seats can no longer be changed. A build from before still can: it is put back.
        if (msg.layout !== 'co-watch') session.send({ type: 'layout_change', layout: 'co-watch' });
        break;
      case 'placement':
        room.receive(msg.items);
        break;
      case 'backdrop_change':
        backdrop.show(msg.backdrop);
        break;
      case 'fireworks':
        fireworks.receive(msg.on, msg.at_ms);
        break;
    }
  }

  /** What the friend's page says of the built things, in the order of who knows it. */
  function said(msg: unknown): void {
    if (ruleSets.rooms.handleMessage(msg) || roomPuppets.puppets.handleMessage(msg) || roomPuppets.voices.share.handleMessage(msg)) return;
    const { type, on } = (msg ?? {}) as { type?: unknown; on?: unknown };
    if (type === 'world_talk') {
      // The friend began or stopped speaking to their agent: their chime, from where their voice
      // comes from. Before their voice is here it has no place, and plays a little softer.
      const out = voice.engine.peerOutput(voice.friendId);
      if (typeof on === 'boolean') playEarcon(voice.engine.audioContext, on ? 'start' : 'stop', out, out ? 1 : 0.6);
      return;
    }
    if (world.media.assets.handleMessage(msg) || ruleSets.host.handleMessage(msg) || ruleSets.friends.handleMessage(msg)) return;
    world.store.handleMessage(msg);
    // A friend who is new, or back, hears of every body again.
    if (type === 'world_hello') {
      roomPuppets.puppets.peerJoined();
      roomPuppets.voices.share.peerJoined();
    }
  }

  return { arrived, leaving, left, control, said };
}
