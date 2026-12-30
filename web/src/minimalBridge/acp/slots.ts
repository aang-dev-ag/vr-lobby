/**
 * The instances in the room, each a conversation of a persona with a process of its own, the requests that
 * wait for them, and what the page is told. An agent is only what such a process runs: it has no conversation,
 * name or settings of its own here (docs/AGENT-LAYERS.md). The bridge only runs the processes.
 */
import type { HostedAgent } from '../../agentUi/types.ts';
import { ASSISTANT_ID, type Bring, type PersonaV2, type PutAway, type StartWish } from '../../persona/instances.ts';
import type { AgentRef } from '../../world/agentChat.ts';
import type { AgentSessions } from '../../world/agentChat.ts';
import type { Mover } from '../moveGate.ts';
import type { McpIngressManifest } from '../wire.ts';
import type { AcpCallbacks, AcpHost, MinimalBridgePrefs, MinimalStorage, MinimalTransport } from '../contracts.ts';
import { ExecChannel, ExecRouter, openHttpChannel, openSocketChannel, type LineChannel } from './client.ts';
import { agentSources, type AgentSource } from './options.ts';
import { alsoTold, lobbyContext, personaPrompt, withContext } from './prompts.ts';
import { openSetup, playerInstructions, record, type ActivityKind } from './setup.ts';
import { defaultPrefs, updatePrefs } from '../storage.ts';
import { Records } from './records.ts';
import { AcpSession, DEFAULT_TIMEOUTS, type LiveState, type PastLine, type SessionEvent, type Timeouts } from './session.ts';
import { agentRef, isBusy, isDown, isUntouched, nameOf, newSlot, openConvo, viewOf, type PersonaTalk, type Slot, type Standing } from './slot.ts';
import {
  applySuccession,
  buildRecord,
  findReplaceable,
  isSafeToPark,
  keptRecord,
  listPutAway,
  made,
  standingRecords,
} from './slotLifecycle.ts';

/** So many instances are in the room at once, each with an agent process. One stays until it is put away. */
export const MAX_INSTANCES = 8;
/** So many requests wait for a busy agent; one more is not delivered. */
export const MAX_WAITING = 20;
/** As `MAX_REQUEST_CHARS` and `MAX_SAY_CHARS` of world/agentLink.ts. */
const MAX_REQUEST_CHARS = 100_000;
const MAX_SAY_CHARS = 500;
/** Two failed restarts within this long, and a request no longer starts the agent by itself. */
const RESTART_WINDOW_MS = 60_000;
const DEFAULT_IDLE_PARK_MS = 15 * 60_000;
export const PREFS_KEY = 'prefs';
const CONTINUE_TEXT = 'Continue where you left off.';

export interface AcpHostOptions {
  transport: MinimalTransport;
  storage: MinimalStorage;
  callbacks: AcpCallbacks;
  /** What was said in a conversation before it was opened again, told once. */
  onPast?: (convo: string, lines: PastLine[]) => void;
  /** The whole answer of a turn, however it ended: `onSay` has only the start of one worth saying. */
  onAnswer?: (convo: string, answer: { text: string; stop: string; agent: AgentRef }) => void;
  /** A turn of a conversation began or ended. */
  onTurn?: (convo: string, phase: 'begin' | 'end') => void;
  timeouts?: Partial<Timeouts>;
  /** A conversation in the background gives up its process after so long without a turn; 0: never. */
  idleParkMs?: number;
  /** For agents on several bridges (federatedTransport.ts); without it, the transport's own ingress. */
  mcpIngressFor?: (source: string) => McpIngressManifest | undefined;
  /** The persona an agent's own conversation of an earlier page is taken over as: the Assistant on it. */
  adopt?: (source: string) => PersonaV2;
  /** The agents there are to run a persona on have changed. */
  onAgentsAvailable?: () => void;
  /** The agents there are may have changed while the connection stayed. */
  onManifest?: (listener: () => void) => () => void;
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
  /** The agents a persona can run on here. */
  readonly agents: readonly string[];
  /** The conversation whose agent has the MCP sessions of this `?tag=`. */
  convoOfMcpTag(tag: string): string | null;
  prompt(text: string, about?: { rules?: string; convo?: string; notes?: readonly string[] }): boolean;
  /** Who a conversation is heard as; null when it is not open. */
  agentOf(convo: string): AgentRef | null;
  /** Which instance a conversation is, as the gate for moving others' bodies asks about it (moveGate.ts). */
  instanceOf(convo: string): Omit<Mover, 'guest'> | null;
  busy(convo: string): boolean;
  /** Stops the turn of one conversation, without pausing it. */
  cancelConvo(convo: string): void;
  /** Stands up an instance of a persona, with the agent `source`. Rejects when it cannot run. */
  openPersona(source: string, talk: PersonaTalk, front: boolean, wish?: StartWish): Promise<string>;
  /** Puts it away: it is kept, to be brought back. */
  closePersona(convo: string): void;
  /** The instances that are put away, the last one first. */
  putAway(): PutAway[];
  /** Those that stood in the room when the page was left; null until what is kept was read. */
  standing(): Standing[] | null;
}

const random = (): string => Math.random().toString(36).slice(2, 10);

export function createAcpHost(opts: AcpHostOptions): MinimalAcpHost {
  return new Host(opts);
}

class Host implements MinimalAcpHost {
  private readonly router: ExecRouter;
  private readonly records: Records;
  private readonly timeouts: Timeouts;
  private readonly off: () => void;
  private readonly parker: ReturnType<typeof setInterval> | undefined;
  private readonly idleParkMs: number;
  private prefs: MinimalBridgePrefs = defaultPrefs();
  private sources: AgentSource[] = [];
  private slots: Slot[] = [];
  private front: string | null = null;
  /** Those that stood in the room when the page was loaded, until they stand or are put away. */
  private stood = new Set<string>();
  private serial = 0;
  private counter = Date.now() % 1_000_000_000;
  private loaded = false;
  private wanted = false;
  private attaching: Promise<void> | null = null;
  private readonly offManifest: (() => void) | undefined;
  /** Changes of the manifest, taken in one after the other. */
  private updating: Promise<void> = Promise.resolve();
  private disposed = false;
  private told = { agent: 'null', agents: '', sessions: 'null' };

  constructor(private readonly opts: AcpHostOptions) {
    this.router = new ExecRouter(opts.transport);
    this.records = new Records(opts.storage);
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
    this.off = opts.transport.onState((state) => {
      if (state === 'connected' && this.wanted) this.attach().catch((e: unknown) => console.warn('the conversation could not be taken up again', e));
      this.publish();
    });
    this.offManifest = opts.onManifest?.(() => {
      this.updating = this.updating
        .then(() => this.attaching)
        .then(() => this.takeSources())
        .catch((e: unknown) => console.warn('what another bridge holds could not be taken up', e));
    });
    this.idleParkMs = opts.idleParkMs ?? DEFAULT_IDLE_PARK_MS;
    if (this.idleParkMs > 0) this.parker = setInterval(() => this.parkIdle(), Math.min(60_000, Math.max(10, this.idleParkMs / 4)));
  }

  // --- What the page reads.

  private get connected(): boolean {
    return this.opts.transport.state === 'connected';
  }

  private slot(key: string | null | undefined): Slot | undefined {
    return this.slots.find((s) => s.key === key);
  }

  private get frontSlot(): Slot | undefined {
    return this.slot(this.front);
  }

  /** How the instance in front is: what the page shows of it, and answers. */
  get hostedAgent(): HostedAgent | null {
    const slot = this.connected ? this.frontSlot : undefined;
    if (!slot) return null;
    // What it runs on, and whether it may act unasked, are its persona's and not chosen here.
    const { model: _model, effort: _effort, ...view } = viewOf(slot);
    return { ...view, name: nameOf(slot), per_persona: true };
  }

  get agents(): readonly string[] {
    return this.connected ? this.sources.map((s) => s.id) : [];
  }

  get canControlConvo(): boolean {
    return this.connected && this.slots.length > 0;
  }

  private titleOf(slot: Slot): string {
    return slot.title || this.records.get(slot.acpId ?? '')?.title || '';
  }

  /** Those in the room. There is no list of conversations besides: what is put away is its persona's. */
  get sessions(): AgentSessions | null {
    if (!this.connected || this.slots.length === 0) return null;
    return {
      sessions: [],
      current: null,
      can: true,
      open: this.slots.map((s) => openConvo(s, this.titleOf(s))),
      front: this.front,
      archived: [],
      canArchive: false,
    };
  }

  /** Tells the page what has changed. */
  private publish(): void {
    if (this.disposed) return;
    const { callbacks } = this.opts;
    const agent = this.hostedAgent;
    const sessions = this.sessions;
    const now = { agent: JSON.stringify(agent), agents: this.agents.join(), sessions: JSON.stringify(sessions) };
    const before = this.told;
    this.told = now;
    if (now.agents !== before.agents) this.opts.onAgentsAvailable?.();
    if (now.agent !== before.agent) callbacks.onHostedAgent?.(agent);
    if (now.sessions !== before.sessions) callbacks.onSessions?.(sessions);
  }

  // --- What is kept.

  private save(slot: Slot, now = false): void {
    if (slot.acpId === null || !this.slots.includes(slot)) return;
    const record = buildRecord(slot, this.titleOf(slot), slot.key === this.front, this.records.get(slot.acpId), slot.session?.snapshot() ?? null);
    this.records.put(record, now);
  }

  /** Only the fields named are changed: the page writes others of the same record. */
  private savePrefs(change: (prefs: MinimalBridgePrefs) => MinimalBridgePrefs): void {
    this.prefs = change(this.prefs);
    updatePrefs(this.opts.storage, change).catch((e: unknown) => console.warn('the preferences could not be saved', e));
  }

  private saveAll(): void {
    for (const slot of this.slots) this.save(slot);
  }

  private changed(slot: Slot, now = false): void {
    this.save(slot, now);
    this.publish();
  }

  // --- Processes.

  private newKey(): string {
    const conversations = ++this.serial;
    this.savePrefs((prefs) => ({ ...prefs, conversations: Math.max(prefs.conversations ?? 0, conversations) }));
    return `c${conversations}`;
  }

  private makeSlot(acpId: string | null, source: string, persona: PersonaTalk): Slot {
    const record = acpId === null ? undefined : this.records.get(acpId);
    const kept = record?.key !== undefined && !this.slot(record.key) ? record.key : null;
    const slot = newSlot(kept ?? this.newKey(), source, acpId, persona);
    // It keeps its number where no other in the room has it.
    const taken = new Set(this.slots.filter((s) => s.persona.id === persona.id).map((s) => s.nth));
    for (slot.nth = record?.nth ?? 1; taken.has(slot.nth); ) slot.nth += 1;
    if (record) {
      slot.title = record.title ?? '';
      slot.prompted = record.prompted ?? true;
      slot.paused = record.paused ?? false;
      slot.interrupted = record.interrupted ?? false;
      slot.waiting = [...(record.waiting ?? [])];
      slot.updatedMs = record.updated_ms;
      if (record.place !== undefined) slot.place = record.place;
    }
    // Those that stood before are listed as they were, however the answers to their starts come in.
    const later = this.stood.has(slot.key) ? this.slots.findIndex((s) => this.stood.has(s.key) && made(s.key) > made(slot.key)) : -1;
    this.slots.splice(later < 0 ? this.slots.length : later, 0, slot);
    return slot;
  }

  private settingsOf({ persona, source, key }: Slot): { introduction: string; model?: string | undefined; effort?: string | undefined; autoApprove: () => boolean } {
    const told = [playerInstructions(source), this.opts.about?.(key) ?? ''].filter(Boolean).join('\n');
    const introduction = personaPrompt(persona.name, persona.instructions, persona.id === ASSISTANT_ID);
    const rawApprove = persona.autoApprove;
    return {
      introduction: told === '' ? introduction : alsoTold(introduction, told),
      model: persona.model,
      effort: persona.effort,
      // It approves by itself only where its owner allowed that.
      autoApprove: typeof rawApprove === 'function' ? rawApprove : () => rawApprove,
    };
  }

  private session(slot: Slot, channel: LineChannel, tag: string): AcpSession {
    slot.channel = channel instanceof ExecChannel ? channel : null;
    const { introduction, model, effort, autoApprove } = this.settingsOf(slot);
    const session: AcpSession = new AcpSession(channel, {
      introduction,
      name: slot.source,
      providerId: slot.source,
      ingress: this.opts.mcpIngressFor ? this.opts.mcpIngressFor(slot.source) : this.opts.transport.manifest?.mcp_ingress,
      tag,
      timeouts: this.timeouts,
      defaultModel: model,
      defaultEffort: effort,
      autoApprove,
      next: () => ++this.counter,
      emit: (event) => {
        // What an earlier process still says does not count.
        if (slot.session === session && !this.disposed) this.onEvent(slot, event);
      },
    });
    slot.session = session;
    return session;
  }

  private async connect(source: string): Promise<LineChannel> {
    // Before the process: what it is started with and told comes from there.
    await openSetup();
    const kind = this.sources.find((s) => s.id === source)?.kind;
    if (kind === 'ws') return openSocketChannel(this.opts.transport, source);
    if (kind === 'http') return openHttpChannel(this.opts.transport, source);
    return ExecChannel.spawn(this.router, source);
  }

  /** Starts the agent of a conversation, for the first time or again. Resolves with whether it is ready. */
  private launch(slot: Slot): Promise<boolean> {
    if (slot.launching) return slot.launching;
    slot.parked = false;
    const start = async (): Promise<boolean> => {
      const before = slot.acpId;
      let resume = slot.fresh && !slot.prompted ? null : before;
      for (;;) {
        slot.session?.close();
        slot.session = null;
        slot.failure = null;
        const channel = await this.connect(slot.source);
        if (!this.slots.includes(slot) || this.disposed) {
          channel.close();
          return false;
        }
        const session = this.session(slot, channel, `acp-${random()}`);
        const ready = await session.start(resume);
        if (ready) {
          slot.acpId = session.sessionId;
          // An instance goes on in the new session: the old one is not another instance.
          if (before !== null && before !== slot.acpId) this.records.delete(before);
          return true;
        }
        if (!session.diedLoading || resume === null) return false;
        // Once more with a fresh one: not every agent survives opening an old session.
        resume = null;
      }
    };
    const launching = start()
      .catch((e: unknown) => {
        slot.failure = { code: 'spawn', message: (e instanceof Error ? e.message : String(e)).slice(0, 400) };
        return false;
      })
      .then((ready) => {
        slot.launching = null;
        if (!this.slots.includes(slot)) return false;
        this.changed(slot, true);
        if (ready) this.drain(slot);
        return ready;
      });
    slot.launching = launching;
    this.publish();
    return launching;
  }

  /** Only ever for something the player did. */
  private async restart(slot: Slot): Promise<void> {
    const ready = await this.launch(slot);
    if (ready) {
      slot.restartFailedAt = null;
      slot.onlyWhenTold = false;
      return;
    }
    const now = Date.now();
    slot.onlyWhenTold = slot.restartFailedAt !== null && now - slot.restartFailedAt < RESTART_WINDOW_MS;
    slot.restartFailedAt = now;
    if (slot.onlyWhenTold) slot.waiting = [];
    else this.drain(slot);
  }

  private closeSlot(slot: Slot): void {
    const at = this.slots.indexOf(slot);
    if (at < 0) return;
    const untouched = isUntouched(slot);
    slot.waiting = [];
    this.save(slot);
    this.slots.splice(at, 1);
    this.stood.delete(slot.key);
    slot.session?.close();
    slot.session = null;
    if (slot.acpId === null) return;
    // What was opened and never asked anything has nothing to keep.
    if (untouched) {
      this.records.delete(slot.acpId);
      return;
    }
    const record = this.records.get(slot.acpId);
    if (!record) return;
    const { live: _live, front: _front, standing: _standing, ...kept } = record;
    this.records.put(kept, true);
  }

  private parkIdle(): void {
    const now = Date.now();
    for (const slot of this.slots) {
      if (!isSafeToPark(slot, this.front, this.idleParkMs, now)) continue;
      slot.pastTold = true;
      slot.parked = true;
      const session = slot.session;
      slot.session = null;
      session?.close();
      this.changed(slot);
    }
  }

  // --- What the agents say.

  private onEvent(slot: Slot, event: SessionEvent): void {
    const { callbacks } = this.opts;
    const front = slot.key === this.front;
    switch (event.type) {
      case 'changed':
        this.onStatus(slot);
        break;
      case 'sent':
        this.changed(slot, true);
        break;
      case 'reply':
        slot.activeAt = Date.now();
        if (front) callbacks.onAgentReply?.({ turn: event.turn, text: event.text, done: false, ...(event.thought ? { thought: true } : {}) });
        break;
      case 'done':
        this.onDone(slot, event);
        break;
      case 'trace':
        if (event.piece.kind === 'tool' && !event.piece.append) this.log(slot, 'did', event.piece.text);
        callbacks.onTrace?.(slot.key, [event.piece], false);
        break;
      case 'title':
        // Of the conversation: the one in the room keeps its name.
        slot.title = event.title;
        this.changed(slot);
        break;
      case 'past':
        // A process that is started again opens the same session, and tells the same.
        if (!slot.pastTold) this.opts.onPast?.(slot.key, event.lines);
        slot.pastTold = true;
        break;
    }
  }

  private log(slot: Slot, what: ActivityKind, text: string): void {
    record({ who: nameOf(slot), program: slot.source, convo: slot.key, what, text });
  }

  private onStatus(slot: Slot): void {
    const session = slot.session;
    if (!session) return;
    if (session.sessionId !== null && session.status !== 'starting') slot.acpId = session.sessionId;
    const status = session.status;
    const view = session.view();
    if (this.opts.onCatalog && (view.model?.options.length || view.effort?.options.length)) {
      this.opts.onCatalog(slot.source, {
        models: view.model?.options.map((o) => o.value) ?? [],
        efforts: view.effort?.options.map((o) => o.value) ?? [],
      });
    }
    const was = slot.seen;
    slot.seen = status;
    if (was !== status && status === 'waiting-permission') this.log(slot, 'permission', 'Asked for permission.');
    if (status === 'error' && (was === 'working' || was === 'waiting-permission')) slot.interrupted = true;
    // One that the player is not looking at does not come to the front by itself: a word.
    if (was !== status && status === 'waiting-permission' && slot.key !== this.front) {
      this.note(`${nameOf(slot)} asks for permission. Switch to it to answer.`);
    }
    this.changed(slot);
    // Not from within what the session is doing now.
    if (status === 'idle' && slot.waiting.length) queueMicrotask(() => this.drain(slot));
  }

  private note(text: string): void {
    this.opts.callbacks.onSay(text.slice(0, MAX_SAY_CHARS));
  }

  private onDone(slot: Slot, event: { turn: number; text: string; stop: string }): void {
    slot.activeAt = Date.now();
    slot.updatedMs = Date.now();
    const reply = { turn: event.turn, text: event.text, done: true, stop: event.stop };
    if (event.text.trim()) this.opts.onAnswer?.(slot.key, { text: event.text.trim(), stop: event.stop, agent: agentRef(slot) });
    slot.lastReply = reply;
    this.log(slot, 'said', event.text);
    if (event.stop === 'error') slot.interrupted = true;
    else if (event.stop !== 'cancelled') slot.interrupted = false;
    if (slot.key === this.front) this.opts.callbacks.onAgentReply?.(reply);
    const text = event.text.trim();
    // Nobody wants to hear the rest of what they stopped, and an error is on the panel.
    if (text && event.stop !== 'cancelled' && event.stop !== 'error') {
      this.opts.callbacks.onSay(text.slice(0, MAX_SAY_CHARS), agentRef(slot), { convo: slot.key, reply: true });
    }
    this.opts.onTurn?.(slot.key, 'end');
    // At once: a page loaded now must not say this again.
    this.changed(slot, true);
  }

  // --- Requests.

  /** Gives the agent the oldest waiting request if it is idle; starts it again for it if it is gone. */
  private drain(slot: Slot): void {
    if (!this.slots.includes(slot) || slot.paused || slot.waiting.length === 0 || !this.connected || !this.reachable(slot.source)) return;
    if (slot.parked) {
      void this.launch(slot);
      return;
    }
    if (slot.launching) return;
    if (isDown(slot)) {
      if (slot.onlyWhenTold) slot.waiting = [];
      else void this.restart(slot);
      return;
    }
    const next = slot.waiting[0];
    if (!slot.session || slot.session.status !== 'idle' || slot.session.busy) return;
    slot.waiting.shift();
    if (this.send(slot, next.text, next.context)) this.changed(slot);
    else slot.waiting.unshift(next);
  }

  private send(slot: Slot, text: string, context: string): boolean {
    const before = slot.prompted;
    // Set first: what the turn says at once is saved with it.
    slot.prompted = true;
    slot.title ||= text === CONTINUE_TEXT ? '' : text.replace(/\s+/g, ' ').slice(0, 80);
    slot.activeAt = Date.now();
    slot.updatedMs = Date.now();
    if (slot.session?.prompt(withContext(text, context))) {
      this.opts.onTurn?.(slot.key, 'begin');
      return true;
    }
    slot.prompted = before;
    return false;
  }

  prompt(text: string, about: { rules?: string; convo?: string; notes?: readonly string[] } = {}): boolean {
    const said = text.trim().slice(0, MAX_REQUEST_CHARS);
    const slot = this.slot(about.convo ?? this.front);
    if (!said || !slot || this.disposed) return false;
    this.log(slot, 'asked', about.rules === undefined ? said : `(rule set ${about.rules}) ${said}`);
    const context = lobbyContext({ rules: about.rules, notes: about.notes });
    // What the player says themselves ends a pause; a rule set's wake does not.
    if (slot.paused && about.rules === undefined && slot.waiting.length === 0 && !isBusy(viewOf(slot).status) && !isDown(slot)) {
      slot.paused = false;
      slot.interrupted = false;
    }
    const now = !slot.paused && slot.waiting.length === 0 && this.connected && this.reachable(slot.source) && !slot.parked;
    if (now && this.send(slot, said, context)) {
      this.changed(slot);
      return true;
    }
    if (slot.waiting.length >= MAX_WAITING) return false;
    slot.waiting.push({ text: said, context });
    this.changed(slot);
    this.drain(slot);
    return true;
  }

  // --- What the player presses.

  private turnTo(slot: Slot): void {
    const before = this.frontSlot;
    this.front = slot.key;
    // Who is in front is written at once: a page that is reloaded right after may not get to write it.
    if (before && before !== slot) this.save(before, true);
    slot.usedAt = Date.now();
  }

  /** What the one turned to last said, and how it is. */
  private show(slot: Slot): void {
    this.opts.callbacks.onAgentReply?.(slot.lastReply ?? { turn: 0, text: '', done: true });
    this.changed(slot, true);
  }

  private bring(slot: Slot): void {
    if (slot.key === this.front) return;
    this.turnTo(slot);
    if (slot.parked) void this.launch(slot);
    this.show(slot);
  }

  private hasRoom(): boolean {
    if (this.slots.length < MAX_INSTANCES) return true;
    this.note(`${MAX_INSTANCES} stand in the room already. Put one away before you add another.`);
    return false;
  }

  frontConvo(key: string): boolean {
    const slot = this.connected ? this.slot(key) : undefined;
    if (!slot) return false;
    this.bring(slot);
    return true;
  }

  cancelAgent(): boolean {
    return this.connected && (this.frontSlot?.session?.cancel() ?? false);
  }

  restartAgent(): boolean {
    const slot = this.connected ? this.frontSlot : undefined;
    if (!slot || !isDown(slot)) return false;
    slot.paused = false;
    void this.restart(slot);
    return true;
  }

  stopConvo(key?: string): boolean {
    const slot = this.connected ? this.slot(key ?? this.front) : undefined;
    if (!slot) return false;
    if (isDown(slot)) return true;
    slot.paused = true;
    if (slot.session?.busy) {
      slot.interrupted = true;
      slot.session.cancel();
    }
    this.changed(slot, true);
    return true;
  }

  resumeConvo(key?: string): boolean {
    const slot = this.connected ? this.slot(key ?? this.front) : undefined;
    if (!slot) return false;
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
      void this.restart(slot);
    } else if (interrupted && empty) {
      goOn();
    }
    this.changed(slot);
    this.drain(slot);
    return true;
  }

  answerPermission(id: string, optionId?: string): boolean {
    return this.connected && (this.frontSlot?.session?.answerPermission(id, optionId) ?? false);
  }

  convoOfMcpTag(tag: string): string | null {
    return this.slots.find((s) => s.session?.mcpTag === tag)?.key ?? null;
  }

  // --- What the page asks of one conversation, and the personas' own.

  agentOf(convo: string): AgentRef | null {
    const slot = this.slot(convo);
    return slot ? agentRef(slot) : null;
  }

  instanceOf(convo: string): Omit<Mover, 'guest'> | null {
    const slot = this.slot(convo);
    if (!slot) return null;
    const { persona } = slot;
    return { id: persona.id, version: persona.version, rev: persona.recipe?.rev ?? 0, persona: persona.name, name: nameOf(slot) };
  }

  busy(convo: string): boolean {
    const slot = this.slot(convo);
    return slot !== undefined && (isBusy(viewOf(slot).status) || slot.waiting.length > 0);
  }

  cancelConvo(convo: string): void {
    this.slot(convo)?.session?.cancel();
  }

  async openPersona(source: string, talk: PersonaTalk, front: boolean, wish: StartWish = {}): Promise<string> {
    await this.attach();
    if (!this.connected || !this.sources.some((s) => s.id === source)) throw new Error('that agent is not offered here');
    // Asked before anything is decided: from here to the new slot, no other start may come between.
    const running = await this.running();
    const there = wish.instance === undefined ? undefined : this.slot(wish.instance);
    if (there) {
      if (front) this.bring(there);
      return there.key;
    }
    const replaced = wish.refresh === undefined ? null : findReplaceable(this.records, this.slots, talk, wish.refresh);
    const kept = replaced ? undefined : keptRecord(this.records, this.slots, source, talk, wish);
    if (wish.instance !== undefined && !kept) throw new Error('that one cannot be brought back');
    // One that is in the room leaves it for its successor, so there is room.
    if (!replaced?.slot && !this.hasRoom()) throw new Error('there is no room for one more');
    const live = kept?.live && running.includes(kept.live.handle_id) ? kept.live : null;
    const slot = this.makeSlot(kept?.id ?? null, source, talk);
    if (replaced) {
      applySuccession(
        {
          records: this.records,
          slots: this.slots,
          getFront: () => this.front,
          setFront: (key) => (this.front = key),
          closeSlot: (old) => this.closeSlot(old),
          onSuccessor: this.opts.onSuccessor,
        },
        replaced,
        slot,
        wish.bring ?? { memory: true, history: false },
      );
    }
    slot.fresh = !slot.prompted;
    // Standing one up again starts it afresh: what was stopped, or waited, when it left is not taken up.
    if (!live) Object.assign(slot, { paused: false, interrupted: false, waiting: [] });
    // In front before anything of it is told: a question it has is asked of the player who looks at it.
    if (front) this.turnTo(slot);
    const goOn = kept && live ? this.takeLive(slot, kept.id, live) : null;
    const launching = goOn ? null : this.launch(slot);
    // There in the room, whether or not it is turned to.
    if (front) this.show(slot);
    else this.publish();
    const ready = await (goOn ? goOn() : launching);
    if (!this.slots.includes(slot)) throw new Error('it was stopped');
    if (!ready) {
      const why = viewOf(slot).error?.message;
      this.closePersona(slot.key);
      throw new Error(why ?? 'its agent did not start');
    }
    return slot.key;
  }

  putAway(): PutAway[] {
    return listPutAway(this.records, this.slots);
  }

  standing(): Standing[] | null {
    if (!this.connected || !this.loaded) return null;
    return standingRecords(this.records, this.slots, (source) => this.reachable(source)).filter((s) => this.stood.has(s.key));
  }

  closePersona(convo: string): void {
    const slot = this.slot(convo);
    if (!slot) return;
    const inFront = slot.key === this.front;
    if (inFront) this.front = null;
    this.closeSlot(slot);
    // The one the player turned to last takes its place in front.
    const next = inFront ? [...this.slots].sort((a, b) => b.usedAt - a.usedAt)[0] : undefined;
    if (next) this.bring(next);
    else this.publish();
  }

  // --- Coming and going.

  attach(): Promise<void> {
    this.wanted = true;
    this.attaching ??= this.takeUp().finally(() => {
      this.attaching = null;
    });
    return this.attaching;
  }

  private async takeUp(): Promise<void> {
    if (!this.connected || this.disposed) return;
    if (!this.loaded) {
      const prefs = await this.opts.storage.get('prefs', PREFS_KEY);
      if (prefs) this.prefs = prefs;
      await this.records.load();
      this.serial = Math.max(this.serial, this.prefs.conversations ?? 0, this.records.claimKeys());
      this.adoptPlain();
      this.stood = new Set(standingRecords(this.records, [], () => true).map((s) => s.key));
      this.loaded = true;
    }
    this.sources = agentSources(this.opts.transport.manifest, this.prefs.agent);
    if (this.slots.length) await this.reconnect(await this.running());
    this.publish();
  }

  /**
   * Conversations an earlier page kept of an agent alone become the Assistant's, so that nothing is lost. One
   * that was running or in the room stands there again (`standing`).
   */
  private adoptPlain(): void {
    const { adopt } = this.opts;
    if (!adopt) return;
    for (const record of this.records.plain()) {
      // Nothing was asked in it: there is nothing to keep.
      if (record.prompted === false) {
        this.records.delete(record.id);
        continue;
      }
      const recipe = adopt(record.source);
      this.records.put({
        ...record,
        key: record.key ?? this.newKey(),
        // Archived, in the words of before: put away.
        archived: false,
        persona: { id: recipe.id, version: '', recipe },
        ...(record.live ? { standing: true } : {}),
      });
    }
  }

  private async running(): Promise<string[]> {
    return (await this.opts.transport.request<'exec.list'>({ type: 'exec.list' })).handles.map((h) => h.handle_id);
  }

  private reachable(source: string): boolean {
    return this.sources.some((s) => s.id === source);
  }

  /** A further bridge came or went: its agents with it, while the first one stayed connected. */
  private async takeSources(): Promise<void> {
    if (!this.connected || !this.loaded || this.disposed) return;
    const before = this.sources;
    this.sources = agentSources(this.opts.transport.manifest, this.prefs.agent);
    const arrived = new Set(this.sources.filter((s) => !before.some((b) => b.id === s.id)).map((s) => s.id));
    this.dropRetired();
    if (arrived.size) await this.reconnect(await this.running(), arrived);
    this.publish();
  }

  /** What was open of a bridge that was taken away is closed; what is kept of it stays. */
  private dropRetired(): void {
    const { retired } = this.opts;
    if (!retired) return;
    for (const slot of this.slots.filter((s) => retired(s.source))) {
      if (slot.key === this.front) this.front = null;
      this.closeSlot(slot);
    }
  }

  /**
   * The connection to the bridge was lost and is back: the processes have kept their output. `only`:
   * the agents whose bridge is back; else all that can be reached, the others have theirs later.
   */
  private async reconnect(running: readonly string[], only?: ReadonlySet<string>): Promise<void> {
    for (const slot of [...this.slots]) {
      if (only ? !only.has(slot.source) : slot.source.includes('/') && !this.reachable(slot.source)) continue;
      const { channel, session } = slot;
      if (channel && session && session.status !== 'error') {
        if (running.includes(channel.handleId)) await this.replay(channel, session);
        else session.lost('it did not outlive the connection');
      }
      if (session) this.opts.callbacks.onTrace?.(slot.key, session.trace(), true);
      this.drain(slot);
    }
  }

  private async replay(channel: ExecChannel, session: AcpSession): Promise<void> {
    try {
      const { truncated } = await channel.attach();
      if (truncated) console.warn('some of what was said while the page was away is lost');
    } catch (e) {
      session.lost(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * Goes on with the process that ran a conversation before the page was loaded again. What it is takes
   * place at once; what was missed comes with the returned step.
   */
  private takeLive(slot: Slot, id: string, live: LiveState): () => Promise<boolean> {
    const channel = ExecChannel.of(this.router, live.handle_id, live.seq);
    const session = this.session(slot, channel, live.tag);
    session.restore(id, live);
    return async () => {
      await this.replay(channel, session);
      this.changed(slot);
      this.drain(slot);
      return true;
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.saveAll();
    this.records.flush();
    this.disposed = true;
    clearInterval(this.parker);
    this.off();
    this.offManifest?.();
    // The processes stay for the next page, within their grace time.
    for (const slot of this.slots) slot.session?.detach();
    this.router.dispose();
  }
}
