/**
 * The player's own agents, through the bridge on their computer: the link to it, whether it is on, its pairing, and
 * which of the agents the player talks to. Not the Windows helper (screen/pcHelper.ts). What the page shows of it is
 * in agentsDrawer.ts, and the agents' bodies in the room are in roomPuppets.ts.
 */
import { browserKeys } from '../store/kept.ts';
import { readStored, writeStored } from '../storedSettings.ts';
import { frontOf, talkKeyOf, talkables, type Talkable } from './body/agentBodies.ts';
import type { AgentRef, AgentSessions } from './agentChat.ts';
import {
  isCurrentPairing,
  loadAgentPairing,
  saveAgentPairing,
  type AgentLink,
  type AgentLinkOptions,
  type AgentLinkState,
  type AgentPairing,
} from './agentLink.ts';
import { createBridgeLink } from './bridgeLink.ts';
import { readTalkPick, type TalkPick } from './talk/talkAim.ts';

/** The player turned their agents on. The pairing itself is kept by agentLink.ts. */
const ON_KEY = 'vr-lobby.ai.on';
/** `list`: the talk control is for the agent chosen on the wrist, not for the puppet that is faced (talkAim.ts). */
const TALK_PICK_KEY = 'vr-lobby.talkPick';

export interface OwnAgentsHandoff {
  on: boolean;
  pairing: AgentPairing | null;
  target?: AgentRef | null;
}

type Answered = 'onAgents' | 'onSessions' | 'onChat' | 'onStatus';

export interface OwnAgentsDeps {
  /** Everything else the link asks of the page. Asked for each time a link is made, in the world of that moment. */
  linkOptions: () => Omit<AgentLinkOptions, Answered>;
  /** About to connect: get ready what an agent may ask for first. */
  connecting: () => void;
  /** Before anything else is done about it. `sessions` and `status` also come from a link that is being closed. */
  status: (state: AgentLinkState) => void;
  sessions: (all: AgentSessions | null) => void;
  /** What was said and not sent yet will not be: why. */
  abandon: (text: string) => void;
  /** Whether the agents are on, or the link's state, changed. */
  changed: () => void;
  /** Another agent is talked to. */
  targetChanged: () => void;
  sessionsChanged: () => void;
  chatChanged: () => void;
}

export type OwnAgents = ReturnType<typeof createOwnAgents>;

export function createOwnAgents(deps: OwnAgentsDeps, handed: OwnAgentsHandoff | null) {
  // A pairing whose address is not the one pages use now is of no use.
  let pairing = handed?.pairing && isCurrentPairing(handed.pairing) ? handed.pairing : loadAgentPairing(browserKeys);
  let on = handed?.on ?? readStored(ON_KEY) === '1';
  /** Another tab took the bridge over; it says so only by closing the connection. */
  let replaced = false;
  /** The link is being closed from here, for good or to make another. */
  let closing = false;
  /** The one agent the player talks to; null for whichever agent asks first. The name is for when it has left. */
  let target: AgentRef | null = handed?.target ?? null;
  /** How the talk button finds whom it is for: by the puppet that is faced, or from the wrist's list. */
  let pick: TalkPick = readTalkPick(readStored(TALK_PICK_KEY));
  /** Made by `open`, once all that its agents can ask for is there. */
  let link!: AgentLink;

  const talkable = (): Talkable[] => talkables(link.agentList, link.sessions, link.hostedAgent?.status);
  /** The conversation the player talks to: the one whose window says so. */
  const frontKey = (): string => frontOf(link.sessions);

  function statusChanged(state: AgentLinkState): void {
    deps.status(state);
    if (closing) return;
    if (state === 'off' && on) {
      // Stays on for the next visit: that is what the player chose, here or in the other tab.
      on = false;
      replaced = true;
      deps.abandon('Personas are running in your other tab, so what you said here was not sent.');
    }
    deps.changed();
  }

  /** Connects or disconnects to match what the player wants. */
  function sync(): void {
    if (on && pairing) {
      deps.connecting();
      link.connect(pairing.url, pairing.token);
    } else link.disconnect();
    deps.changed();
  }

  function setTarget(next: AgentRef | null): void {
    target = next;
    deps.targetChanged();
  }

  function selectConvo(key: string): void {
    if (key && key !== link.sessions?.front) link.frontConvo(key);
  }

  /** Makes this one the agent that is talked to, as choosing it from the list or pressing its window does. */
  function talkTo(key: string): Talkable | null {
    const chosen = talkable().find((t) => t.key === key);
    if (chosen && (chosen.to ? target?.id !== chosen.to.id : target !== null)) setTarget(chosen.to ?? null);
    if (chosen?.convo !== undefined) selectConvo(chosen.convo);
    return chosen ?? null;
  }

  return {
    get link() {
      return link;
    },
    get on() {
      return on;
    },
    get pairing() {
      return pairing;
    },
    get replaced() {
      return replaced;
    },
    get target() {
      return target;
    },
    get pick() {
      return pick;
    },
    setPick(next: TalkPick): void {
      pick = next;
      writeStored(TALK_PICK_KEY, next);
    },
    talkable,
    frontKey,
    sync,
    setTarget,

    open(): void {
      link = createBridgeLink({
        ...deps.linkOptions(),
        onAgents: deps.changed,
        onSessions: (all) => {
          deps.sessions(all);
          deps.targetChanged();
          deps.sessionsChanged();
          deps.chatChanged();
        },
        onChat: deps.chatChanged,
        onStatus: statusChanged,
      });
    },
    close(): void {
      closing = true;
      link.dispose();
      closing = false;
    },

    setOn(next: boolean): void {
      on = next;
      replaced = false;
      writeStored(ON_KEY, next ? '1' : '0');
      if (!next) deps.abandon('Personas are off, so what you said was not sent.');
      sync();
    },
    setPairing(next: AgentPairing): void {
      pairing = next;
      saveAgentPairing(browserKeys, next);
      if (on) sync();
      else deps.changed();
    },

    /** A chosen agent that has left gives way to "any agent", without a word: most often it is one not back yet. */
    checkTarget(): void {
      if (!target || link.state !== 'connected') return;
      const still = link.agentList.find((agent) => agent.id === target?.id);
      target = still ? { id: still.id, name: still.name } : null;
    },
    /** The agent that gets what is said next without a new choice: the `Talkable` key, or null for whichever asks first. */
    talkKey: (): string | null => talkKeyOf(target?.id, frontKey(), talkable()),
    talkTo,
    selectConvo,

    handOver: (): OwnAgentsHandoff => ({ on, pairing, target }),
  };
}
