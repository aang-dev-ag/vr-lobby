/**
 * The requests of a conversation: how they wait for a busy agent, which goes first, when a player's own words stop the
 * turn it is in, and how one is handed to it. Each conversation keeps its own (`Slot.waiting`).
 */
import type { AcpHostOptions } from './hostContract.ts';
import { lobbyContext, withContext, type PromptAbout } from './prompts.ts';
import type { Waiting } from './records.ts';
import { isBusy, isDown, viewOf, type Slot } from './slot.ts';

/** So many requests wait for a busy agent; one more is not delivered. */
export const MAX_WAITING = 20;
/** As `MAX_REQUEST_CHARS` of agents/agentLink.ts. */
export const MAX_REQUEST_CHARS = 100_000;
const CONTINUE_TEXT = 'Continue where you left off.';
/** So much of what a stopped agent was asked is told to it again. */
const MAX_ASKED_CHARS = 2000;

export interface RequestsDeps {
  slots: readonly Slot[];
  connected: () => boolean;
  /** Whether the agent is among those offered now. */
  reachable: (source: string) => boolean;
  /** Starts the agent of a conversation that was parked. */
  launch: (slot: Slot) => Promise<boolean>;
  /** Starts one that is gone. */
  restart: (slot: Slot) => Promise<void>;
  /** Saves the conversation and tells the page; `now`: written at once. */
  changed: (slot: Slot, now?: boolean) => void;
  stillOpen: AcpHostOptions['stillOpen'];
  onTurn: AcpHostOptions['onTurn'];
}

export class Requests {
  constructor(private readonly deps: RequestsDeps) {}

  /** A request for `slot`: sent at once where its agent is free, else kept. False when it is not delivered. */
  take(slot: Slot, said: string, about: PromptAbout): boolean {
    const { player } = about;
    const context = lobbyContext(about);
    // What the player says themselves ends a pause; a rule set's wake does not.
    if (slot.paused && about.rules === undefined && slot.waiting.length === 0 && !isBusy(viewOf(slot).status) && !isDown(slot)) {
      slot.paused = false;
      slot.interrupted = false;
    }
    const now = !slot.paused && slot.waiting.length === 0 && this.deps.connected() && this.deps.reachable(slot.source) && !slot.parked;
    const words = about.said ? { said: { notes: [...(about.notes ?? [])], ...(player ? { by: player } : {}) } } : {};
    if (now && this.send(slot, { text: said, context, ...words, ...(player ? { player } : {}) }, context)) {
      this.deps.changed(slot);
      return true;
    }
    if (about.said) {
      // One that waits for an OK is not stopped: the question would be gone, and what is said may be about it.
      const stops = !slot.paused && viewOf(slot).status === 'working';
      // What the agent was not given yet is not broken off: it gets both as one request, in order.
      const unread = stops && !slot.session?.turnSent && slot.running?.said ? slot.running : null;
      const back = unread !== null && !slot.waiting.includes(unread);
      if (back) slot.waiting.unshift(unread);
      if (!this.keepWords(slot, said, about, stops && unread === null)) {
        if (back) slot.waiting.shift();
        return false;
      }
      if (stops) slot.session?.cancel();
      this.deps.changed(slot);
      this.drain(slot);
      return true;
    }
    if (slot.waiting.length >= MAX_WAITING) return false;
    slot.waiting.push({ text: said, context, ...(player ? { player } : {}) });
    this.deps.changed(slot);
    this.drain(slot);
    return true;
  }

  /** Gives the agent the oldest waiting request if it is idle; starts it again for it if it is gone. */
  drain(slot: Slot): void {
    if (!this.deps.slots.includes(slot) || slot.paused || slot.waiting.length === 0 || !this.deps.connected() || !this.deps.reachable(slot.source)) return;
    if (slot.parked) {
      void this.deps.launch(slot);
      return;
    }
    if (slot.launching) return;
    if (isDown(slot)) {
      if (slot.onlyWhenTold) slot.waiting = [];
      else void this.deps.restart(slot);
      return;
    }
    const next = slot.waiting[0];
    if (!slot.session || slot.session.status !== 'idle' || slot.session.busy) return;
    slot.waiting.shift();
    const { said } = next;
    const { stopped, meanwhile } = said ?? {};
    const notes = [...(said?.notes ?? []), ...(stopped === undefined ? [] : (this.deps.stillOpen?.(slot.key) ?? []))];
    const context = said ? lobbyContext({ notes, stopped, meanwhile, ...(said.by ? { player: said.by } : {}) }) : next.context;
    if (!this.send(slot, next, context)) {
      slot.waiting.unshift(next);
      return;
    }
    if (stopped) slot.asked = `${stopped}\n${next.text}`.slice(-MAX_ASKED_CHARS);
    this.deps.changed(slot);
  }

  /**
   * Keeps what a player said for a busy agent: before what scripts and other agents want of it, and together with what
   * the same player said just before, as speech with a pause in it comes in pieces. `stops`: the turn is stopped for it.
   */
  private keepWords(slot: Slot, text: string, { player, notes = [] }: PromptAbout, stops: boolean): boolean {
    const at = slot.waiting.filter((w) => w.said).length;
    const last = slot.waiting[at - 1];
    const stopped = stops ? (slot.asked ?? '') : undefined;
    // It may go on with what the friend asked, so the turn stays the friend's until it is over.
    const acts = stops && slot.player === 'friend' ? 'friend' : player;
    if (last?.said && last.said.by === player && last.text.length + text.length < MAX_REQUEST_CHARS) {
      last.text += `\n\n${text}`;
      last.said.notes.push(...notes.filter((n) => !last.said?.notes.includes(n)));
      if (stopped !== undefined) last.said.stopped ??= stopped;
      if (acts === 'friend') last.player = acts;
      return true;
    }
    if (slot.waiting.length >= MAX_WAITING) return false;
    const meanwhile = viewOf(slot).status === 'waiting-permission';
    const said = { notes: [...notes], ...(player ? { by: player } : {}), ...(stopped === undefined ? {} : { stopped }), ...(meanwhile ? { meanwhile: true as const } : {}) };
    slot.waiting.splice(at, 0, { text, context: '', said, ...(acts ? { player: acts } : {}) });
    return true;
  }

  private send(slot: Slot, request: Waiting, context: string): boolean {
    const { text, player } = request;
    const before = slot.prompted;
    const turnOf = slot.player;
    // Set first as well: what the turn asks at once is decided by whom it is from.
    slot.player = player;
    // Set first: what the turn says at once is saved with it.
    slot.prompted = true;
    slot.title ||= text === CONTINUE_TEXT ? '' : text.replace(/\s+/g, ' ').slice(0, 80);
    slot.activeAt = Date.now();
    slot.updatedMs = Date.now();
    if (slot.session?.prompt(withContext(text, context))) {
      if (text !== CONTINUE_TEXT) slot.asked = text.slice(0, MAX_ASKED_CHARS);
      slot.running = request;
      this.deps.onTurn?.(slot.key, 'begin', player);
      return true;
    }
    // Not taken: the turn that runs is still whose it was.
    slot.prompted = before;
    slot.player = turnOf;
    return false;
  }

  /** Stops the turn and holds back what waits, until the player resumes it. */
  pause(slot: Slot): void {
    if (isDown(slot)) return;
    slot.paused = true;
    if (slot.session?.busy) {
      slot.interrupted = true;
      slot.session.cancel();
    }
    this.deps.changed(slot, true);
  }

  /** Ends a pause, and has the agent go on with what was stopped or failed. */
  resume(slot: Slot): void {
    const goOn = (): void => {
      slot.waiting.unshift({ text: CONTINUE_TEXT, context: lobbyContext({ resumed: true }) });
    };
    const { paused, interrupted } = slot;
    const down = isDown(slot);
    const empty = slot.waiting.length === 0;
    slot.paused = false;
    slot.interrupted = false;
    slot.onlyWhenTold = false;
    if (isBusy(viewOf(slot).status)) {
      // Behind a turn that is still winding down.
      if (paused && interrupted && empty) goOn();
    } else if (down) {
      if (empty && (interrupted || slot.prompted)) goOn();
      void this.deps.restart(slot);
    } else if (interrupted && empty) {
      goOn();
    }
    this.deps.changed(slot);
    this.drain(slot);
  }
}
