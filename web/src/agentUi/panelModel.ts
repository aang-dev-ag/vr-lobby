import type { UiContent } from '../ui/elements.ts';
import type { Measure } from '../ui/text.ts';
import { AskGuard } from './askGuard.ts';
import { askKey, autoApproveAsk, type AutoApproveWish } from './hostedView.ts';
import { PICKER_ROWS, panelContent, statusWhole, type HostTarget, type PanelActs, type PickerKind, type Sessions, type SessionsMode } from './panelContent.ts';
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
  /** Resume a paused or stopped conversation. */
  onResume?(): void;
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

function sameState(a: PanelState, b: PanelState): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
}

function oneLine(text: string): string {
  return cleanText(text, REPLY_LINE_MAX * 4, true).replace(/\s+/g, ' ');
}

/**
 * The agent panel without its picture: what the bridge last said, what the player has set that it has not
 * confirmed, and what a press means. It gives the window's content (panelContent.ts), whose controls call
 * back into it; where the pointer is and what it holds is the window's business (ui/window.ts). No
 * Three.js and no DOM, so it runs in a test as it does in the room.
 *
 * `version` goes up whenever the content may have changed; whoever shows it compares that and asks for
 * `content()` only then.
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
  private drag: { widget: string; node: string; bind: string; value: number } | null = null;
  /** Goes up when a slider that is held has to be let go (panelContent.ts). */
  private epoch = 0;
  private answered: string | null = null;
  private confirmed: string | null = null;
  private restarting = false;
  private sessions: Sessions | null = null;
  private sessionsOpen = false;
  private sessionsMode: SessionsMode = 'pick';

  private replyTurn = -1;
  private reply = '';
  private thought = '';
  private line: { text: string; dim: boolean; tail: boolean } | undefined;

  private changes = 1;
  private built = 0;
  private current: UiContent | null = null;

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

  /** A question has only just come up: a press that begins now does nothing. */
  get guarded(): boolean {
    return this.askGuard.closed;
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
      this.letGo();
    }
    if (frame.state !== undefined) this.setState(readState(frame.state));
  }

  setPanel(panel: PanelDoc | null): void {
    const revision = panel?.revision ?? 0;
    if (revision !== this.docRevision || (panel === null) !== (this.panelDoc === null)) {
      // What the player set belongs to a document that is gone, except a slider that is held: the window
      // lets go of it where this document does not have it where it was.
      this.overrides.clear();
      if (this.drag) this.overrides.set(this.drag.bind, this.drag.value);
    }
    this.panelDoc = panel;
    this.docRevision = revision;
    this.touch();
  }

  setState(state: PanelState): void {
    const settled = this.overrides.size > (this.drag ? 1 : 0);
    if (settled) {
      // The bridge has spoken: what the player set is in there, or was refused.
      this.overrides.clear();
      if (this.drag) this.overrides.set(this.drag.bind, this.drag.value);
    }
    if (!settled && sameState(state, this.state)) return;
    this.state = state;
    this.touch();
  }

  /** Whether the panel has a close button of its own: there is nothing to close while only the page shows it. */
  setClosable(closable: boolean): void {
    if (this.noClose === !closable) return;
    this.noClose = !closable;
    this.touch();
  }

  setErrors(errors: readonly string[]): void {
    if (errors.length === this.errors.length && errors.every((e, i) => e === this.errors[i])) return;
    this.errors = errors;
    this.touch();
  }

  setProviders(providers: ProvidersState): void {
    this.providers = providers;
    if (this.picker?.kind === 'provider' && providers.providers.length === 0) this.picker = null;
    this.touch();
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
    if (askKey(agent) !== askKey(before) && askKey(agent) !== null) this.picker = null;
    this.touch();
  }

  /** The agent's conversations to choose from, newest first; null when it has none to offer. */
  setSessions(sessions: Sessions | null): void {
    this.sessions = sessions;
    if (!sessions) this.sessionsOpen = false;
    // With nothing left to put away or bring back, the list is the one to choose from again.
    if (!sessions || sessions.canArchive === false || (this.sessionsMode === 'restore' ? !sessions.archived?.length : !sessions.items.length)) this.sessionsMode = 'pick';
    this.touch();
  }

  /** Opens or closes the list of conversations, as the button under the agent's name does. */
  showSessions(open: boolean): void {
    const next = open && this.sessions !== null;
    if (this.sessionsOpen === next) return;
    this.sessionsOpen = next;
    this.sessionsMode = 'pick';
    if (next) this.picker = null;
    this.touch();
  }

  /** The panel came into view: an open question is as new to the player as if it had just been asked. */
  shown(): void {
    this.askGuard.appeared();
  }

  /** Restart was pressed, here or on the page: not again until the bridge has answered with news of the agent. */
  restartSent(): void {
    if (this.restarting) return;
    this.restarting = true;
    this.touch();
  }

  /** Whether the player can read all of `text` on the panel, as what the agent answered. */
  showsReply(text: string): boolean {
    const line = this.line;
    return line !== undefined && !line.dim && !line.tail && line.text.trim() === oneLine(text).trim() && statusWhole(line.text, this.measure);
  }

  setChange(change: Change | null): void {
    if (change === null && this.pendingChange === null) return;
    this.pendingChange = change;
    this.touch();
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
    this.touch();
  }

  /** What the panel shows right now. Made again only after something changed. */
  content(): UiContent {
    if (this.current && this.built === this.changes) return this.current;
    let state = this.state;
    if (this.overrides.size > 0) {
      const merged: Record<string, Scalar> = { ...state };
      for (const [k, v] of this.overrides) merged[k] = v;
      state = merged;
    }
    this.built = this.changes;
    this.current = panelContent(
      {
        panel: this.panelDoc,
        revision: this.docRevision,
        epoch: this.epoch,
        state,
        agent: this.hostedAgent,
        change: this.pendingChange,
        errors: this.errors,
        ...(this.line !== undefined ? { status: this.line } : {}),
        restarting: this.restarting,
        providers: this.providers,
        picker: this.picker,
        noClose: this.noClose,
        ...(this.sessions ? { sessions: { ...this.sessions, open: this.sessionsOpen, mode: this.sessionsMode } } : {}),
      },
      this.measure,
      this.acts,
    );
    return this.current;
  }

  private touch(): void {
    this.changes += 1;
  }

  /** A slider that is held is let go without a word to the bridge. */
  private letGo(): void {
    this.epoch += 1;
    if (this.drag) this.overrides.delete(this.drag.bind);
    this.drag = null;
    this.touch();
  }

  private readonly acts: PanelActs = {
    host: (target) => this.activate(target),
    press: (widget, node) => this.callbacks.onInput?.({ revision: this.docRevision, widget, node }),
    toggle: (widget, node, bind, value) => {
      this.overrides.set(bind, value);
      this.touch();
      this.callbacks.onInput?.({ revision: this.docRevision, widget, node, value });
    },
    slide: (widget, node, bind, value) => {
      if (this.drag?.value === value && this.drag.node === node && this.drag.widget === widget) return;
      this.drag = { widget, node, bind, value };
      this.overrides.set(bind, value);
      this.touch();
    },
    slid: (kept) => {
      const drag = this.drag;
      if (!drag) return;
      this.drag = null;
      // Let go, the value stays shown until the bridge sends the state again.
      if (kept) this.callbacks.onInput?.({ revision: this.docRevision, widget: drag.widget, node: drag.node, value: drag.value });
      else this.overrides.delete(drag.bind);
      this.touch();
    },
  };

  private activate(target: HostTarget): void {
    const cb = this.callbacks;
    switch (target) {
      case 'stop':
        return cb.onCancel?.();
      case 'resume':
        return cb.onResume?.();
      case 'restart':
        this.restartSent();
        return cb.onRestart?.();
      case 'keep':
      case 'undo':
        return cb.onChangeAction?.(target);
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
        this.sessionsMode = target.slice('sessions:'.length) as SessionsMode;
        return this.touch();
      case 'session:new':
        this.showSessions(false);
        return cb.onOpenSession?.(null);
      case 'picker:close':
        this.picker = null;
        return this.touch();
      case 'picker:prev':
        if (this.picker) this.picker = { ...this.picker, page: Math.max(0, this.picker.page - 1) };
        return this.touch();
      case 'picker:next':
        if (this.picker) this.picker = { ...this.picker, page: this.picker.page + 1 };
        return this.touch();
      case 'auto-approve':
        return cb.onAutoApprove?.({ on: this.hostedAgent?.auto_approve !== true });
      case 'confirm:on':
      case 'confirm:on-waiting':
      case 'confirm:cancel': {
        const agent = this.hostedAgent;
        const button = agent && autoApproveAsk(agent)?.buttons.find((b) => `confirm:${b.key}` === target);
        if (!button || agent.confirm?.id === this.confirmed) return;
        this.confirmed = agent.confirm!.id;
        return cb.onAutoApprove?.(button.wish);
      }
      default: {
        if (target.startsWith('archive:')) return cb.onArchiveSession?.(target.slice('archive:'.length), true);
        if (target.startsWith('restore:')) return cb.onArchiveSession?.(target.slice('restore:'.length), false);
        if (target.startsWith('session:')) {
          this.showSessions(false);
          return cb.onOpenSession?.(target.slice('session:'.length));
        }
        if (target.startsWith('pick:')) {
          const kind = target.slice('pick:'.length) as PickerKind;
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
          return this.touch();
        }
        if (target.startsWith('select:')) {
          const rest = target.slice('select:'.length);
          const colon = rest.indexOf(':');
          const kind = rest.slice(0, colon) as PickerKind;
          const value = rest.slice(colon + 1);
          this.picker = null;
          this.touch();
          if (kind === 'provider') return cb.onSelectProvider?.(value);
          return cb.onSetConfig?.(kind, value);
        }
        const id = this.hostedAgent?.permission?.id;
        // One answer to a question: a second press before the bridge reacts is not another.
        if (id === undefined || id === this.answered) return;
        this.answered = id;
        cb.onPermission?.(id, target === 'cancel-permission' ? undefined : target.slice('permission:'.length));
      }
    }
  }
}
