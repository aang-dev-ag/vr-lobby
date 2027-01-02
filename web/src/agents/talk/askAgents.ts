/**
 * The ways the player asks their agents something: push-to-talk, a line written on the page, and the picture of
 * what they see that goes with either. Each request says what it is about and where the player stands.
 */
import type * as THREE from 'three';
import type { PlayerVoice } from '../../audio/playerVoice.ts';
import { element } from '../../ui/dom.ts';
import type { BuiltWorld } from '../../world/builtWorld.ts';
import type { PlayersInRoom } from '../../world/playersInRoom.ts';
import type { RoomPuppets } from '../../world/puppets/roomPuppets.ts';
import type { OwnAgents } from '../ownAgents.ts';
import { createRequestPicture } from '../requestPicture.ts';
import { friendsListenerOf, heardOf } from './talkAim.ts';
import { createTalkControl, type TalkControlOptions } from './talkControl.ts';

/** What push-to-talk is given as the page has it. */
type FromPage = Pick<
  TalkControlOptions,
  | 'timed'
  | 'screens'
  | 'keyboard'
  | 'pointed'
  | 'isPanel'
  | 'roomField'
  | 'blurRoomField'
  | 'remoteField'
  | 'targetName'
  | 'say'
  | 'tellFriend'
  | 'gone'
  | 'listen'
  | 'cleanup'
>;

export interface AskAgentsDeps extends FromPage {
  agents: OwnAgents;
  roomPuppets: RoomPuppets;
  /** Calls the agent of this key over from another room, where it is in one. */
  bring(key: string): unknown;
  world: BuiltWorld;
  players: PlayersInRoom;
  stage: TalkControlOptions['scene'];
  voice: PlayerVoice;
  friendName(): string;
  /** Whether a puppet of the friend's hears this player (personas). */
  friendsListener: Parameters<typeof friendsListenerOf>[3];
  /** Left out of the player's pictures. The panels they read stay in: they may be what is meant. */
  hidden(): THREE.Object3D[];
}

export function createAskAgents(page: AskAgentsDeps) {
  const { agents, roomPuppets, world, players } = page;
  const status = element<HTMLSpanElement>('ai-talk-status');

  const requestPicture = createRequestPicture({
    on: () => agents.on,
    link: () => agents.link,
    say: (text) => page.say((status.textContent = text)),
    room: () => ({ lobbyScene: page.stage, world, puppets: roomPuppets.puppets, puppetView: roomPuppets.view }),
    hidden: () => [...page.hidden(), talk.group],
  });
  page.cleanup(() => requestPicture.drop());

  /** Sends what was written on the page, about what the player rested on before they went to type it. */
  function write(text: string, sinceMs: number): { about: string | null } | false {
    const id = world.pointedAt(sinceMs);
    page.bring(agents.talkKey() ?? '');
    const sent = requestPicture.send((pictures) => agents.link.sendRequest(text, { pictures, ...(agents.target ? { to: agents.target.id } : {}), ...aboutNow(id) }));
    return sent && { about: id };
  }

  /** What goes with a request: what it is about, and where the player stands. */
  function aboutNow(id: string | null) {
    const head = players.head();
    return {
      ...(id ? { pointing_at: id } : {}),
      head: { pos: head.pos as [number, number, number], rot: head.rot as [number, number, number, number] },
    };
  }

  /** Push-to-talk, and dictation into a text field. */
  const talk = createTalkControl({
    on: () => agents.on,
    link: () => agents.link,
    friends: () => friendsListenerOf(roomPuppets.talkChoice(), roomPuppets.puppets.shown(), page.friendName(), page.friendsListener),
    address: () => {
      // The puppet that is pointed at or faced, or else the agent that was talked to before.
      const choice = roomPuppets.talkChoice();
      const chosen = choice.kind === 'pointed' || choice.kind === 'faced' ? agents.talkTo(choice.key) : null;
      const key = chosen?.key ?? agents.talkKey();
      const heard = chosen ?? agents.talkable().find((t) => t.key === key);
      // Talking to one that stayed in another room calls it here.
      if (key !== null) page.bring(key);
      return {
        heard: heardOf(choice, chosen, heard?.name ?? page.targetName()),
        body: key === null ? null : (roomPuppets.bodies.bodyOf(key) ?? null),
        context: {
          ...(agents.target ? { to: agents.target.id } : {}),
          ...(heard?.convo !== undefined ? { convo: heard.convo } : {}),
          ...aboutNow(world.pointedAt(performance.now())),
        },
      };
    },
    selectConvo: agents.selectConvo,
    send: (text, context) => requestPicture.send((pictures) => agents.link.sendRequest(text, { ...context, source: 'voice', pictures })),
    facing: () => agents.pick === 'puppet',
    timed: page.timed,
    voice: page.voice.engine,
    micTrack: () => page.voice.track,
    ensureMic: page.voice.ensureMic,
    scene: page.stage,
    screens: page.screens,
    keyboard: page.keyboard,
    pointed: page.pointed,
    isPanel: page.isPanel,
    roomField: page.roomField,
    blurRoomField: page.blurRoomField,
    remoteField: page.remoteField,
    targetName: page.targetName,
    say: page.say,
    tellFriend: page.tellFriend,
    gone: page.gone,
    listen: page.listen,
    cleanup: page.cleanup,
    page: { button: element<HTMLButtonElement>('btn-ai-talk'), status, undo: element<HTMLButtonElement>('btn-ai-undo'), clear: element<HTMLButtonElement>('btn-ai-clear-field') },
  });

  return { requestPicture, talk, write };
}
