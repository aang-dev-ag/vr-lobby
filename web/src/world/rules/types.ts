/**
 * Rule sets: what an agent loads into the page so that the room reacts within a frame instead of
 * within the agent's loop. Design: docs/AGENT-WORLD.md §8. A set runs only on the page that
 * loaded it; the friend sees what it does to the world, and its name. A script loaded as `shared`
 * is the exception: the friend's page runs a copy of it, in the same sandbox.
 *
 * Like the store, everything here but `frameSandbox.ts` and `rulesPanel.ts` is free of the DOM.
 */
import type { MessageSource } from '../../ui/nearMessages.ts';
import type { OpCaller } from '../../agents/body/agentBodies.ts';
import type { SetPose } from '../sets.ts';
import type { QuatTuple, Vec3Tuple } from '../../protocol/packets.ts';
import type { WorldScriptMessage, WorldStore } from '../types.ts';
import type { PlayerSide } from '../../ui/guest.ts';

/** What a script does with puppets (world/puppets/puppets.ts): `world.puppet.spawn`, `.move`, `.look`, `.pose`, `.remove`, and its hands' `.grab`, `.release`, `.throw`, `.reach` and `.catch`. */
export const PUPPET_OPS = ['puppet_spawn', 'puppet_move', 'puppet_look', 'puppet_pose', 'puppet_remove', 'puppet_grab', 'puppet_release', 'puppet_throw', 'puppet_reach', 'puppet_catch', 'puppet_sense'] as const;
export type PuppetOp = (typeof PUPPET_OPS)[number];
/** What a script does with windows: `world.window.show`, `.patch` and `.close`. */
/** Many things in one call: a set has only so many calls a second. */
export const MANY_OPS = ['spawn_many', 'remove_many'] as const;
export type ManyOp = (typeof MANY_OPS)[number];
/** In one of those. */
export const RULES_MAX_MANY = 500;

export const WINDOW_OPS = ['window_show', 'window_patch', 'window_close'] as const;
export type WindowOp = (typeof WINDOW_OPS)[number];

export const RULES_MAX_SETS = 16;
export const RULES_MAX_RULES = 64;
export const RULES_MAX_VARS = 64;
/** Of a text variable. */
export const RULES_MAX_VAR_CHARS = 200;
export const RULES_MAX_CONDITIONS = 8;
export const RULES_MAX_ACTIONS = 16;
/** Of a script, and of a table as JSON; in UTF-8. */
export const RULES_MAX_SOURCE_BYTES = 65_536;
export const RULES_MIN_TIMER_S = 0.1;
export const RULES_MAX_TIMER_S = 86_400;
export const RULES_LOG_LINES = 100;
export const RULES_LOG_LINE_CHARS = 500;
/** Lines `list` gives out; an agent rarely needs older ones. */
export const RULES_LIST_LOG_LINES = 30;
/** Store calls each set may make in a second. More are dropped. */
export const RULES_CALLS_PER_SEC = 200;
/** An event made by a rule can trigger rules that make events: this deep within one frame. */
export const RULES_MAX_CASCADE = 8;
/** `tick` and the poses a script reads come at most this often. */
export const RULES_TICK_HZ = 30;
/**
 * A script that does not answer for this long is stopped. Counted only in time during which the page ran its own
 * timer on time and an empty sandbox answered (pageWatch.ts), and from the script's last sign of life.
 */
export const RULES_WATCHDOG_MS = 2000;
/** One that keeps giving signs of life and still does not answer is stopped after this long, counted the same way. */
export const RULES_WATCHDOG_BUSY_MS = 20_000;
/** A script started again because the page had stalled is not started again within this long. */
export const RULES_STALL_RESTART_EVERY_MS = 60_000;
export const RULES_MAX_ERRORS_IN_A_ROW = 20;

/** Tells the friend's side that a set started or stopped here: `data: { name, on }`. */
export const RULES_EVENT = 'rules';
/**
 * From the page that runs a copy of the friend's shared script, to that friend's side: the copy
 * runs, or has stopped here (the player stopped it, or it failed). `data: { name, load, on, reason? }`.
 */
export const RULES_COPY_EVENT = 'rules-copy';

export type Scalar = number | string | boolean;
export type Vars = Map<string, Scalar>;

export type RuleSetKind = 'table' | 'script';
/** `stopped`: by the player. `error`: by itself, see `reason`. Both stay listed until unloaded or replaced. */
export type RuleSetState = 'running' | 'stopped' | 'error';
/**
 * Of a shared set, what its home knows of the copy on the friend's page. `none`: no friend is
 * there, or their page has not said that it runs (it may be too old to know shared scripts).
 */
export type FriendCopyState = 'none' | 'running' | 'stopped';

/**
 * A time when not the scripts but what runs them was slow, which is when the watchdog blames no script.
 * `page`: the page's own timer came `for_s` late (a long task, a paused tab, the computer asleep or busy).
 * `sandbox`: a sandbox with no script in it did not answer for `for_s`.
 */
export interface PageStallInfo {
  /** Seconds since it ended. */
  ago_s: number;
  for_s: number;
  what: 'page' | 'sandbox';
}

export interface RuleSetInfo {
  name: string;
  kind: RuleSetKind;
  state: RuleSetState;
  reason?: string;
  vars: Record<string, Scalar>;
  /** Oldest first, each with the seconds since the set was loaded. */
  log: string[];
  /** Only on a shared script. */
  shared?: true;
  friend_copy?: FriendCopyState;
}

/** What an agent sends. Everything is checked. */
export interface RulesLoadArgs {
  /** The agent that loads it, as on its other ops; without them it is the player. */
  by?: unknown;
  convo?: unknown;
  name?: unknown;
  rules?: unknown;
  script?: unknown;
  vars?: unknown;
  /** Scripts only: the friend's page runs a copy. */
  shared?: unknown;
}

/** One running script, shut off from the page. Strings of JSON go both ways. */
export interface Sandbox {
  post(text: string): void;
  /** Ends the script, whatever it is doing. Nothing is reported after this. */
  close(): void;
}

export interface SandboxEvents {
  message(text: string): void;
  /** The script cannot run (a syntax error), or was cut off. */
  failed(reason: string): void;
}

/** `source` is the whole program of the worker, from `buildWorkerSource`. */
export type SandboxFactory = (source: string, events: SandboxEvents) => Sandbox;

export interface RulesHostOptions {
  store: WorldStore;
  /** `WorldRuntime.drive`. */
  drive: (id: string, pos: Readonly<Vec3Tuple>, rot: Readonly<QuatTuple>, agoMs: number) => boolean;
  /** The same as the agent's `world_get` gives under `players`. */
  players: () => unknown;
  /** Carries out what a script asks of a puppet (world/puppets/puppets.ts). Throws a `WorldError`. Without it, scripts have no puppets. */
  puppet?: (op: PuppetOp, args: Record<string, unknown>, caller?: OpCaller) => unknown;
  /**
   * A rule set of this page's own asks the agent whose body `puppet` is to take a turn, with `text` as what it is told.
   * Throws a `WorldError` when that cannot be, or is too often. Without it, scripts wake nobody.
   */
  /** `player`: who last acted in the set, to sign the wake with; none where nobody has. */
  wake?: (rules: string, puppet: string, text: string, player?: PlayerSide) => unknown;
  /** Shows, changes and closes the windows of scripts, as the agent's tools of the same names do. Without it, scripts have none. */
  window?: (op: WindowOp, args: Record<string, unknown>) => Promise<unknown>;
  /** `about`: the things the words are from; without it they are for the player wherever they are. */
  say: (text: string, about?: MessageSource) => void;
  createSandbox: SandboxFactory;
  /**
   * Makes the sandbox with no script in it that the watchdog asks along with the scripts: while it does not answer
   * either, no script is blamed (pageWatch.ts). Without it, only the page's own timer tells a stall.
   */
  createControl?: SandboxFactory;
  /** The page is not shown, so the browser slows its timers. Without it, late timers always count as a stall. */
  hidden?: () => boolean;
  /** As for the agent's own calls: throws a `WorldError` when a spec or patch refers to an asset the room does not have. */
  requireAssets?: (change: unknown) => void;
  /** Whether a friend with a world is there to be told which sets run. */
  peerReady: () => boolean;
  /** Puts a message on the `world` channel. Without it, a shared script runs here alone. */
  send?: (message: WorldScriptMessage) => void;
  /** Something the player can see changed: a set came, went or stopped, here or on the friend's side. */
  onChange?: () => void;
  /** ms. Default `performance.now`. */
  now?: () => number;
}

/** Plain data, for a live update. The scripts start again from their source. */
export interface RulesSnapshot {
  sets: Array<{
    name: string;
    kind: RuleSetKind;
    state: RuleSetState;
    reason?: string;
    rules?: unknown;
    script?: string;
    first_vars: Record<string, Scalar>;
    vars: Record<string, Scalar>;
    poses: Array<[id: string, pos: Vec3Tuple, rot: QuatTuple, anchor?: SetPose['anchor']]>;
    /** What it spawned, and where what its script moves stood before (rules/resumed.ts). A build before this one kept neither. */
    made?: string[];
    rest?: Array<[id: string, pos: Vec3Tuple, rot: QuatTuple, anchor?: SetPose['anchor']]>;
    log: string[];
    /** ms since it was loaded, which the times in the log count from. */
    age_ms: number;
    shared?: boolean;
    /** Who loaded it (`RuleSet.by`): a script keeps its owner's permissions over a new session. */
    by?: OpCaller;
    /** It stopped with an error and was started once more after a reload; it is not started a second time. */
    retried?: true;
  }>;
  friend: string[];
  /** Copies of the friend's shared scripts that run here. */
  copies?: Array<{
    name: string;
    load: number;
    state: RuleSetState;
    reason?: string;
    script: string;
    first_vars: Record<string, Scalar>;
    vars: Record<string, Scalar>;
    log: string[];
    age_ms: number;
  }>;
}

export interface RulesHost {
  /** Throws or rejects with a `WorldError`. A script's promise settles once it runs, or has failed to. */
  load(args: RulesLoadArgs): RuleSetInfo | Promise<RuleSetInfo>;
  /** False if there is no such set. */
  unload(name: string): boolean;
  /** For the player: ends it at once and keeps it listed, so that the agent finds out. */
  stop(name: string): void;
  list(): RuleSetInfo[];
  /** The last times the page or its sandboxes were slow, oldest first: what `rules_list` gives as `page_stalls`. */
  pageStalls(): PageStallInfo[];
  /** Names of the sets that run on the friend's side. */
  friendSets(): string[];
  /** The friend's shared scripts of which a copy runs, or ran, in this page. Not this side's agent's to see or change. */
  copies(): RuleSetInfo[];
  /** For the player: ends the copy here at once and keeps it listed. The friend's side goes on, and is told. */
  stopCopy(name: string): void;
  /** True when the message from the friend was about a shared script and is dealt with; any other is for the store. */
  handleMessage(message: unknown): boolean;
  /** Once per frame, after the runtime's `step`. Costs nothing while no set is loaded. */
  update(nowMs: number): void;
  snapshot(): RulesSnapshot;
  /** Into a new host. Sets that cannot be restored are left out. */
  /**
   * `reloaded`: the snapshot is what the browser kept over a reload of the page, not what a live update handed over.
   * A script that had stopped with an error is then started once more; one that fails again stays stopped.
   */
  restore(snapshot: RulesSnapshot, how?: { reloaded?: boolean }): void;
  dispose(): void;
  /** After `dispose`: it has no sets left, which says nothing about what ran. */
  readonly disposed: boolean;
}
