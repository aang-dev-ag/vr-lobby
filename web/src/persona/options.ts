/** What the page lends the personas (controller.ts and the modules it is made of). */
import type * as THREE from 'three';
import type { Named } from '../services/store.ts';
import type { TalkStream } from '../agents/talk/agentTalk.ts';
import type { PageMessage } from '../agents/linkFrames.ts';
import type { FieldInput } from './field.ts';
import type { PersonKey } from './identity.ts';
import type { Line } from './paced.ts';
import type { PersonaChunk } from './peer.ts';
import type { Storage } from './store.ts';
import type { ThreadPuppets } from './threadPuppets.ts';

export interface InstanceWindowControls {
  openChat(convo: string): void;
  isChatOpen(convo: string): boolean;
  callHere(convo: string): void;
  stop(convo: string): void;
  resume(convo: string): void;
  isPaused(convo: string): boolean;
  hasPanel(convo: string): boolean;
  togglePanel(convo: string): void;
}

export interface PersonaOptions {
  /** Live conversation, puppet and panel controls for running instances. */
  windows?: () => InstanceWindowControls;
  /** The puppet in the room that is the body of this conversation. */
  bodyOf?: (convo: string) => string | undefined;
  /** The puppets of this player's agents that are no personas, which the friend speaks to as well. */
  threads?: ThreadPuppets;
  /** The own bridge, writing down speech; null when it cannot. */
  listen?: (stt?: string) => TalkStream | null;
  /** This player's speech to text that the friend may use. */
  stt?: () => Named[];
  scene: THREE.Scene;
  head: () => { pos: THREE.Vector3; forward: THREE.Vector3 };
  key: Promise<PersonKey>;
  storage: Storage | null;
  field: FieldInput;
  /** Sends a control message to the other player. */
  sendPeer: (chunk: PersonaChunk) => void;
  /** The queue sendPeer goes into, so that what is large does not fill it. */
  peerLine?: Line;
  fingerprints: () => string[];
  /** The other player's name as the lobby knows it. */
  friendName: () => string;
  /** To the own bridge; false when it is not connected or does not know personas. */
  sendBridge: (frame: PageMessage) => boolean;
  /** Words for this player: a caption, also in VR. */
  say: (text: string) => void;
  /** What a persona of the friend's says: over its puppet, `body`, where it has one here. `named` says who it is from. */
  friendAgentSays: (body: string | undefined, text: string, named: string) => void;
  /** The approval question came up, or went: the page asks one question of its player at a time. */
  onQuestion?: (up: boolean) => void;
  /** Opens the Voice recorder window. */
  recordVoice?: () => void;
  now?: () => number;
}
