/**
 * Instances of a persona (docs/AGENT-LAYERS.md): what the page's own persona host
 * (minimalBridge/personas.ts) says and takes, on top of the `persona.*` frames.
 */
import type { PermissionChoice } from '../agentUi/permissionModes.ts';
import type { AgentOffer, AgentPick, BridgeMessage, Offers, PageMessage, Persona } from '../world/linkFrames.ts';

/** What a refreshed instance takes along from the one it replaces. */
export interface Bring {
  memory: boolean;
  history: boolean;
}

/**
 * The default persona every player has, which changes settings for them (minimalBridge/assistant/). It is
 * the owner's alone: never stored with the shared personas, lent or talked to by the other player.
 */
export const ASSISTANT_ID = 'player-assistant';

/** Which instance a `persona.start` asks for. Neither: the one put away last, or else a new one. */
export interface StartWish {
  /** The other player's person key, where it is started at their asking: the instance is theirs. */
  for?: string;
  /** A new one, whatever is put away. */
  fresh?: boolean;
  /** This one, which was put away. */
  instance?: string;
  /**
   * A successor of this one, made from the persona as it is now: it takes its name and place, and this one is
   * put away.
   */
  refresh?: string;
  bring?: Bring;
  /** Its owner spoke to an empty room and it comes by itself: what they said is its first request, not a greeting. */
  summoned?: true;
  /** The room brings `instance` back by itself, after a reload: nothing is asked or said; what stops it is noted on it. */
  quiet?: true;
  /** The friend asked, and everything of this player's that it uses is shared with them. */
  shared?: true;
  /**
   * Instances of its persona that stood in the room when the page was left and could not come back by themselves.
   * It stands in their place: it is one of them where it can be, and the others stay put away. Set by the host.
   */
  instead?: string[];
}

/**
 * Step 7 / persona protocol 2 extensions (`docs/AGENT-LAYERS.md` §8). Kept here, on top of the
 * `world/linkFrames.ts` types.
 */
export interface AgentOfferExt {
  efforts?: string[];
}

export interface AgentPickExt {
  effort?: string;
}

export interface PersonaV2Fields {
  color?: string;
}

export type AgentOfferV2 = AgentOffer & AgentOfferExt;
export type AgentPickV2 = AgentPick & AgentPickExt;
export type PersonaV2 = Omit<Persona, 'agent'> & { agent: AgentPickV2 } & PersonaV2Fields;
export type OffersV2 = Omit<Offers, 'agents'> & { agents: AgentOfferV2[] };

export interface ApprovalPromptExt {
  /** Whether the owner can choose a permission mode for it right in the approval window. */
  can_choose_mode?: true;
  /** The modes of the agent it runs on, to choose among there. */
  modes?: PermissionChoice[];
}

export interface ModeGrant {
  /** The permission mode the owner allowed for this persona + person, by the agent's id of it; without one it asks. */
  mode?: string;
}

/** One that was put away, to be brought back. */
export interface PutAway {
  instance: string;
  /** As it was spawned, which is what comes back. */
  persona: PersonaV2;
  name: string;
  /** What its conversation is about. */
  title: string;
  /** It was in the room when the page was left, and its process may still run. */
  live?: true;
  /** Why the room did not bring it back by itself. */
  why?: string;
}

/** The owner names one of their instances; empty takes the name back. */
export interface RenameFrame {
  type: 'persona.rename';
  instance: string;
  name: string;
}
/** Makes the conversations of no persona, which ran on `persona`'s offer, instances of it. */
export interface AdoptFrame {
  type: 'persona.adopt';
  persona: PersonaV2;
}

/** The notes one instance keeps, for its owner to read. */
export interface InstanceMemory {
  instance: string;
  name: string;
  notes: ReadonlyArray<{ name: string; about: string; text: string }>;
}

/** What a `persona.state` says besides: its presence is how the page knows of instances. */
export interface InstanceState {
  put_away?: PutAway[];
  /** The default assistant as it would be started now; absent while there is no agent for it. */
  assistant?: PersonaV2;
  /** The permission mode the owner allowed the Assistant, as it would be started now; without one it asks. */
  assistant_mode?: string;
  /** The permission modes of this player's agents, by offer, for the owner to choose among. */
  modes?: Record<string, PermissionChoice[]>;
  memories?: InstanceMemory[];
  /** The offers that conversations of no persona ran on, from before there were only personas. */
  plain?: string[];
}

/** On the question about moving another agent's body: whose "always" it would be. */
export interface MoveQuestion {
  moves?: 'persona' | 'guest';
}

/** On a grant for that, in "What I allowed". */
export interface MoveGrant {
  moves?: true;
}

export type StartFrame = Extract<PageMessage, { type: 'persona.start' }> & StartWish;
/** `mode`: the permission mode the owner chose for it in the approval window. */
export type AnswerFrame = Extract<PageMessage, { type: 'persona.answer' }> & { mode?: string };
/** Without `instance`, all of the persona's. */
export type StopFrame = Extract<PageMessage, { type: 'persona.stop' }> & { instance?: string };
export type StateMessage = Extract<BridgeMessage, { type: 'persona.state' }> & InstanceState;
/** The owner deletes a note of one of their instances. */
export interface ForgetFrame {
  type: 'persona.forget';
  instance: string;
  note: string;
}
/** The owner deletes one of their instances for good, with everything it gathered. */
export interface DeleteFrame {
  type: 'persona.delete';
  instance: string;
}
/** The owner deletes every instance and conversation: "Start from scratch". */
export interface ResetFrame {
  type: 'persona.reset';
}
/**
 * The owner chooses a permission mode on an existing persona grant: `mode` with `on`, and without `on`
 * that it asks again. For the Assistant with an empty `digest`, on what it is now: where it was not
 * allowed yet, the confirmation allows it too.
 */
export interface SetPermissionsFrame {
  type: 'persona.permissions';
  persona_id: string;
  digest: string;
  peer: string;
  on: boolean;
  /** The agent's id of the mode; without one, its `auto` mode. */
  mode?: string;
  /** The offer the persona runs on, whose modes these are; without it, that of the one in the room. */
  offer?: string;
}

/**
 * What the Assistant runs on from now on, chosen on its page: kept in this browser by the page's own host, which
 * alone is sent this. Its words are not in it: nobody but the page says what the Assistant is.
 */
export interface AssistantFrame {
  type: 'persona.assistant';
  agent: Omit<AgentPickV2, 'owner'>;
}

/** "Scout", "Scout 2": instances of one persona are told apart by their number. */
export const instanceName = (base: string, nth: number): string => (nth > 1 ? `${base} ${nth}` : base);

/**
 * Words for a persona that came from the friend's page; `instance` names the one they were spoken to, where
 * there are several. They are the friend's, unless `own`: this player pressed Send, on the friend's window.
 */
export interface SayFrame {
  type: 'persona.say';
  persona_id: string;
  text: string;
  instance?: string;
  own?: true;
}
