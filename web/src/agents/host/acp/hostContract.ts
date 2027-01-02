/**
 * What the hosted agent's host (slots.ts) is made with, and what the rest of the page may ask of it. Those that only
 * talk to it need this file and not how it works.
 */
import type { PermissionChoice } from '../../../agentUi/permissionModes.ts';
import type { AgentConfigSelector } from '../../../agentUi/types.ts';
import type { AcpCallbacks, AcpHost, MinimalStorage, MinimalTransport } from '../../../minimalBridge/contracts.ts';
import type { McpIngressManifest } from '../../../minimalBridge/wire.ts';
import type { Bring, PutAway, StartWish } from '../../../persona/instances.ts';
import type { PlayerSide } from '../../../ui/guest.ts';
import type { AgentRef, SessionState } from '../../agentChat.ts';
import type { Mover } from '../moveGate.ts';
import type { PromptAbout } from './prompts.ts';
import type { AcpRecord } from './records.ts';
import type { PastLine, Timeouts } from './session.ts';
import type { PersonaTalk } from './slot.ts';
import type { Forgotten } from './slotLifecycle.ts';

export interface AcpHostOptions {
  transport: MinimalTransport;
  storage: MinimalStorage;
  callbacks: AcpCallbacks;
  /** What was said in a conversation before it was opened again, told once. */
  onPast?: (convo: string, lines: PastLine[]) => void;
  /** The whole answer of a turn, however it ended: `onSay` has only the start of one worth saying. */
  onAnswer?: (convo: string, answer: { text: string; stop: string; agent: AgentRef }) => void;
  /** What an agent writes to the players, as it comes: no thoughts. `again`: all it wrote in the turn before a reload. */
  onReplyPiece?: (convo: string, piece: string, agent: AgentRef, again?: true) => void;
  /** A turn of a conversation began or ended. */
  onTurn?: (convo: string, phase: 'begin' | 'end', player?: PlayerSide) => void;
  /** What an agent that was stopped by a player's words still has open, besides what it was asked. */
  stillOpen?: (convo: string) => string[];
  timeouts?: Partial<Timeouts>;
  /** A conversation in the background gives up its process after so long without a turn; 0: never. */
  idleParkMs?: number;
  /** For agents on several bridges (federatedTransport.ts); without it, the transport's own ingress. */
  mcpIngressFor?: (source: string) => McpIngressManifest | undefined;
  /** The agents there are may have changed while the connection stayed. */
  onManifest?: (listener: () => void) => () => void;
  /** Every conversation is of a persona: none is made that is not (docs/AGENT-LAYERS.md). */
  personasOnly?: boolean;
  /** An agent of a bridge that was taken away. */
  retired?: (source: string) => boolean;
  /** What an instance is told before its first request, besides what it is told anyway. */
  about?: (convo: string) => string;
  /** `to` takes the place of `from`, before it starts: what the player chose to bring along goes over now. */
  onSuccessor?: (from: string, to: string, name: string, bring: Bring) => void;
  /** Reports discovered models and efforts for an agent source (docs/AGENT-LAYERS.md §8, step 7). */
  onCatalog?: (source: string, options: { models: string[]; efforts: string[] }) => void;
}

export interface MinimalAcpHost extends AcpHost {
  /** The conversation whose agent has the MCP sessions of this `?tag=`. */
  convoOfMcpTag(tag: string): string | null;
  prompt(text: string, about?: PromptAbout): boolean;
  /** After a reload: resolves when the one that had the front is there again; null when none is waited for. */
  readonly returning: Promise<void> | null;
  /** Who a conversation is heard as; null when it is not open. */
  agentOf(convo: string): AgentRef | null;
  /** What it is doing; nothing where the conversation is not open. */
  stateOfConvo(convo: string): SessionState | undefined;
  /** Whether any agent here is to run in a mode that does not ask about everything (Bridge, Configure). */
  readonly anyUnasked: boolean;
  /** The permission modes to choose among for an agent, and the one chosen; null for one that is not here. */
  permissionsOf(source: string): AgentConfigSelector | null;
  /** What they do, in words, for a picker (agentUi/permissionModes.ts). */
  modesOf(source: string): PermissionChoice[];
  /**
   * The owner chooses the permission mode `mode` for every conversation of an agent. One that does not ask
   * about everything goes on only when they confirm it on the window of the agent in front; false when it
   * is not among the agent's modes, or there is no window to confirm it on.
   */
  choosePermission(source: string, mode: string): boolean;
  /** What waits for an agent's turn to end, in words for the menu; '' when nothing does. */
  readonly waitingNote: string;
  /** What decides the mode of an agent may have changed (an approval of a persona): those that run follow. */
  syncModes(): void;
  /** Which instance a conversation is, as the gate for moving others' bodies asks about it (moveGate.ts). */
  instanceOf(convo: string): Omit<Mover, 'guest'> | null;
  busy(convo: string): boolean;
  /** Stops the turn of one conversation, without pausing it. */
  cancelConvo(convo: string): void;
  /** Stands up an instance of a persona, with the agent `source`. Rejects when it cannot run. */
  openPersona(source: string, talk: PersonaTalk, front: boolean, wish?: StartWish): Promise<string>;
  /** Puts it away: it is kept, to be brought back. */
  closePersona(convo: string): void;
  /** Gives an instance a name of the player's own; empty: the one by its persona again. */
  rename(convo: string, name: string): void;
  /** A persona's instance takes another model and effort: true where its agent took them as it runs (slotLifecycle.ts). */
  retune(convo: string, pick: { model?: string | undefined; effort?: string | undefined }): Promise<boolean>;
  /** What the conversations that are of no persona ran on. */
  plain(): string[];
  adopt(source: string, persona: NonNullable<AcpRecord['persona']>): void;
  /** The instances of personas that are put away, the last one first. */
  putAway(): PutAway[];
  /** Deletes the instance of `convo` for good, or without one every conversation. */
  forget(convo?: string): Forgotten;
}
