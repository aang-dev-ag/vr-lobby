/**
 * The hosted agent of the page: which agent is in use, its open conversations (each with a process of
 * its own), which of them is in front, and what the page is told. The bridge only runs the processes.
 * What the page may ask of it is in hostContract.ts, how the processes are started in processes.ts, the
 * requests that wait in requests.ts, the permission modes in modeControl.ts, the list of conversations in
 * sessionList.ts.
 */
import type { AgentConfigSelector, HostedAgent, ProvidersState } from '../../../agentUi/types.ts';
import type { PutAway, StartWish } from '../../../persona/instances.ts';
import type { AgentRef, AgentSessions, SessionState } from '../../agentChat.ts';
import type { PermissionChoice } from '../../../agentUi/permissionModes.ts';
import type { PermissionWish } from '../../../agentUi/hostedView.ts';
import type { Mover } from '../moveGate.ts';
import type { MinimalBridgePrefs } from '../../../minimalBridge/contracts.ts';
import type { AcpHostOptions, MinimalAcpHost } from './hostContract.ts';
import { ModeControl } from './modeControl.ts';
import { agentSources, providersState, type AgentSource, type ConfigKind } from './options.ts';
import { Processes } from './processes.ts';
import type { PromptAbout } from './prompts.ts';
import { record, type ActivityKind } from './setup.ts';
import { defaultPrefs, updatePrefs } from '../../../minimalBridge/storage.ts';
import { Records, type AcpRecord } from './records.ts';
import { MAX_REQUEST_CHARS, Requests } from './requests.ts';
import { Comeback } from './comeback.ts';
import { DEFAULT_TIMEOUTS, type LiveState, type SessionEvent, type Timeouts } from './session.ts';
import { SessionList } from './sessionList.ts';
import { agentRef, isBlank, isBusy, isDown, isUntouched, nameOf, newSlot, personaOf, stateOf, viewOf, type PersonaTalk, type Slot } from './slot.ts';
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
/** As `MAX_SAY_CHARS` of agents/agentLink.ts. */
const MAX_SAY_CHARS = 500;
const DEFAULT_IDLE_PARK_MS = 15 * 60_000;
export const PREFS_KEY = 'prefs';

export function createAcpHost(opts: AcpHostOptions): MinimalAcpHost {
  return new Host(opts);
}

class Host implements MinimalAcpHost {
  private readonly records: Records;
  private readonly comeback: Comeback;
  private readonly timeouts: Timeouts;
  private readonly processes: Processes;
  private readonly requests: Requests;
  private readonly modes: ModeControl;
  private readonly list: SessionList;
  private readonly off: () => void;
  private readonly parker: ReturnType<typeof setInterval> | undefined;
  private readonly idleParkMs: number;
  private prefs: MinimalBridgePrefs = defaultPrefs();
  private sources: AgentSource[] = [];
  private active: string | null = null;
  private readonly slots: Slot[] = [];
  private front: string | null = null;
  private serial = 0;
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
    this.records = new Records(opts.storage);
    this.comeback = new Comeback(this.records);
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
    const { slots, records } = this;
    const connected = (): boolean => this.connected;
    const reachable = (source: string): boolean => this.reachable(source);
    const publish = (): void => this.publish();
    const changed = (slot: Slot, now?: boolean): void => this.changed(slot, now);
    const getPrefs = (): MinimalBridgePrefs => this.prefs;
    this.processes = new Processes({
      transport: opts.transport,
      slots,
      records,
      timeouts: this.timeouts,
      kindOf: (source) => this.sources.find((s) => s.id === source)?.kind,
      getPrefs,
      modeFor: (slot) => this.modes.modeFor(slot),
      isDisposed: () => this.disposed,
      onEvent: (slot, event) => this.onEvent(slot, event),
      changed,
      drain: (slot) => this.requests.drain(slot),
      publish,
      about: opts.about,
      mcpIngressFor: opts.mcpIngressFor,
    });
    this.requests = new Requests({
      slots,
      connected,
      reachable,
      launch: (slot) => this.processes.launch(slot),
      restart: (slot) => this.processes.restart(slot),
      changed,
      stillOpen: opts.stillOpen,
      onTurn: opts.onTurn,
    });
    this.modes = new ModeControl(
      {
        slots,
        connected,
        reachable,
        frontSlot: () => this.frontSlot,
        getPrefs,
        savePrefs: (change) => this.savePrefs(change),
        publish,
      },
      this.timeouts.confirm,
    );
    this.list = new SessionList({
      slots,
      records,
      getActive: () => this.active,
      getFront: () => this.front,
      personasOnly: opts.personasOnly === true,
      publish,
    });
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
    this.modes.show(agent, slot.source);
    return agent;
  }

  get anyUnasked(): boolean {
    return this.modes.anyUnasked;
  }

  modesOf(source: string): PermissionChoice[] {
    return this.modes.of(source);
  }

  permissionsOf(source: string): AgentConfigSelector | null {
    return this.modes.picker(source);
  }

  syncModes(): void {
    this.modes.sync();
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

  get sessions(): AgentSessions | null {
    return this.connected ? this.list.view() : null;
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
    const record = buildRecord(slot, this.list.titleOf(slot), front, this.records.get(slot.acpId), slot.session?.snapshot() ?? null);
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

  // --- Opening and closing.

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
      case 'changed':
        this.modes.keepOffered(slot);
        this.onStatus(slot);
        break;
      case 'sent':
        this.changed(slot, true);
        break;
      case 'reply':
        slot.activeAt = Date.now();
        if (front) callbacks.onAgentReply?.({ turn: event.turn, text: event.text, done: false, ...(event.thought ? { thought: true } : {}) });
        if (!event.thought) this.opts.onReplyPiece?.(slot.key, event.text, agentRef(slot), event.again);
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
    if (status === 'idle' && slot.waiting.length) queueMicrotask(() => this.requests.drain(slot));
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
    this.list.refresh(slot);
  }

  // --- Requests.

  prompt(text: string, about: PromptAbout = {}): boolean {
    const said = text.trim().slice(0, MAX_REQUEST_CHARS);
    const slot = this.slot(about.convo ?? this.front);
    if (!said || !slot || this.disposed) return false;
    this.used ||= about.rules === undefined;
    this.log(slot, 'asked', about.rules === undefined ? said : `(rule set ${about.rules}) ${said}`);
    return this.requests.take(slot, said, about);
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
      this.list.clear();
      this.list.refresh(slot);
    }
    if (slot.parked) void this.processes.launch(slot);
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
    if (id !== null && !this.list.all().some((s) => s.id === id)) return false;
    if (!this.makeRoom()) return false;
    const slot = this.makeSlot(id);
    void this.processes.launch(slot);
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
    const known = this.list.all().find((s) => s.id === id);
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
    void this.processes.restart(slot);
    return true;
  }

  stopConvo(key?: string): boolean {
    const slot = this.connected ? this.slot(key ?? this.front) : undefined;
    if (!slot) return false;
    this.requests.pause(slot);
    return true;
  }

  resumeConvo(key?: string): boolean {
    const slot = this.connected ? this.slot(key ?? this.front) : undefined;
    if (!slot) return false;
    this.requests.resume(slot);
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
    this.list.clear();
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

  setPermissionMode(wish: PermissionWish): boolean {
    return this.modes.set(wish);
  }

  choosePermission(source: string, mode: string): boolean {
    return this.modes.choose(source, mode);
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
      await this.processes.takeLive(slot, id, process);
      this.requests.drain(slot);
      return true;
    };
    const awaited = this.comeback.awaits(wish.instance);
    const launched = kept && live ? resume(kept.id, live) : this.processes.launch(slot);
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
    if (front) this.list.refresh(front);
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
      this.list.clear();
      this.active = wanted;
    }
    this.active ??= this.sources.find((s) => s.id === wanted)?.id ?? this.sources[0]?.id ?? null;
    if (this.active !== null && this.reachable(this.active) && !this.slots.some((s) => !s.persona && s.source === this.active)) await this.recover(running);
    this.publish();
    const front = this.frontSlot;
    if (front) this.list.refresh(front);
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
      this.list.clear();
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
        if (running.includes(channel.handleId)) await this.processes.replay(channel, session);
        else session.lost('it did not outlive the connection');
      }
      if (session) this.opts.callbacks.onTrace?.(slot.key, session.trace(), true);
      this.requests.drain(slot);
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
      await this.processes.takeLive(slot, record.id, live);
    }
    if (this.front === null) this.openFront();
    for (const slot of this.slots) this.requests.drain(slot);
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
    if (!open) void this.processes.launch(slot);
    this.publish();
  }

  dispose(): void {
    if (this.disposed) return;
    this.saveAll();
    this.records.flush();
    this.disposed = true;
    this.comeback.dispose();
    clearInterval(this.parker);
    this.modes.dispose();
    this.off();
    this.offManifest?.();
    // The processes stay for the next page, within their grace time.
    for (const slot of this.slots) slot.session?.detach();
    this.processes.dispose();
  }
}
