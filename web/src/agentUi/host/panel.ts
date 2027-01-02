/**
 * The panel of one conversation: its documents, what they compose to, its state and timers, and the
 * change that waits for keep or undo. All of it is kept in the `panels` store. It sends nothing itself:
 * [`PanelEnv`] shows it when it is the one in front.
 */
import { ID_IS, LIMITS, type PanelDoc, type PanelState, type WorldOp } from '../panelSchema.ts';
import type { Change } from '../types.ts';
import type { UiFrame, UiInput } from '../../agents/agentLink.ts';
import type { MinimalStorage, StoredPanel } from '../../minimalBridge/contracts.ts';
import { Changes, type Before } from './changes.ts';
import { compose, emptyComposed, LAYOUT_PATH, widgetPath, type Composed, type Files } from './composer.ts';
import { PanelStore, type Effect, type Origin, type Refusal } from './state.ts';
import { isId, jsonBytes, prefix, sanitizeText, validateLayout, validateWidget } from './validator.ts';
import { isObject, type Json } from '../../shared/json.ts';
import type { PlayerSide } from '../../ui/guest.ts';

/** Time and timers, so that a test can bring its own. */
export interface Clock {
  /** UTC milliseconds. */
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** What a press on a panel can ask of the world around it. */
export interface PanelEffects {
  /** A turn of the conversation's agent. False when there is none to take it, or it is busy. */
  prompt?: (text: string, about: { convo: string }) => boolean;
  /** Stops its turn. */
  cancel?: (convo: string) => void;
  /** A page op of `world.invoke`; it rejects when the page refuses it. */
  invoke?: (op: WorldOp, args: Record<string, unknown>, about: { convo: string }) => Promise<unknown>;
  /** A timer started with `wake` reached zero. */
  onTimerWake?: (convo: string, wake: { key: string; text: string; player?: PlayerSide }) => void;
}

export interface PanelEnv extends PanelEffects {
  storage: Pick<MinimalStorage, 'get' | 'put'>;
  clock: Clock;
  /** One sequence for all panels, so that a press never fits another conversation's panel. */
  nextRevision(): number;
  /** Shown when `panel` is in front. */
  frame(panel: Panel, frame: UiFrame): void;
  change(panel: Panel, change: Change | null): void;
  error(error: unknown): void;
}

/** A refusal of a tool call. */
export class PanelError extends Error {
  constructor(
    readonly code: 'invalid' | 'limit' | 'not_found' | 'unavailable',
    message: string,
  ) {
    super(message);
  }
}

export interface WriteResult {
  ok: true;
  revision: number;
  warnings: string[];
  node_count: number;
}

/** What the `panel` property of a [`StoredPanel`] holds. */
interface Documents {
  files: Json;
  timers?: Json;
}

function filesOf(panel: unknown): Files {
  const files = isObject(panel) && isObject(panel.files) ? panel.files : {};
  return new Map(Object.entries(files));
}

function checkDocument(doc: unknown): void {
  const bytes = jsonBytes(doc);
  if (bytes === null || bytes > LIMITS.file_bytes) {
    throw new PanelError('limit', `a document may be at most ${LIMITS.file_bytes} bytes as JSON, and not nested that deeply`);
  }
}

export class Panel {
  private files: Files = new Map();
  private composed: Composed = emptyComposed();
  private store = new PanelStore();
  private changes = new Changes();
  private revision = 0;
  private sentChange: Change | null = null;
  private timer: unknown = null;
  private writes: Promise<void> = Promise.resolve();
  private closed = false;
  loaded = false;
  /** False when what was stored could not be read: the panel is not to be used, or it would be lost. */
  readonly ready: Promise<boolean>;

  constructor(
    readonly convo: string,
    private readonly env: PanelEnv,
  ) {
    this.ready = env.storage.get('panels', convo).then(
      (stored) => {
        this.load(stored);
        return true;
      },
      (error: unknown) => {
        env.error(error);
        return false;
      },
    );
  }

  private load(stored: StoredPanel | undefined): void {
    const now = this.env.clock.now();
    const documents = isObject(stored?.panel) ? stored.panel : {};
    this.files = filesOf(documents);
    this.store = PanelStore.load(stored?.state, documents.timers, now);
    this.composed = compose(this.files);
    this.revision = this.env.nextRevision();
    this.adoptDefaults();
    const before: Before | null = stored?.before ? { files: filesOf(stored.before.panel), state: stored.before.state } : null;
    this.changes = Changes.load(before, this.files);
    this.sentChange = this.changes.pending;
    this.loaded = true;
    const wakes = this.store.takeFinishedWakes();
    if (this.store.takeDirty() || wakes.length > 0) this.save();
    this.schedule();
    this.deliverTimerWakes(wakes);
  }

  /** Runs `use` once the panel is there, at once when it already is, in the order of the calls. */
  whenLoaded(use: () => void): void {
    if (this.loaded) use();
    else void this.ready.then((ok) => (ok && !this.closed ? use() : undefined)).catch((error: unknown) => this.env.error(error));
  }

  private stored(): StoredPanel {
    const timers = this.store.timerRecord;
    const panel: Documents | null =
      this.files.size > 0 || Object.keys(timers).length > 0 ? { files: Object.fromEntries(this.files), timers } : null;
    const before = this.changes.before;
    return {
      panel,
      state: this.store.state,
      ...(before ? { before: { panel: { files: Object.fromEntries(before.files) }, state: before.state } } : {}),
    };
  }

  private save(): void {
    this.store.takeDirty();
    const value = this.stored();
    this.writes = this.writes
      .then(() => this.env.storage.put('panels', this.convo, value))
      .catch((error: unknown) => this.env.error(error));
  }

  /** When what was changed so far is stored. */
  async flushed(): Promise<void> {
    await this.ready;
    await this.writes;
  }

  get pendingChange(): Change | null {
    return this.changes.pending;
  }

  private document(): PanelDoc | null {
    return this.composed.panel && { ...this.composed.panel, revision: this.revision };
  }

  private fullFrame(): UiFrame {
    return { revision: this.revision, panel: this.document(), state: this.store.state, errors: this.composed.errors };
  }

  private sendState(): void {
    this.env.frame(this, { revision: this.revision, state: this.store.state });
  }

  private sendChange(): void {
    if (this.changes.pending === this.sentChange) return;
    this.sentChange = this.changes.pending;
    this.env.change(this, this.sentChange);
  }

  /** What a player who starts to look at it gets. */
  show(): void {
    this.sentChange = this.changes.pending;
    this.env.change(this, this.sentChange);
    this.env.frame(this, this.fullFrame());
  }

  private adoptDefaults(): boolean {
    const { defaults, keys, timers } = this.composed;
    return this.store.applyDefaults(defaults, keys, timers, this.env.clock.now());
  }

  private deliverTimerWakes(wakes: ReadonlyArray<{ key: string; wake: string; player?: PlayerSide }>): void {
    for (const { key, wake, player } of wakes) {
      try {
        this.env.onTimerWake?.(this.convo, { key, text: wake, ...(player ? { player } : {}) });
      } catch (error) {
        this.env.error(error);
      }
    }
  }

  private schedule(): void {
    if (this.timer !== null) this.env.clock.clearTimeout(this.timer);
    this.timer = null;
    if (this.closed) return;
    const wait = this.store.nextTick(this.env.clock.now());
    if (wait === null) return;
    this.timer = this.env.clock.setTimeout(() => {
      this.timer = null;
      if (this.store.advance(this.env.clock.now())) {
        // Only the end of a timer is worth a write: the rest is derived from the deadline again.
        if (this.store.takeDirty()) this.save();
        this.sendState();
      }
      this.deliverTimerWakes(this.store.takeFinishedWakes());
      this.schedule();
    }, wait);
  }

  /** Makes `files` the documents: composed, stored, and shown when the panel differs. */
  private replace(files: Files): void {
    const next = compose(files, this.composed.valid);
    const panelChanged = JSON.stringify(next.panel) !== JSON.stringify(this.composed.panel);
    const notesChanged = JSON.stringify(next.errors) !== JSON.stringify(this.composed.errors);
    this.files = files;
    this.composed = next;
    if (panelChanged) this.revision = this.env.nextRevision();
    const stateChanged = this.adoptDefaults();
    this.save();
    if (panelChanged || notesChanged) this.env.frame(this, this.fullFrame());
    else if (stateChanged) this.sendState();
    this.schedule();
  }

  private written(): WriteResult {
    return { ok: true, revision: this.revision, warnings: this.composed.warnings, node_count: this.composed.nodeCount };
  }

  /** Puts `doc` at `path`, unless the panel would then leave a widget out. */
  private put(path: string, doc: unknown): WriteResult {
    const files = new Map(this.files).set(path, structuredClone(doc));
    const candidate = compose(files, this.composed.valid);
    const widgets = [...files.keys()].filter((p) => p !== LAYOUT_PATH).length;
    if (candidate.widgets.length < widgets) throw new PanelError('limit', candidate.errors.join('\n'));
    this.replace(files);
    return this.written();
  }

  putWidget(id: string, doc: unknown): WriteResult {
    if (!isId(id)) {
      throw new PanelError(
        'invalid',
        `"${prefix(sanitizeText(id), 40)}" is not a widget id: ${ID_IS}`,
      );
    }
    checkDocument(doc);
    const checked = validateWidget(id, doc);
    if (!checked.ok) throw new PanelError('invalid', checked.errors.join('\n'));
    return this.put(widgetPath(id), doc);
  }

  putLayout(doc: unknown): WriteResult {
    checkDocument(doc);
    const checked = validateLayout(doc);
    if (!checked.ok) throw new PanelError('invalid', checked.errors.join('\n'));
    return this.put(LAYOUT_PATH, doc);
  }

  /** The stored document of a widget, or with `null` of the layout. */
  storedDocument(id: string | null): unknown {
    return this.files.get(id === null ? LAYOUT_PATH : widgetPath(id));
  }

  private remove(path: string, missing: string): WriteResult {
    const files = new Map(this.files);
    if (!files.delete(path)) throw new PanelError('not_found', missing);
    this.replace(files);
    return this.written();
  }

  deleteWidget(id: string): WriteResult {
    const missing = 'the panel has no widget of that id; panel_get lists them';
    if (!isId(id)) throw new PanelError('not_found', missing);
    return this.remove(widgetPath(id), missing);
  }

  deleteLayout(): WriteResult {
    return this.remove(LAYOUT_PATH, 'the panel has no layout of its own');
  }

  clear(): WriteResult {
    this.replace(new Map());
    return this.written();
  }

  get state(): PanelState {
    return this.store.state;
  }

  setState(values: Readonly<Record<string, unknown>>): void {
    const result = this.store.setValues(values);
    if ('error' in result) throw new PanelError('invalid', result.error);
    if (!result.changed) return;
    this.save();
    this.sendState();
  }

  /** What `panel_get` tells. */
  report() {
    const { errors, warnings, widgets, nodeCount, panel } = this.composed;
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      widgets,
      node_count: nodeCount,
      limits: LIMITS,
      refused_actions: [...this.store.refused] satisfies Refusal[],
      // Its widgets are in `documents`, as the agent wrote them.
      panel: panel && { revision: this.revision, title: panel.title, layout: panel.layout },
      documents: Object.fromEntries(this.files),
      state: this.store.state,
    };
  }

  beginTurn(): void {
    this.changes.beginTurn({ files: this.files, state: this.store.state });
    this.save();
    this.sendChange();
  }

  endTurn(): void {
    this.changes.endTurn(this.files);
    this.save();
    this.sendChange();
  }

  /** False when there was nothing to keep or undo. */
  resolveChange(action: 'keep' | 'undo'): boolean {
    if (action === 'keep') {
      if (!this.changes.keep()) return false;
      this.save();
    } else {
      const before = this.changes.undo();
      if (!before) return false;
      this.replace(before);
    }
    this.sendChange();
    return true;
  }

  private settle(origin: Origin, failure: string | null): void {
    this.store.finish(origin, failure, this.env.clock.now());
  }

  private carryOut(effect: Effect, origin: Origin): void {
    const about = { convo: this.convo };
    if (effect.kind === 'prompt') {
      this.settle(origin, this.env.prompt?.(effect.text, about) ? null : 'the agent is busy or not running');
    } else if (effect.kind === 'agent.cancel') {
      this.env.cancel?.(this.convo);
      this.settle(origin, null);
    } else if (!this.env.invoke) {
      this.settle(origin, `${effect.op} failed: there is no page to do it`);
    } else {
      void this.env.invoke(effect.op, effect.args, about).then(
        () => this.settle(origin, null),
        (error: unknown) => this.settle(origin, `${effect.op} failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  }

  /** The press of a button, a toggle, a slider let go. */
  input({ revision, widget, node, value }: UiInput): void {
    if (revision !== this.revision) {
      this.env.frame(this, this.fullFrame());
      return;
    }
    const done = this.store.dispatch(widget, node, value, this.composed.actions, this.env.clock.now());
    if (this.store.takeDirty()) this.save();
    // Sent before a slow action answers: the control shows its new value at once. Sent on a refusal
    // as well, so that a toggle or slider is put back where it was.
    if (done.changed || done.error !== null) this.sendState();
    this.deliverTimerWakes(this.store.takeFinishedWakes());
    this.schedule();
    if (done.effect) this.carryOut(done.effect.effect, done.effect.origin);
  }

  close(): void {
    this.closed = true;
    this.schedule();
  }
}
