import { AskGuard } from './askGuard.ts';
import { askKey, autoApproveAsk, type AutoApproveWish } from './hostedView.ts';
import {
  CANCEL_KEY,
  PICKER_ROWS,
  hitTest,
  layoutPanel,
  sliderValue,
  type HitRegion,
  type Measure,
  type NodeTarget,
  type PanelLayout,
  type PickerKind,
  type SessionsMode,
} from './layout.ts';
import {
  cleanText,
  readErrors,
  readPanel,
  readState,
  type Change,
  type HostedAgent,
  type PanelDoc,
  type PanelState,
  type ProvidersState,
  type Scalar,
} from './types.ts';

/** What the player did on the panel; the app turns these into frames for the bridge (`protocol/agent-ui.md` §7). */
export interface PanelCallbacks {
  /** A press (no `value`), a toggle (the new boolean) or a slider let go (its number). */
  onInput(input: { revision: number; widget: string; node: string; value?: boolean | number }): void;
  /** Stop the agent's turn. */
  onCancel(): void;
  /** Start the agent again; asked once until the bridge says something about the agent. */
  onRestart(): void;
  /** Without `optionId`: cancelled. */
  onPermission(id: string, optionId: string | undefined): void;
  onChangeAction(action: 'keep' | 'undo'): void;
  /** The switch, or the answer to the host's question before it goes on. */
  onAutoApprove(wish: AutoApproveWish): void;
  /** Switch active configured ACP provider. */
  onSelectProvider?(id: string): void;
  /** Change the active session's model or effort/thought level. */
  onSetConfig?(kind: 'model' | 'effort', value: string): void;
  /** The panel's own close button. */
  onClose(): void;
  /** Go on in that conversation of the agent, or (null) in a new one. */
  onOpenSession(id: string | null): void;
  /** Puts a conversation away (true), or back in the list. */
  onArchiveSession(id: string, archived: boolean): void;
}

/** An `agent_reply` frame. */
export interface ReplyFrame {
  turn: number;
  text: string;
  done: boolean;
  thought?: boolean;
}

/** What is kept of what the agent says, for the one line under its name. */
export const REPLY_LINE_MAX = 400;

type SliderTarget = Extract<NodeTarget, { control: 'slider' }>;

function sameState(a: PanelState, b: PanelState): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
}

/** The same control in the same place across the panel, so that the value under a pointer that did not move is the same. */
function sameSlider(a: SliderTarget | null, b: SliderTarget): boolean {
  return a !== null && (Object.keys(b) as Array<keyof SliderTarget>).every((k) => a[k] === b[k]);
}

function oneLine(text: string): string {
  return cleanText(text, REPLY_LINE_MAX * 4, true).replace(/\s+/g, ' ');
}

/**
 * The agent panel without its picture: what the bridge last said, where the pointer is and what it
 * holds, and what that means. No Three.js and no DOM, so it runs in a test as it does in the room.
 *
 * Pointer positions are `u`,`v` in 0..1 from the panel's top left. `version` goes up whenever the
 * picture may have changed; whoever draws compares it and asks for `layout()` only then.
 */
export class PanelModel {
  private readonly measure: Measure;
  private readonly callbacks: Partial<PanelCallbacks>;
  private noClose: boolean;
  private readonly askGuard: AskGuard;

  private panelDoc: PanelDoc | null = null;
  private docRevision = 0;
  private state: PanelState = {};
  private errors: readonly string[] = [];
  private hostedAgent: HostedAgent | null = null;
  private providers: ProvidersState = { active: null, providers: [] };
  private picker: { kind: PickerKind; page: number } | null = null;
  private pendingChange: Change | null = null;

  /** Values the player just set that the bridge has not confirmed yet, and the slider being dragged. */
  private readonly overrides = new Map<string, Scalar>();
  private scrollY = 0;
  private px = -1;
  private py = -1;
  private pointerIn = false;
  private hoverKey: string | null = null;
  private pressedKey: string | null = null;
  private drag: { target: SliderTarget; value: number } | null = null;
  private answered: string | null = null;
  private confirmed: string | null = null;
  private restarting = false;
  private sessions: { items: ReadonlyArray<{ id: string; title: string; mark?: string }>; current: string | null; archived?: ReadonlyArray<{ id: string; title: string; mark?: string }>; canArchive?: boolean } | null = null;
  private sessionsOpen = false;
  private sessionsMode: SessionsMode = 'pick';

  private replyTurn = -1;
  private reply = '';
  private thought = '';
  private line: { text: string; dim: boolean; tail: boolean } | undefined;

  private changes = 1;
  private inputChanges = 1;
  private laidOut = 0;
  private current: PanelLayout | null = null;
  private hoverIndex = -1;
  private pressedIndex = -1;

  constructor(measure: Measure, callbacks: Partial<PanelCallbacks> = {}, options: { noClose?: boolean; now?: () => number } = {}) {
    this.measure = measure;
    this.callbacks = callbacks;
    this.noClose = options.noClose === true;
    this.askGuard = new AskGuard(options.now);
  }

  /** Goes up whenever what the panel shows may have changed. */
  get version(): number {
    return this.changes;
  }

  get panel(): PanelDoc | null {
    return this.panelDoc;
  }

  get agent(): HostedAgent | null {
    return this.hostedAgent;
  }

  get change(): Change | null {
    return this.pendingChange;
  }

  /** The revision an input is sent with. */
  get revision(): number {
    return this.docRevision;
  }

  /** A slider is held: it follows the pointer beyond the panel's edges too. */
  get sliding(): boolean {
    return this.drag !== null;
  }

  /** Index into `layout().hits` of what the pointer is on, or -1. */
  get hover(): number {
    this.layout();
    return this.hoverIndex;
  }

  /** Index into `layout().hits` of what is held down, or -1. */
  get pressed(): number {
    this.layout();
    return this.pressedIndex;
  }

  /** Whether the pointer holds something of the panel: the app should not start anything else with it. */
  get busy(): boolean {
    return this.pressedKey !== null;
  }

  /**
   * A `ui` frame as it came from the bridge, unchecked. Without a `panel` property the state alone
   * changed; `panel: null` takes the panel away.
   */
  applyUi(frame: { revision?: unknown; panel?: unknown; state?: unknown; errors?: unknown }): void {
    if ('panel' in frame) {
      this.setPanel(readPanel(frame.panel));
      this.setErrors(readErrors(frame.errors));
    }
    if (typeof frame.revision === 'number' && Number.isFinite(frame.revision) && frame.revision !== this.docRevision) {
      this.docRevision = frame.revision;
      this.dropPress();
    }
    if (frame.state !== undefined) this.setState(readState(frame.state));
  }

  setPanel(panel: PanelDoc | null): void {
    const revision = panel?.revision ?? 0;
    const { drag } = this;
    if (revision !== this.docRevision || (panel === null) !== (this.panelDoc === null)) {
      // What was held belongs to a document that is gone, unless it is a slider that is in this one too.
      if (!drag) this.dropPress();
      this.overrides.clear();
      if (drag) this.overrides.set(drag.target.bind, drag.value);
    }
    this.panelDoc = panel;
    this.docRevision = revision;
    this.touch(true);
    if (drag && !sameSlider(this.currentSlider(this.layout()), drag.target)) this.dropPress();
  }

  setState(state: PanelState): void {
    const settled = this.overrides.size > (this.drag ? 1 : 0);
    if (settled) {
      // The bridge has spoken: what the player set is in there, or was refused.
      this.overrides.clear();
      if (this.drag) this.overrides.set(this.drag.target.bind, this.drag.value);
    }
    if (!settled && sameState(state, this.state)) return;
    this.state = state;
    this.touch(true);
  }

  /** Whether the panel has a close button of its own: there is nothing to close while only the page shows it. */
  setClosable(closable: boolean): void {
    if (this.noClose === !closable) return;
    this.noClose = !closable;
    this.touch(true);
  }

  setErrors(errors: readonly string[]): void {
    if (errors.length === this.errors.length && errors.every((e, i) => e === this.errors[i])) return;
    this.errors = errors;
    this.touch(true);
  }

  setProviders(providers: ProvidersState): void {
    this.providers = providers;
    if (this.picker?.kind === 'provider' && providers.providers.length === 0) this.picker = null;
    this.touch(true);
  }

  setAgent(agent: HostedAgent | null): void {
    const before = this.hostedAgent;
    this.hostedAgent = agent;
    this.restarting = false;
    if (!agent) {
      this.line = undefined;
      this.reply = this.thought = '';
      if (this.picker && this.picker.kind !== 'provider') this.picker = null;
    } else if (agent.status === 'working' && agent.activity && agent.activity !== before?.activity) {
      this.line = { text: agent.activity, dim: false, tail: false };
    }
    this.askGuard.ask(askKey(agent));
    if (agent?.permission?.id !== this.answered) this.answered = null;
    // A question that came or went moves every button.
    if (askKey(agent) !== askKey(before)) {
      if (askKey(agent) !== null) this.picker = null;
      this.dropPress();
    }
    this.touch(true);
  }

  /** The agent's conversations to choose from, newest first; null when it has none to offer. */
  setSessions(sessions: { items: ReadonlyArray<{ id: string; title: string; mark?: string }>; current: string | null; archived?: ReadonlyArray<{ id: string; title: string; mark?: string }>; canArchive?: boolean } | null): void {
    this.sessions = sessions;
    if (!sessions) this.sessionsOpen = false;
    // With nothing left to put away or bring back, the list is the one to choose from again.
    if (!sessions || sessions.canArchive === false || (this.sessionsMode === 'restore' ? !sessions.archived?.length : !sessions.items.length)) this.sessionsMode = 'pick';
    this.dropPress();
    this.touch(true);
  }

  /** Opens or closes the list of conversations, as the button under the agent's name does. */
  showSessions(open: boolean): void {
    const next = open && this.sessions !== null;
    if (this.sessionsOpen === next) return;
    this.sessionsOpen = next;
    this.sessionsMode = 'pick';
    if (next) this.picker = null;
    this.dropPress();
    this.touch(true);
  }

  /** The panel came into view: an open question is as new to the player as if it had just been asked. */
  shown(): void {
    this.askGuard.appeared();
  }

  /** Restart was pressed, here or on the page: not again until the bridge has answered with news of the agent. */
  restartSent(): void {
    if (this.restarting) return;
    this.restarting = true;
    this.touch(true);
  }

  /** Whether the player can read all of `text` on the panel, as what the agent answered. */
  showsReply(text: string): boolean {
    const line = this.line;
    return line !== undefined && !line.dim && !line.tail && line.text.trim() === oneLine(text).trim() && this.layout().statusWhole;
  }

  setChange(change: Change | null): void {
    if (change === null && this.pendingChange === null) return;
    this.pendingChange = change;
    this.touch(true);
  }

  /** What the agent says or thinks, as it comes: the newest of it is the line under its name. */
  agentReply(frame: ReplyFrame): void {
    if (frame.turn !== this.replyTurn) {
      this.replyTurn = frame.turn;
      this.reply = this.thought = '';
    }
    const text = typeof frame.text === 'string' ? oneLine(frame.text) : '';
    if (frame.done) {
      this.reply = this.thought = '';
      this.line = text ? { text: text.slice(0, REPLY_LINE_MAX), dim: false, tail: false } : undefined;
    } else if (frame.thought) {
      this.thought = (this.thought + text).slice(-REPLY_LINE_MAX);
      this.line = { text: this.thought, dim: true, tail: true };
    } else {
      // Thinking aloud is not kept once the answer goes on.
      this.thought = '';
      this.reply = (this.reply + text).slice(-REPLY_LINE_MAX);
      this.line = { text: this.reply, dim: false, tail: true };
    }
    this.touch(true);
  }

  /** The pointer is at `u`,`v`. While a slider is held it follows, wherever the pointer is. */
  pointerMove(u: number, v: number): void {
    if (!Number.isFinite(u) || !Number.isFinite(v)) return;
    const layout = this.layout();
    this.px = u * layout.width;
    this.py = v * layout.height;
    this.pointerIn = true;
    if (this.drag) {
      const value = sliderValue(this.currentSlider(layout) ?? this.drag.target, this.px);
      if (value !== this.drag.value) {
        this.drag.value = value;
        this.overrides.set(this.drag.target.bind, value);
        this.touch(true);
      }
    }
    this.point(layout);
  }

  /** The pointer left the panel. What is held stays held; a button let go out there does nothing. */
  pointerLeave(): void {
    if (!this.pointerIn) return;
    this.pointerIn = false;
    this.point(this.layout());
  }

  pointerDown(u: number, v: number): void {
    this.pointerMove(u, v);
    const layout = this.layout();
    let hit = this.hoverIndex >= 0 ? layout.hits[this.hoverIndex] : null;
    // While a question is up only its buttons can be hit, and the switch above it; none of them right after it appeared.
    if (layout.modal && this.askGuard.closed) hit = null;
    this.drag = null;
    this.pressedKey = hit ? hit.key : null;
    if (hit && hit.kind === 'node' && hit.target.control === 'slider') {
      const value = sliderValue(hit.target, this.px);
      this.drag = { target: hit.target, value };
      this.overrides.set(hit.target.bind, value);
      this.touch(true);
    } else {
      this.touch(false);
    }
    this.point(this.layout());
  }

  /** Lets go: a slider sends its value; anything else acts if the pointer is still on it. */
  pointerUp(): void {
    const key = this.pressedKey;
    if (key === null) return;
    const layout = this.layout();
    const drag = this.drag;
    this.pressedKey = null;
    this.drag = null;
    this.touch(false);
    if (drag) {
      // The value stays shown until the bridge sends the state again.
      this.callbacks.onInput?.({ revision: this.docRevision, widget: drag.target.widget, node: drag.target.node, value: drag.value });
    } else if (key === this.hoverKey && this.hoverIndex >= 0) {
      this.activate(layout.hits[this.hoverIndex]);
    }
    this.point(this.layout());
  }

  /** Moves the content by `dy` logical pixels, as far as there is content. */
  scroll(dy: number): void {
    if (!Number.isFinite(dy)) return;
    const layout = this.layout();
    const next = Math.min(layout.maxScrollY, Math.max(0, this.scrollY + dy));
    if (next === this.scrollY) return;
    this.scrollY = next;
    this.touch(true);
  }

  /** Where everything is right now. Laid out again only after something that moves things. */
  layout(): PanelLayout {
    if (this.current && this.laidOut === this.inputChanges) return this.current;
    let state = this.state;
    if (this.overrides.size > 0) {
      const merged: Record<string, Scalar> = { ...state };
      for (const [k, v] of this.overrides) merged[k] = v;
      state = merged;
    }
    const layout = layoutPanel(
      {
        panel: this.panelDoc,
        state,
        agent: this.hostedAgent,
        change: this.pendingChange,
        errors: this.errors,
        ...(this.line !== undefined ? { status: this.line } : {}),
        restarting: this.restarting,
        providers: this.providers,
        picker: this.picker,
        scrollY: this.scrollY,
        noClose: this.noClose,
        ...(this.sessions ? { sessions: { ...this.sessions, open: this.sessionsOpen, mode: this.sessionsMode } } : {}),
      },
      this.measure,
    );
    this.current = layout;
    this.laidOut = this.inputChanges;
    this.scrollY = layout.scrollY;
    // What lies under a pointer that did not move may be something else now.
    this.point(layout);
    return layout;
  }

  private touch(layoutToo: boolean): void {
    this.changes += 1;
    if (layoutToo) this.inputChanges += 1;
  }

  private dropPress(): void {
    if (this.drag) this.overrides.delete(this.drag.target.bind);
    this.drag = null;
    if (this.pressedKey !== null) this.touch(true);
    this.pressedKey = null;
  }

  /** Works out what the pointer is on and what is held, in `layout`. */
  private point(layout: PanelLayout): void {
    const hover = this.pointerIn ? hitTest(layout, this.px, this.py) : -1;
    const hoverKey = hover >= 0 ? layout.hits[hover].key : null;
    let pressed = -1;
    if (this.pressedKey !== null) {
      // A held slider shows as held wherever the pointer went; a button only while it is still under it.
      if (this.drag) pressed = layout.hits.findIndex((h) => h.key === this.pressedKey);
      else if (hoverKey === this.pressedKey) pressed = hover;
    }
    // While something is held, nothing else lights up.
    const shown = this.pressedKey !== null && hoverKey !== this.pressedKey ? -1 : hover;
    if (hoverKey !== this.hoverKey || shown !== this.hoverIndex || pressed !== this.pressedIndex) this.changes += 1;
    this.hoverKey = hoverKey;
    this.hoverIndex = shown;
    this.pressedIndex = pressed;
  }

  private currentSlider(layout: PanelLayout): SliderTarget | null {
    for (const hit of layout.hits) {
      if (hit.key === this.pressedKey && hit.kind === 'node' && hit.target.control === 'slider') return hit.target;
    }
    return null;
  }

  private activate(hit: HitRegion): void {
    const cb = this.callbacks;
    if (hit.kind === 'node') {
      const { widget, node } = hit.target;
      if (hit.target.control === 'button') {
        cb.onInput?.({ revision: this.docRevision, widget, node });
      } else if (hit.target.control === 'toggle') {
        const value = !hit.target.on;
        this.overrides.set(hit.target.bind, value);
        this.touch(true);
        cb.onInput?.({ revision: this.docRevision, widget, node, value });
      }
      return;
    }
    switch (hit.target) {
      case 'stop':
        return cb.onCancel?.();
      case 'restart':
        this.restartSent();
        return cb.onRestart?.();
      case 'keep':
      case 'undo':
        return cb.onChangeAction?.(hit.target);
      case 'close':
        return cb.onClose?.();
      case 'sessions':
        return this.showSessions(true);
      case 'sessions:close':
        return this.showSessions(false);
      case 'sessions:pick':
      case 'sessions:archive':
      case 'sessions:restore':
        if (this.sessions?.canArchive === false) return;
        this.sessionsMode = hit.target.slice('sessions:'.length) as SessionsMode;
        return this.touch(true);
      case 'session:new':
        this.showSessions(false);
        return cb.onOpenSession?.(null);
      case 'picker:close':
        this.picker = null;
        return this.touch(true);
      case 'picker:prev':
        if (this.picker) this.picker = { ...this.picker, page: Math.max(0, this.picker.page - 1) };
        return this.touch(true);
      case 'picker:next':
        if (this.picker) this.picker = { ...this.picker, page: this.picker.page + 1 };
        return this.touch(true);
      case 'auto-approve':
        return cb.onAutoApprove?.({ on: this.hostedAgent?.auto_approve !== true });
      case 'confirm:on':
      case 'confirm:on-waiting':
      case 'confirm:cancel': {
        const agent = this.hostedAgent;
        const button = agent && autoApproveAsk(agent)?.buttons.find((b) => `confirm:${b.key}` === hit.target);
        if (!button || agent.confirm?.id === this.confirmed) return;
        this.confirmed = agent.confirm!.id;
        return cb.onAutoApprove?.(button.wish);
      }
      default: {
        if (hit.target.startsWith('archive:')) return cb.onArchiveSession?.(hit.target.slice('archive:'.length), true);
        if (hit.target.startsWith('restore:')) return cb.onArchiveSession?.(hit.target.slice('restore:'.length), false);
        if (hit.target.startsWith('session:')) {
          this.showSessions(false);
          return cb.onOpenSession?.(hit.target.slice('session:'.length));
        }
        if (hit.target.startsWith('pick:')) {
          const kind = hit.target.slice('pick:'.length) as PickerKind;
          if (this.picker?.kind === kind) {
            this.picker = null;
          } else {
            this.sessionsOpen = false;
            const idx = kind === 'provider'
              ? this.providers.providers.findIndex((p) => p.id === this.providers.active)
              : kind === 'model'
                ? (this.hostedAgent?.model?.options.findIndex((o) => o.value === this.hostedAgent?.model?.current) ?? -1)
                : (this.hostedAgent?.effort?.options.findIndex((o) => o.value === this.hostedAgent?.effort?.current) ?? -1);
            this.picker = { kind, page: idx >= 0 ? Math.floor(idx / PICKER_ROWS) : 0 };
          }
          return this.touch(true);
        }
        if (hit.target.startsWith('select:')) {
          const rest = hit.target.slice('select:'.length);
          const colon = rest.indexOf(':');
          const kind = rest.slice(0, colon) as PickerKind;
          const value = rest.slice(colon + 1);
          this.picker = null;
          this.touch(true);
          if (kind === 'provider') return cb.onSelectProvider?.(value);
          return cb.onSetConfig?.(kind, value);
        }
        const id = this.hostedAgent?.permission?.id;
        // One answer to a question: a second press before the bridge reacts is not another.
        if (id === undefined || id === this.answered) return;
        this.answered = id;
        cb.onPermission?.(id, hit.key === CANCEL_KEY ? undefined : hit.target.slice('permission:'.length));
      }
    }
  }
}
