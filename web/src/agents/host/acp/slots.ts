/**
 * The hosted agent of the page: which agent is in use, its open conversations (each with a process of
 * its own), the requests that wait for them, and what the page is told. All of it is here:
 * the bridge only runs the processes.
 */
import type { AgentConfigSelector, HostedAgent, ProvidersState } from '../../../agentUi/types.ts';
import type { Bring, PutAway, StartWish } from '../../../persona/instances.ts';
import type { AgentRef, SessionState } from '../../../world/agentChat.ts';
import { MAX_SESSIONS, type AgentSessions, type SessionInfo } from '../../../world/agentChat.ts';
import { CLASSIFIER_MODE, confirmWords, type PermissionChoice } from '../../../agentUi/permissionModes.ts';
import type { PermissionWish } from '../../../agentUi/hostedView.ts';
import type { Mover } from '../moveGate.ts';
import type { McpIngressManifest } from '../../../minimalBridge/wire.ts';
import type { AcpCallbacks, AcpHost, MinimalBridgePrefs, MinimalStorage, MinimalTransport } from '../../../minimalBridge/contracts.ts';
import { ExecChannel, ExecRouter, openHttpChannel, openSocketChannel, type LineChannel } from './client.ts';
import { agentSources, providersState, type AgentSource, type ConfigKind } from './options.ts';
import { anyUnasked, chosenMode, ModeConfirm, modesOf, optionOf, pickerOf, withAllAsking, withChoice, withModes } from './modeChoice.ts';
import { introductionOf, lobbyContext, withContext } from './prompts.ts';
import { openSetup, playerInstructions, record, wire, type ActivityKind } from './setup.ts';
import { defaultPrefs, updatePrefs } from '../../../minimalBridge/storage.ts';
import { Records, type AcpRecord } from './records.ts';
import { Comeback } from './comeback.ts';
import { AcpSession, DEFAULT_TIMEOUTS, type LiveState, type PastLine, type SessionEvent, type Timeouts } from './session.ts';
import { agentRef, isBlank, isBusy, isDown, isUntouched, nameOf, newSlot, openConvo, personaOf, stateOf, viewOf, type PersonaTalk, type Slot } from './slot.ts';
import type { PlayerSide } from '../../../ui/guest.ts';
import {
  applySuccession,
  buildRecord,
  canReplaceActive,
  findReplaceable,
  forgetInstances,
  type Forgotten,
  isSafeToPark,
  takeUpRecord,
  listPutAway,
  recoverCandidates, adoptPlain, plainSources, renameInstance, retuneSlot } from './slotLifecycle.ts';

/**
 * So many instances are in the room at once, each with an agent process. One more takes the place of an
 * idle conversation of an agent; a persona that was stood up stays until it is put away.
 */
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
  onTurn?: (convo: string, phase: 'begin' | 'end', player?: PlayerSide) => void;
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
  prompt(text: string, about?: { rules?: string; convo?: string; notes?: readonly string[]; player?: PlayerSide }): boolean;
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

const random = (): string => Math.random().toString(36).slice(2, 10);

export function createAcpHost(opts: AcpHostOptions): MinimalAcpHost {
  return new Host(opts);
}

class Host implements MinimalAcpHost {
  private readonly router: ExecRouter;
  private readonly records: Records;
  private readonly comeback: Comeback;
  private readonly timeouts: Timeouts;
  private readonly confirm: ModeConfirm;
  private readonly off: () => void;
  private readonly parker: ReturnType<typeof setInterval> | undefined;
  private readonly idleParkMs: number;
  private prefs: MinimalBridgePrefs = defaultPrefs();
  private sources: AgentSource[] = [];
  private active: string | null = null;
  private slots: Slot[] = [];
  private front: string | null = null;
  private serial = 0;
  private counter = Date.now() % 1_000_000_000;
  /** The agent's own list of its conversations, as it last gave it. */
  private listed: SessionInfo[] = [];
  private loaded = false;
  private wanted = false;
  private attaching: Promise<void> | null = null;
  private readonly offManifest: (() => void) | undefined;
  /** Changes of the manifest, taken in one after the other. */
  private updating: Promise<void> = Promise.resolve();
  /** The player chose or asked something: from then, no other agent takes its place by itself. */
  private used = false;
  private disposed = false;
  private told = { agent: 'null', providers: '', sessions: 'null' };

  constructor(private readonly opts: AcpHostOptions) {
    this.router = new ExecRouter(opts.transport);
    this.records = new Records(opts.storage);
    this.comeback = new Comeback(this.records);
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
    this.confirm = new ModeConfirm(this.timeouts.confirm, () => this.publish());
    this.off = opts.transport.onState((state) => {
      if (state === 'connected' && this.wanted) this.attach().catch((e: unknown) => console.warn('the agent could not be taken up again', e));
      this.publish();
    });
    this.offManifest = opts.onManifest?.(() => {
      this.updating = this.updating
        .then(() => this.attaching)
        .then(() => this.takeSources())
        .catch((e: unknown) => console.warn('the agents of another bridge could not be taken up', e));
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

  get hostedAgent(): HostedAgent | null {
    const slot = this.connected ? this.frontSlot : undefined;
    if (!slot) return null;
    const agent = viewOf(slot);
    // Before the agent has said which modes it has: what it had last, with the one chosen.
    agent.permissions ??= pickerOf(this.prefs, slot.source);
    const { pending } = this.confirm;
    if (pending) agent.confirm = { id: pending.id, kind: 'permission_mode', title: confirmWords(pending.choice, pending.source === slot.source ? agent.name : pending.source) };
    return agent;
  }

  get anyUnasked(): boolean {
    return anyUnasked(this.prefs);
  }

  modesOf(source: string): PermissionChoice[] {
    const live = this.slots.find((s) => s.source === source && s.session)?.session?.permissionModes();
    return modesOf(this.prefs, source, live);
  }

  permissionsOf(source: string): AgentConfigSelector | null {
    if (!this.sources.some((s) => s.id === source)) return null;
    const options = this.modesOf(source);
    const chosen = chosenMode(this.prefs, source);
    const current = options.find((o) => o.id === chosen) ?? options.find((o) => !o.confirm) ?? options[0];
    return current ? { current: current.id, options: options.map(optionOf) } : null;
  }

  syncModes(): void {
    for (const slot of this.slots) slot.session?.syncMode();
  }

  get providers(): ProvidersState {
    return this.connected ? providersState(this.sources, this.active) : { active: null, providers: [] };
  }

  get canControlConvo(): boolean {
    return this.connected && this.active !== null;
  }

  get returning(): Promise<void> | null {
    return this.comeback.returning;
  }

  private titleOf(slot: Slot): string {
    return slot.title || this.records.get(slot.acpId ?? '')?.title || this.listed.find((s) => s.id === slot.acpId)?.title || '';
  }

  /** Every conversation known of the agent in use, the last changed first. */
  private allSessions(): Array<SessionInfo & { archived: boolean }> {
    if (this.active === null) return [];
    const rows = new Map<string, SessionInfo & { archived: boolean }>();
    for (const s of this.listed) {
      const record = this.records.get(s.id);
      // The agent knows nothing of personas, and lists theirs with its own.
      if (!record?.persona && !record?.forgotten) rows.set(s.id, { ...s, archived: record?.archived === true });
    }
    for (const r of this.records.of(this.active)) {
      if (!r.prompted) continue;
      const known = rows.get(r.id);
      rows.set(r.id, {
        id: r.id,
        title: r.title || known?.title || '',
        changedMs: Math.max(r.updated_ms, known?.changedMs ?? 0),
        archived: r.archived,
      });
    }
    return [...rows.values()].sort((a, b) => b.changedMs - a.changedMs);
  }

  get sessions(): AgentSessions | null {
    if (!this.connected || this.active === null || this.slots.length === 0) return null;
    const all = this.allSessions();
    const row = (s: SessionInfo): SessionInfo => {
      const open = this.slots.find((x) => x.acpId === s.id);
      return { id: s.id, title: s.title, changedMs: s.changedMs, ...(open ? { state: stateOf(open) } : {}) };
    };
    const rows = all.filter((s) => !s.archived).map(row);
    // A new one is not among them before it was asked something. In front it is "a new conversation";
    // behind, it needs a row to come back by.
    for (const slot of this.slots) {
      // A persona's is listed by the page, from `open`; another agent's is not among this one's.
      if (slot.persona || slot.source !== this.active || slot.key === this.front || slot.acpId === null || all.some((s) => s.id === slot.acpId)) continue;
      rows.unshift({ id: slot.acpId, title: 'New conversation', changedMs: slot.updatedMs, state: stateOf(slot) });
    }
    const sessions = rows.slice(0, MAX_SESSIONS);
    const front = this.frontSlot;
    return {
      sessions,
      current: sessions.find((s) => s.id === front?.acpId)?.id ?? null,
      // Also where no agent can load one: with false the page takes the program for one to talk to, with a body.
      can: this.opts.personasOnly === true || this.slots.some((s) => s.session?.canLoad === true) || this.slots.length > 1,
      open: this.slots.map((s) => openConvo(s, this.titleOf(s))),
      front: this.front,
      archived: all.filter((s) => s.archived).slice(0, MAX_SESSIONS).map(row),
      canArchive: true,
    };
  }

  /** Tells the page what has changed. */
  private publish(): void {
    if (this.disposed) return;
    const { callbacks } = this.opts;
    const providers = this.providers;
    const agent = this.hostedAgent;
    const sessions = this.sessions;
    const now = { agent: JSON.stringify(agent), providers: JSON.stringify(providers), sessions: JSON.stringify(sessions) };
    const before = this.told;
    this.told = now;
    if (now.providers !== before.providers) callbacks.onProviders?.(providers);
    if (now.agent !== before.agent) callbacks.onHostedAgent?.(agent);
    if (now.sessions !== before.sessions) callbacks.onSessions?.(sessions);
  }

  // --- What is kept.

  private save(slot: Slot, now = false): void {
    if (slot.acpId === null || !this.slots.includes(slot)) return;
    // One that only stands in until the one that had the front is back is not written down as front.
    const front = slot.key === this.front && !this.comeback.pending;
    const record = buildRecord(slot, this.titleOf(slot), front, this.records.get(slot.acpId), slot.session?.snapshot() ?? null);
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

  private makeSlot(acpId: string | null, source = this.active ?? '', persona?: PersonaTalk): Slot {
    const record = acpId === null ? undefined : this.records.get(acpId);
    const kept = record?.key !== undefined && !this.slot(record.key) ? record.key : null;
    const slot = newSlot(kept ?? this.newKey(), source, acpId);
    if (persona) slot.persona = persona;
    // It keeps its number where no other in the room has it.
    const taken = new Set(this.slots.filter((s) => personaOf(s) === personaOf(slot)).map((s) => s.nth));
    for (slot.nth = record?.nth ?? 1; taken.has(slot.nth); ) slot.nth += 1;
    if (record) {
      slot.title = record.title ?? '';
      slot.prompted = record.prompted ?? true;
      slot.paused = record.paused ?? false;
      slot.interrupted = record.interrupted ?? false;
      slot.waiting = [...(record.waiting ?? [])];
      slot.updatedMs = record.updated_ms;
      if (record.place !== undefined) slot.place = record.place;
      if (record.label !== undefined) slot.label = record.label;
      // Whose turn was running when the page was left: the friend's stays theirs.
      if (record.player !== undefined) slot.player = record.player;
    }
    this.slots.splice(this.comeback.placeIn(this.slots, slot.key), 0, slot);
    return slot;
  }

  /** What its persona sets. The plain persona of an agent goes by what the player chose for that agent. */
  private settingsOf(slot: Slot): { introduction?: string | undefined; model?: string | undefined; effort?: string | undefined; mode: () => string | null } {
    const { persona } = slot;
    const introduction = introductionOf(persona, [playerInstructions(slot.source), this.opts.about?.(slot.key) ?? ''].filter(Boolean).join('\n'));
    const friends = (): boolean => this.slot(slot.key)?.player === 'friend';
    // The owner's choice for this agent (Bridge, Configure): everything that runs on it, but never in a turn of
    // the friend's, which is asked about.
    const ofAgent = (): string | null => (friends() ? null : chosenMode(this.prefs, slot.source));
    // A persona runs in a mode of its own where its owner allowed it one.
    if (persona) {
      const raw = persona.mode;
      // A function asks the approvals itself; a plain mode is the owner's own, so it does not reach a friend's turn.
      const own = typeof raw === 'function' ? raw : () => (friends() ? null : raw);
      return { introduction, model: persona.model, effort: persona.effort, mode: () => own() ?? ofAgent() };
    }
    const chosen = this.prefs.agent === slot.source ? this.prefs : undefined;
    return { introduction, model: chosen?.model, effort: chosen?.effort, mode: ofAgent };
  }

  private session(slot: Slot, channel: LineChannel, tag: string): AcpSession {
    slot.channel = channel instanceof ExecChannel ? channel : null;
    const { introduction, model, effort, mode } = this.settingsOf(slot);
    const session: AcpSession = new AcpSession(channel, {
      introduction,
      name: slot.source,
      providerId: slot.source,
      ingress: this.opts.mcpIngressFor ? this.opts.mcpIngressFor(slot.source) : this.opts.transport.manifest?.mcp_ingress,
      tag,
      timeouts: this.timeouts,
      defaultModel: model,
      defaultEffort: effort,
      mode,
      tap: (to, line) => wire(nameOf(slot), to, line),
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
          // A persona's instance goes on in the new session: the old one is not another instance.
          if (slot.persona && before !== null && before !== slot.acpId) this.records.delete(before);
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
    this.comeback.left(slot.key);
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
      case 'changed': {
        // What it offers is kept, to be chosen among before it has started the next time.
        const offered = slot.session?.permissionModes() ?? [];
        if (withModes(this.prefs, slot.source, offered)) this.savePrefs((prefs) => withModes(prefs, slot.source, offered) ?? prefs);
        this.onStatus(slot);
        break;
      }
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
      this.note(`${nameOf(slot)} needs your OK`);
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
    this.refresh(slot);
  }

  private refresh(slot: Slot): void {
    slot.session
      ?.list()
      .then((rows) => {
        if (!rows || slot.source !== this.active) return;
        this.listed = rows.map((r) => ({ id: r.id, title: r.title, changedMs: r.updated_ms }));
        this.publish();
      })
      .catch((e: unknown) => console.warn('the conversations could not be listed', e));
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
    if (this.send(slot, next.text, next.context, next.player)) this.changed(slot);
    else slot.waiting.unshift(next);
  }

  private send(slot: Slot, text: string, context: string, player?: PlayerSide): boolean {
    const before = slot.prompted;
    // Set first as well: what the turn asks at once is decided by whom it is from.
    slot.player = player;
    // Set first: what the turn says at once is saved with it.
    slot.prompted = true;
    slot.title ||= text === CONTINUE_TEXT ? '' : text.replace(/\s+/g, ' ').slice(0, 80);
    slot.activeAt = Date.now();
    slot.updatedMs = Date.now();
    if (slot.session?.prompt(withContext(text, context))) {
      this.opts.onTurn?.(slot.key, 'begin', player);
      return true;
    }
    slot.prompted = before;
    return false;
  }

  prompt(text: string, about: { rules?: string; convo?: string; notes?: readonly string[]; player?: PlayerSide } = {}): boolean {
    const said = text.trim().slice(0, MAX_REQUEST_CHARS);
    const slot = this.slot(about.convo ?? this.front);
    if (!said || !slot || this.disposed) return false;
    this.used ||= about.rules === undefined;
    this.log(slot, 'asked', about.rules === undefined ? said : `(rule set ${about.rules}) ${said}`);
    const { player } = about;
    const context = lobbyContext({ rules: about.rules, notes: about.notes, player });
    // What the player says themselves ends a pause; a rule set's wake does not.
    if (slot.paused && about.rules === undefined && slot.waiting.length === 0 && !isBusy(viewOf(slot).status) && !isDown(slot)) {
      slot.paused = false;
      slot.interrupted = false;
    }
    const now = !slot.paused && slot.waiting.length === 0 && this.connected && this.reachable(slot.source) && !slot.parked;
    if (now && this.send(slot, said, context, player)) {
      this.changed(slot);
      return true;
    }
    if (slot.waiting.length >= MAX_WAITING) return false;
    slot.waiting.push({ text: said, context, ...(player ? { player } : {}) });
    this.changed(slot);
    this.drain(slot);
    return true;
  }

  // --- What the player presses.

  private bring(slot: Slot): void {
    if (slot.key === this.front) return;
    const before = this.frontSlot;
    this.front = slot.key;
    // A new one in which nothing was asked is not kept.
    // Who is in front is written at once: a page that is reloaded right after may not get to write it later.
    if (before && isBlank(before)) this.closeSlot(before);
    else if (before) this.save(before, true);
    slot.usedAt = Date.now();
    // The list and the agent shown are those of the one the player turned to.
    if (!slot.persona && slot.source !== this.active) {
      this.active = slot.source;
      this.listed = [];
      this.refresh(slot);
    }
    if (slot.parked) void this.launch(slot);
    this.opts.callbacks.onAgentReply?.(slot.lastReply ?? { turn: 0, text: '', done: true });
    this.changed(slot, true);
  }

  /** Makes room for one more instance: the conversation left alone longest that has nothing to do goes. */
  private makeRoom(): boolean {
    if (this.slots.length < MAX_INSTANCES) return true;
    const idle = this.slots
      .filter((s) => !s.persona && !s.paused && s.key !== this.front && s.waiting.length === 0 && !isBusy(viewOf(s).status))
      .sort((a, b) => a.usedAt - b.usedAt)[0];
    if (!idle) {
      this.note('The room is full. Put one away first.');
      return false;
    }
    this.closeSlot(idle);
    return true;
  }

  openSession(id: string | null): boolean {
    if (!this.connected || this.active === null || this.opts.personasOnly) return false;
    this.used = true;
    const open = this.slots.find((s) => (id === null ? isBlank(s) && s.source === this.active : s.acpId === id));
    if (open) {
      this.bring(open);
      return true;
    }
    if (id !== null && !this.allSessions().some((s) => s.id === id)) return false;
    if (!this.makeRoom()) return false;
    const slot = this.makeSlot(id);
    void this.launch(slot);
    this.bring(slot);
    return true;
  }

  frontConvo(key: string): boolean {
    const slot = this.connected ? this.slot(key) : undefined;
    if (!slot) return false;
    this.comeback.giveUp();
    this.bring(slot);
    return true;
  }

  archiveSession(id: string, archived: boolean): boolean {
    const known = this.allSessions().find((s) => s.id === id);
    if (!this.connected || this.active === null || !known || known.archived === archived) return false;
    const open = archived ? this.slots.find((s) => s.acpId === id) : undefined;
    if (open && (open.waiting.length > 0 || isBusy(viewOf(open).status))) {
      return false;
    }
    if (open) this.save(open);
    const record = this.records.get(id) ?? { id, source: this.active, archived, updated_ms: known.changedMs, prompted: true, title: known.title };
    this.records.put({ ...record, archived }, true);
    if (open) {
      if (open.key === this.front) this.openSession(null);
      this.closeSlot(open);
    }
    this.publish();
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

  selectProvider(id: string): boolean {
    if (!this.connected || !this.sources.some((s) => s.id === id)) return false;
    this.used = true;
    const front = this.frontSlot;
    if (id === this.active && front && !isDown(front)) {
      this.publish();
      return true;
    }
    const there = this.slots.filter((s) => !s.persona && s.source === id && !isDown(s)).sort((a, b) => b.usedAt - a.usedAt)[0];
    if (!there && !this.makeRoom()) return false;
    // Those in the room stay. One of this agent that is down is opened anew.
    for (const slot of [...this.slots]) if (!slot.persona && slot.source === id && isDown(slot)) this.closeSlot(slot);
    const before = this.frontSlot;
    if (before && before !== there && isBlank(before)) this.closeSlot(before);
    else if (before) this.save(before);
    this.listed = [];
    this.active = id;
    this.prefer(id);
    if (there) this.bring(there);
    else this.openFront();
    return true;
  }

  /** The agent the next page starts with. A model or effort chosen for one agent means nothing to another. */
  private prefer(agent: string): void {
    if (this.prefs.agent !== agent) this.savePrefs(({ model: _model, effort: _effort, ...rest }) => ({ ...rest, agent }));
  }

  setAgentConfig(kind: ConfigKind, value: string): boolean {
    const slot = this.connected ? this.frontSlot : undefined;
    const session = slot?.session;
    // During a turn the session keeps it and asks for it when the turn has ended.
    if (!slot || !session || !['idle', 'working', 'waiting-permission'].includes(session.status)) return false;
    session
      .setConfig(kind, value)
      .then((done) => {
        // A persona's own are not changed from its conversation.
        if (!done || slot.persona) return;
        this.prefer(slot.source);
        this.savePrefs((prefs) => ({ ...prefs, [kind]: value }));
      })
      .catch((e: unknown) => console.warn('the agent could not be configured', e));
    return true;
  }

  get waitingNote(): string {
    const slot = this.slots.find((s) => s.session?.waitingConfig.length);
    return slot?.session ? `${nameOf(slot)} takes the new ${slot.session.waitingConfig.join(' and ')} when its turn ends.` : '';
  }

  answerPermission(id: string, optionId?: string): boolean {
    return this.connected && (this.frontSlot?.session?.answerPermission(id, optionId) ?? false);
  }

  /**
   * The owner chooses a permission mode for the agent in front (`mode`), answers the confirmation of one
   * (`id`), or has every agent ask again (`on: false`). A mode that does not ask about everything goes on
   * only with the confirmation, which is shown on the agent's window.
   */
  setPermissionMode({ on, id, permissionId, mode }: PermissionWish): boolean {
    if (!this.connected) return false;
    const front = this.frontSlot;
    if (!on) {
      // A no to the confirmation changes nothing else.
      if (this.confirm.pending) this.confirm.drop();
      else this.savePrefs(withAllAsking);
    } else if (id !== undefined) {
      const taken = this.confirm.take(id);
      if (!taken) return false;
      this.savePrefs((prefs) => withChoice(prefs, taken.source, taken.choice));
      if (permissionId !== undefined) front?.session?.allowWaiting(permissionId);
    } else {
      // Without a mode: the agent's own `auto` one, which the old switch stands for.
      return front !== undefined && this.choosePermission(front.source, mode ?? CLASSIFIER_MODE);
    }
    // Every agent that runs follows it now, not at its next start.
    this.syncModes();
    this.publish();
    return true;
  }

  choosePermission(source: string, mode: string): boolean {
    const choice = this.connected ? this.modesOf(source).find((m) => m.id === mode) : undefined;
    if (!choice) return false;
    if (!choice.confirm) {
      this.confirm.drop();
      this.savePrefs((prefs) => withChoice(prefs, source, choice));
      this.syncModes();
    } else {
      // The question is shown on the window of the agent in front, which has to be one that could ask something.
      const status = this.frontSlot ? viewOf(this.frontSlot).status : 'stopped';
      if (status !== 'idle' && status !== 'working' && status !== 'waiting-permission') return false;
      this.confirm.ask(source, choice);
    }
    this.publish();
    return true;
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
    return { id: personaOf(slot), version: persona?.version ?? '', rev: persona?.recipe?.rev ?? 0, persona: persona?.name ?? viewOf(slot).name, name: nameOf(slot) };
  }

  busy(convo: string): boolean {
    const slot = this.slot(convo);
    return slot !== undefined && (isBusy(viewOf(slot).status) || slot.waiting.length > 0);
  }

  stateOfConvo(convo: string): SessionState | undefined {
    const slot = this.slot(convo);
    return slot ? stateOf(slot) : undefined;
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
      if (front) {
        this.comeback.giveUp();
        this.bring(there);
      }
      return there.key;
    }
    const replaced = wish.refresh === undefined ? null : findReplaceable(this.records, this.slots, talk, wish.refresh);
    const kept = replaced ? undefined : takeUpRecord(this.records, this.slots, source, talk, wish);
    if (wish.instance !== undefined && !kept) throw new Error('that one cannot be brought back');
    // One that is in the room leaves it for its successor, so there is room.
    if (!replaced?.slot && !this.makeRoom()) throw new Error('there is no room for one more');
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
    const resume = async (id: string, process: LiveState): Promise<boolean> => {
      await this.takeLive(slot, id, process);
      this.drain(slot);
      return true;
    };
    const awaited = this.comeback.awaits(wish.instance);
    const launched = kept && live ? resume(kept.id, live) : this.launch(slot);
    // One that comes back by itself (`quiet`) takes the front only if it had it, or nobody has it yet.
    if (front) {
      if (awaited) this.comeback.taken();
      else if (!wish.quiet) this.comeback.giveUp();
      if (awaited || !wish.quiet || this.front === null) this.bring(slot);
      else this.publish();
    }
    const ready = await launched;
    if (awaited) this.comeback.arrived();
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

  plain(): string[] {
    return plainSources(this.records);
  }

  adopt(source: string, persona: NonNullable<AcpRecord['persona']>): void {
    adoptPlain(this.records, source, persona);
    this.publish();
  }

  rename(convo: string, name: string): void {
    renameInstance(this.records, this.slot(convo), convo, name);
    this.publish();
  }

  async retune(convo: string, pick: { model?: string | undefined; effort?: string | undefined }): Promise<boolean> {
    const slot = this.slot(convo);
    return slot !== undefined && (await retuneSlot(slot, pick));
  }

  forget(convo?: string): Forgotten {
    const deps = { records: this.records, slots: this.slots, getFront: () => this.front, setFront: (key: string | null) => (this.front = key), closeSlot: (slot: Slot) => this.closeSlot(slot) };
    const gone = forgetInstances(deps, convo);
    if (this.front === null) this.openFront();
    else this.publish();
    return gone;
  }

  closePersona(convo: string): void {
    const slot = this.slot(convo);
    if (!slot?.persona) return;
    const inFront = slot.key === this.front;
    if (inFront) this.front = null;
    this.closeSlot(slot);
    if (inFront) this.openFront();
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
      this.comeback.expect();
      this.loaded = true;
    }
    this.sources = agentSources(this.opts.transport.manifest, this.prefs.agent);
    const wanted = this.prefs.agent;
    this.active ??= this.sources.find((s) => s.id === wanted)?.id ?? this.sources[0]?.id ?? null;
    const running = await this.running();
    if (this.slots.length) await this.reconnect(running);
    else if (this.active !== null && this.reachable(this.active)) await this.recover(running);
    this.publish();
    const front = this.frontSlot;
    if (front) this.refresh(front);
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
    const running = await this.running();
    if (arrived.size) await this.reconnect(running, arrived);
    const wanted = this.prefs.agent;
    // The one the player chose last takes the place of what stood in for it while its bridge was away.
    if (wanted !== undefined && arrived.has(wanted) && this.active !== wanted && canReplaceActive(this.used, this.slots)) {
      for (const slot of [...this.slots]) if (isBlank(slot)) this.closeSlot(slot);
      if (!this.frontSlot?.persona) this.front = null;
      this.listed = [];
      this.active = wanted;
    }
    this.active ??= this.sources.find((s) => s.id === wanted)?.id ?? this.sources[0]?.id ?? null;
    if (this.active !== null && this.reachable(this.active) && !this.slots.some((s) => !s.persona && s.source === this.active)) await this.recover(running);
    this.publish();
    const front = this.frontSlot;
    if (front) this.refresh(front);
  }

  /** What was open of a bridge that was taken away is closed; what is kept of it stays. */
  private dropRetired(): void {
    const { retired } = this.opts;
    if (!retired) return;
    for (const slot of this.slots.filter((s) => retired(s.source))) {
      if (slot.key === this.front) this.front = null;
      this.closeSlot(slot);
    }
    if (this.active !== null && retired(this.active)) {
      this.active = null;
      this.listed = [];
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
      if (truncated) console.warn('some of what the agent said while the page was away is lost');
    } catch (e) {
      session.lost(e instanceof Error ? e.message : String(e));
    }
  }

  /** A page that was just loaded, or an agent that is within reach again: goes on with what was left. */
  private async recover(running: readonly string[]): Promise<void> {
    const open = this.opts.personasOnly ? [] : recoverCandidates(this.records, this.slots, running, (source) => this.reachable(source), MAX_INSTANCES);
    for (const record of open) {
      const live = record.live;
      if (!live) continue;
      const slot = this.makeSlot(record.id, record.source);
      slot.fresh = !slot.prompted;
      if (record.front) {
        this.front = slot.key;
        this.active = record.source;
      }
      await this.takeLive(slot, record.id, live);
    }
    if (this.front === null) this.openFront();
    for (const slot of this.slots) this.drain(slot);
  }

  /** Goes on with the process that ran a conversation before the page was loaded again. */
  private async takeLive(slot: Slot, id: string, live: LiveState): Promise<void> {
    const channel = ExecChannel.of(this.router, live.handle_id, live.seq);
    const session = this.session(slot, channel, live.tag);
    session.restore(id, live);
    await this.replay(channel, session);
  }

  /** Puts a conversation in front: the one the player was in last, or a new one. */
  private openFront(): void {
    if (this.opts.personasOnly) {
      this.front = [...this.slots].sort((a, b) => b.usedAt - a.usedAt)[0]?.key ?? null;
      const next = this.frontSlot;
      if (next) this.save(next, true);
    }
    if (this.active === null || this.opts.personasOnly) {
      this.publish();
      return;
    }
    const kept = this.records.of(this.active).filter((r) => !r.archived);
    const last = kept.find((r) => r.front && r.prompted) ?? kept.find((r) => r.prompted);
    const open = this.slots.find((s) => s.acpId === last?.id);
    if (!open && !this.makeRoom()) return;
    const slot = open ?? this.makeSlot(last?.id ?? null);
    this.front = slot.key;
    if (!open) void this.launch(slot);
    this.publish();
  }

  dispose(): void {
    if (this.disposed) return;
    this.saveAll();
    this.records.flush();
    this.disposed = true;
    this.comeback.dispose();
    clearInterval(this.parker);
    this.confirm.drop();
    this.off();
    this.offManifest?.();
    // The processes stay for the next page, within their grace time.
    for (const slot of this.slots) slot.session?.detach();
    this.router.dispose();
  }
}
