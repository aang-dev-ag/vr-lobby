/**
 * What the persona windows show of how the page's own agents are set up and what they did, and what they
 * change of it. The page's persona host (Minimal Bridge) provides it; with a legacy bridge there is none.
 */
import type { PersonaV2 } from './instances.ts';

/** One part of what an agent is told, headed by where it comes from; `edit`: what the player writes there. */
export interface Part {
  from: string;
  text: string;
  edit?: 'all' | 'program' | 'persona';
}

/** The tools of one group: those that run unasked, those the player is asked about, or none where it is off. */
export interface ToolSection {
  group: string;
  on: boolean;
  free: readonly string[];
  asked: readonly string[];
}

/** A variable the program is started with, as the page sends it. A secret's value is never given out. */
export interface Variable {
  name: string;
  value: string;
  by: 'lobby' | 'yours' | 'secret';
}

export interface Inspection {
  /** The program's name, as instructions and variables are kept by it; empty where it is not on offer. */
  program: string;
  told: readonly Part[];
  tools: readonly ToolSection[];
  settings: ReadonlyArray<{ title: string; rows: ReadonlyArray<readonly [name: string, value: string]> }>;
  variables: readonly Variable[];
}

export type ActivityKind = 'asked' | 'said' | 'did' | 'permission';

export interface ActivityLine {
  seq: number;
  at_ms: number;
  who: string;
  what: ActivityKind;
  text: string;
}

/** One message between the page and an agent program, as it went over the wire. */
export interface WireLine {
  at_ms: number;
  who: string;
  to: boolean;
  text: string;
}

export interface AgentSetup {
  /** Reads what the player set; `inspect` and `instruction` know nothing of it before. */
  load(): Promise<void>;
  inspect(persona: PersonaV2, convo?: string): Inspection;
  /** What the player wrote for all agents, or for one program. */
  instruction(of: 'all' | 'program', program: string): string;
  setInstruction(of: 'all' | 'program', program: string, text: string): void;
  setVariable(program: string, name: string, value: string): void;
  removeVariable(program: string, name: string): void;
  /** Newest first. */
  activity(limit: number): Promise<ActivityLine[]>;
  /** Newest last; only of this page's run. */
  wire(): readonly WireLine[];
  /** Something was done or said, so what is shown of the activity is old. */
  onActivity(listener: () => void): () => void;
}

let provided: AgentSetup | null = null;

export const provideAgentSetup = (setup: AgentSetup | null): void => {
  provided = setup;
};
export const agentSetup = (): AgentSetup | null => provided;
