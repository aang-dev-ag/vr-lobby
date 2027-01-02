/**
 * One conversation with one agent process: starts it, speaks ACP with it, keeps it in a mode in which
 * it asks the player (or in the one of its modes that its owner chose), and turns
 * what it does into events. The conversations are kept by slots.ts.
 */
import { cleanText, type AgentStatus, type HostedAgent } from '../../../agentUi/types.ts';
import type { TracePiece } from '../../agentTrace.ts';
import type { McpIngressManifest } from '../../../minimalBridge/wire.ts';
import { ACP_PROTOCOL_VERSION, AcpConnection, AUTH_REQUIRED, REQUEST_CANCELLED, RpcFailure, type LineChannel, type RpcId } from './client.ts';
import { isObject, type Json } from '../../../shared/json.ts';
import type { PermissionChoice } from '../../../agentUi/permissionModes.ts';
import { askingMode, knownAskMode, MAX_MODE_CHARS, modeLabel, modeProblem, notInMode, offeredModes, SessionModes, wrongMode, type ModeSelector } from './modes.ts';
import { SessionOptions, type ConfigKind, type OptionsSnapshot } from './options.ts';
import { decide, UNASKED_ROOM_TOOLS, type Ask } from './permissions.ts';
import { firstPrompt, ownWords, roomMcpServers } from './prompts.ts';
import { claudeSessionMeta } from './sandbox.ts';
import { TraceLog } from './trace.ts';

const MAX_REPLY_CHARS = 8000;
const MAX_THOUGHT_CHARS = 2000;
const MAX_ACTIVITY_CHARS = 120;
const MAX_PAST_LINES = 200;
const MAX_LISTED = 60;
/** An agent that leaves its mode more often than this within a minute is not kept. */
const MAX_MODE_REVERTS = 5;
const MODE_ATTEMPTS = 6;

export interface Timeouts {
  /** For starting, `initialize` and opening the session together: `npx` may download. */
  start: number;
  /** A turn without a sign of life for this long is cancelled; 0: never. */
  idle: number;
  /** A question nobody answers is answered `cancelled`; 0: never. */
  permission: number;
  /** An agent that has not ended its turn this long after a cancel is shut down. */
  cancelGrace: number;
  /** For `session/load`, before a fresh session is opened instead. */
  load: number;
  /** For the agent to change its mode or an option, or to list its sessions. */
  mode: number;
  /** An unanswered confirmation of a permission mode goes away. */
  confirm: number;
}

export const DEFAULT_TIMEOUTS: Timeouts = {
  start: 120_000,
  idle: 300_000,
  permission: 300_000,
  cancelGrace: 10_000,
  load: 30_000,
  mode: 10_000,
  confirm: 60_000,
};

export interface PastLine {
  from: 'player' | 'agent';
  text: string;
}

export type SessionEvent =
  /** What `view()` gives, or what a later page would need, may have changed. */
  | { type: 'changed' }
  /** The request is with the agent: a later page has to know before it can send it again. */
  | { type: 'sent' }
  /** `again`: all that was written in the turn before the page was loaded again. */
  | { type: 'reply'; turn: number; text: string; thought: boolean; again?: true }
  | { type: 'done'; turn: number; text: string; stop: string }
  | { type: 'trace'; piece: TracePiece }
  | { type: 'title'; title: string }
  | { type: 'past'; lines: PastLine[] };

export interface SessionConfig {
  /** What it is called until it has introduced itself. */
  name: string;
  providerId: string;
  ingress: McpIngressManifest | undefined;
  /** Tells this process's MCP sessions from those of others. */
  tag: string;
  /** What it is told before its first request, in place of the usual introduction. */
  introduction?: string | undefined;
  timeouts: Timeouts;
  defaultModel?: string | undefined;
  defaultEffort?: string | undefined;
  /** Sees every message, `to` the agent or from it. */
  tap?: (to: boolean, line: string) => void;
  /**
   * The permission mode its owner chose for it among those the agent offers, by the agent's id; null: one
   * that asks. Never an answer in the player's place. Read where the mode is set: at the start, before
   * each turn, and when `syncMode` says the choice may have changed.
   */
  mode: () => string | null;
  /** Numbers of turns and questions, which a page must not meet twice. */
  next: () => number;
  emit: (event: SessionEvent) => void;
}

/** What a page that was loaded again needs to go on with a process that lived on. */
export interface LiveState {
  handle_id: string;
  seq: number;
  rpc_next: number;
  name: string;
  cwd: string;
  tag: string;
  greeted: boolean;
  can_load: boolean;
  can_list: boolean;
  modes: ModeSelector[];
  options: OptionsSnapshot;
  turn: { rpc_id: number; n: number; text: string; cancelled: boolean } | null;
  questions: Array<{ rpc_id: RpcId; params: Json }>;
}

interface Turn {
  n: number;
  rpcId: number;
  text: string;
  sent: boolean;
  cancelled: boolean;
  timedOut: boolean;
  /** A tool ran since the last piece of the answer. */
  toolSince: boolean;
}

interface Question {
  id: string;
  rpcId: RpcId;
  params: Json;
  ask: Ask;
  timer: ReturnType<typeof setTimeout> | undefined;
}

type Failure = { code: string; message: string };

const failure = (code: string, message: string): Failure => ({ code, message: cleanText(message, 400) });

class Refused extends Error {
  constructor(readonly why: Failure) {
    super(why.message);
  }
}

/** What an agent's failure is to the player. A provider's answer can be pages of JSON: one line of it is kept. */
export function describeFailure(e: unknown): Failure {
  if (e instanceof Refused) return e.why;
  if (!(e instanceof RpcFailure) || e.kind !== 'agent') return failure('internal', e instanceof Error ? e.message : String(e));
  if (e.code === AUTH_REQUIRED) {
    return failure('auth_required', "The agent is not signed in. Sign in with the agent's own program in a terminal, then try again.");
  }
  let said = cleanText(e.message, 240);
  const data = isObject(e.data) ? (typeof e.data.details === 'string' ? e.data.details : e.data.message) : undefined;
  const more = cleanText(data, 240);
  if (more && more !== said) said = `${said}: ${more}`.slice(0, 300);
  return failure('agent_error', `The agent reported an error: ${said || `code ${e.code}`}`);
}

const textOf = (content: unknown): string => (isObject(content) && content.type === 'text' && typeof content.text === 'string' ? content.text : '');

export class AcpSession {
  status: AgentStatus = 'starting';
  sessionId: string | null = null;
  canLoad = false;
  /** It ended while it was opening its last session: another start may go better without it. */
  diedLoading = false;
  private canList = false;
  private cwd = '';
  private name: string;
  private tag: string;
  private activity = '';
  private activityTool = '';
  private failed: Failure | null = null;
  private turnError: Failure | null = null;
  private connection: AcpConnection | null = null;
  private turn: Turn | null = null;
  /** What was chosen of model and effort while a turn ran. */
  private readonly wishes = new Map<ConfigKind, { value: string; settle: (done: boolean) => void }>();
  private questions: Question[] = [];
  private greeted = false;
  /** `session/load` is under way: what the agent sends meanwhile is the past. */
  private loading = false;
  private opening = false;
  private past: PastLine[] = [];
  private pastOpen = false;
  private stderrTail = '';
  private readonly modes = new SessionModes();
  private readonly options = new SessionOptions();
  private reverts: number[] = [];
  /** The owner's choice as the mode last followed it. */
  private wished: string | null = null;
  /** The chosen mode that the agent did not take, and why, in words for the player. */
  private refused: { mode: string; why: string } | null = null;
  private guard: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly traces: TraceLog;

  constructor(
    private readonly channel: LineChannel,
    private readonly config: SessionConfig,
  ) {
    this.name = config.name;
    this.tag = config.tag;
    this.traces = new TraceLog((piece) => config.emit({ type: 'trace', piece }));
  }

  get mcpTag(): string {
    return this.tag;
  }

  private open(nextId: number): AcpConnection {
    this.connection = new AcpConnection(
      this.channel,
      {
        notification: (method, params) => this.onNotification(method, params),
        request: (id, method, params) => this.onRequest(id, method, params),
        stderr: (text) => {
          this.stderrTail = (this.stderrTail + text).slice(-1000);
        },
        closed: (why) => this.lost(why),
        ...(this.config.tap ? { tap: this.config.tap } : {}),
      },
      nextId,
    );
    return this.connection;
  }

  // --- Starting.

  /** Opens `resume`, or a new session where that is not possible. Never rejects: what goes wrong is its status. */
  async start(resume: string | null): Promise<boolean> {
    const timer = setTimeout(() => {
      this.fail(failure('timeout', `${this.name} did not get ready within ${Math.round(this.config.timeouts.start / 1000)} seconds.`));
    }, this.config.timeouts.start);
    try {
      await this.boot(resume);
      if (this.failed || this.status !== 'starting') return false;
      this.status = 'idle';
      this.changed();
      return true;
    } catch (e) {
      // A closed connection says nothing; the exit that caused it was told already.
      this.fail(describeFailure(e));
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async boot(resume: string | null): Promise<void> {
    const connection = this.open(1);
    const hello = await connection.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: 'vr-lobby', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }).result;
    if (hello.protocolVersion !== ACP_PROTOCOL_VERSION) {
      const theirs = cleanText(String(hello.protocolVersion), 20);
      throw new Refused(
        failure('protocol', `${this.name} speaks version ${theirs} of the Agent Client Protocol; the lobby speaks version ${ACP_PROTOCOL_VERSION}.`),
      );
    }
    const info = isObject(hello.agentInfo) ? hello.agentInfo : {};
    const rawName = typeof info.name === 'string' ? info.name : '';
    const rawTitle = typeof info.title === 'string' ? info.title : '';
    const introduced = cleanText(info.title, 24) || cleanText(info.name, 80).replace(/^@[^/]*\//, '').slice(0, 24);
    if (introduced) this.name = introduced;
    const capabilities = isObject(hello.agentCapabilities) ? hello.agentCapabilities : {};
    const mcp = isObject(capabilities.mcpCapabilities) ? capabilities.mcpCapabilities : {};
    const sessions = isObject(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities : {};
    this.canLoad = capabilities.loadSession === true;
    this.canList = this.canLoad && isObject(sessions.list);
    this.cwd = this.channel.cwd ?? '';
    const meta = claudeSessionMeta(rawName, rawTitle, this.config.providerId);
    const params: Json = {
      cwd: this.cwd || '/',
      mcpServers: roomMcpServers(this.config.ingress, mcp.http === true, this.tag),
      ...(meta ? { _meta: meta } : {}),
    };
    this.opening = true;
    try {
      if (!(resume !== null && this.canLoad && (await this.load(connection, resume, params)))) {
        await this.openNew(connection, params);
      }
      this.wished = this.config.mode();
      await this.keepMode();
    } finally {
      this.opening = false;
    }
    await this.applyDefaults();
  }

  private async openNew(connection: AcpConnection, params: Json): Promise<void> {
    this.modes.clear();
    this.options.clear();
    this.sessionId = null;
    await connection.request('session/new', params, {
      // Updates of a new session may follow its answer closely: they are its own from here.
      onResult: (result) => {
        if (typeof result.sessionId === 'string' && result.sessionId) this.sessionId = result.sessionId;
        this.absorb(result);
      },
    }).result;
    if (this.sessionId === null) throw new Refused(failure('protocol', `${this.name} did not open a session.`));
  }

  /** One attempt: whatever goes wrong, a fresh session is opened. */
  private async load(connection: AcpConnection, previous: string, params: Json): Promise<boolean> {
    this.loading = true;
    this.past = [];
    this.pastOpen = false;
    this.sessionId = previous;
    this.modes.clear();
    this.options.clear();
    try {
      await connection.request(
        'session/load',
        { ...params, sessionId: previous },
        { timeoutMs: this.config.timeouts.load, onResult: (result) => this.absorb(result) },
      ).result;
    } catch (e) {
      if (e instanceof RpcFailure && e.kind === 'closed') throw e;
      this.traces.note('note', `the last session could not be opened again: ${describeFailure(e).message}`);
      return false;
    } finally {
      this.loading = false;
    }
    this.greeted = true;
    const lines = this.past.map((l) => (l.from === 'player' ? { ...l, text: ownWords(l.text) } : l)).filter((l) => l.text.trim());
    if (lines.length) this.config.emit({ type: 'past', lines });
    this.past = [];
    return true;
  }

  private absorb(said: Json): void {
    this.modes.absorb(said);
    this.options.absorb(said);
  }

  private async applyDefaults(): Promise<void> {
    const { defaultModel, defaultEffort } = this.config;
    if (defaultModel !== undefined) await this.applyOption('model', defaultModel);
    if (defaultEffort !== undefined) await this.applyOption('effort', defaultEffort);
  }

  // --- The agent's permission mode: the one its owner chose, and without a choice one that asks.

  private askMode(): string | undefined {
    return knownAskMode(this.name, this.config.providerId);
  }

  /** The modes to choose among, as the agent names them. */
  permissionModes(): PermissionChoice[] {
    return offeredModes(this.modes, this.askMode());
  }

  /** The chosen mode, where the agent offers it and has not refused it; null: one that asks. */
  private target(): string | null {
    const chosen = this.config.mode();
    if (chosen === null || this.refused?.mode === chosen) return null;
    return this.permissionModes().some((m) => m.id === chosen) ? chosen : null;
  }

  /** The first place where the agent is not in the mode it is to be in. */
  private offMode(): ModeSelector | null {
    const target = this.target();
    return target === null ? wrongMode(this.modes, this.askMode()) : notInMode(this.modes, target);
  }

  /** Why the agent is not in the mode chosen for it, for the player; null while it is. */
  private modeNote(): string | null {
    const chosen = this.config.mode();
    if (chosen === null || this.target() !== null) return null;
    if (this.refused?.mode === chosen) return this.refused.why;
    // Nothing is said of an agent that has not named its modes yet.
    return this.modes.selectors().length === 0 ? null : `${this.name} has no mode "${cleanText(chosen, 40)}", so it asks you every time.`;
  }

  /**
   * Before anything is asked of the agent, it has to be in the mode its owner chose, and without a choice
   * in one that asks. An agent that does not take the chosen mode is put into the asking one, never left
   * where it went instead.
   */
  private async keepMode(): Promise<void> {
    const target = this.target();
    if (target !== null) {
      const why = await this.enter(target);
      if (why === null) return;
      this.refused = { mode: target, why: `${this.name} did not go into the mode "${cleanText(target, 40)}" (${cleanText(why, 160)}), so it asks you every time.` };
      this.traces.note('note', this.refused.why);
    }
    await this.keepAsking();
  }

  /** Null when the agent is in mode `target` everywhere; else why it is not. */
  private async enter(target: string): Promise<string | null> {
    for (let attempt = 0; attempt < MODE_ATTEMPTS; attempt++) {
      const selector = notInMode(this.modes, target);
      if (!selector) return null;
      let confirmed: boolean;
      try {
        confirmed = await this.requestMode(selector, target);
      } catch (e) {
        if (e instanceof RpcFailure && e.kind === 'closed') throw e;
        return describeFailure(e).message;
      }
      if (!confirmed) return 'it did not confirm the change';
      // An agent may answer with another mode: Claude Code takes "Accept edits" where the model has no auto mode.
      const now = this.modes.selectors().find((s) => s.configId === selector.configId);
      if (now && now.current !== target) return `it went into "${modeLabel(now)}" instead`;
    }
    return notInMode(this.modes, target) ? 'it did not stay in it' : null;
  }

  private async keepAsking(): Promise<void> {
    let why = 'it did not stay in one that asks';
    const extra = this.askMode();
    for (let attempt = 0; attempt < MODE_ATTEMPTS; attempt++) {
      const selector = wrongMode(this.modes, extra);
      if (!selector) return;
      const target = askingMode(selector, extra)?.id;
      if (target === undefined) throw new Refused(failure('mode', modeProblem(selector, 'it offers none that is known to ask')));
      if (!(await this.setMode(selector, target))) why = 'it did not confirm the change';
    }
    const still = wrongMode(this.modes, extra);
    if (still) throw new Refused(failure('mode', modeProblem(still, why)));
  }

  /** Into a mode that asks. False when the agent did not confirm it; one that fails at it is not used. */
  private async setMode(selector: ModeSelector, target: string): Promise<boolean> {
    try {
      return await this.requestMode(selector, target);
    } catch (e) {
      if (e instanceof RpcFailure && e.kind === 'closed') throw e;
      const reason = `changing it to "${cleanText(target, 40)}" failed: ${describeFailure(e).message}`;
      throw new Refused(failure('mode', modeProblem(selector, reason)));
    }
  }

  /** Asks the agent for a mode. False when it did not confirm it; rejects when it refused. */
  private async requestMode(selector: ModeSelector, target: string): Promise<boolean> {
    if (!this.connection || this.sessionId === null) throw new RpcFailure('closed', 'the connection closed');
    this.modes.awaiting(selector.configId);
    const [method, params]: [string, Json] =
      selector.configId === null
        ? ['session/set_mode', { sessionId: this.sessionId, modeId: target }]
        : ['session/set_config_option', { sessionId: this.sessionId, configId: selector.configId, value: target }];
    await this.connection.request(method, params, { timeoutMs: this.config.timeouts.mode, onResult: (r) => this.absorb(r) }).result;
    return this.modes.answered(selector.configId, target);
  }

  /**
   * The agent has said which mode it is in, or its owner's choice may have changed. If the mode is not the
   * one it is to be, it is put there at once, or the agent is stopped.
   */
  private modesChanged(): void {
    if (this.opening || this.guard || this.sessionId === null || this.failed || this.status === 'stopped') return;
    const chosen = this.config.mode();
    // Chosen again, after another: the agent is asked once more.
    if (this.refused && this.refused.mode !== chosen) this.refused = null;
    // The choice changed: that is its owner's doing, not the agent leaving its mode.
    const switched = chosen !== this.wished;
    this.wished = chosen;
    const wrong = this.offMode();
    if (!wrong) return;
    let tooOften = false;
    if (!switched) {
      const now = Date.now();
      this.reverts = [...this.reverts.filter((at) => now - at < 60_000), now];
      tooOften = this.reverts.length > MAX_MODE_REVERTS;
    }
    const back = async (): Promise<void> => {
      try {
        if (tooOften) throw new Refused(failure('mode', modeProblem(wrong, 'it keeps leaving the mode it is to be in')));
        await this.keepMode();
        const target = this.target();
        const into = target === null ? 'the mode that asks you' : `the mode "${cleanText(target, 40)}"`;
        if (!switched) this.traces.note('note', `put back into ${into}: it had changed to "${cleanText(wrong.current, 40)}"`);
        // One that did not take the mode chosen has said so already.
        else if (target !== null || chosen === null) this.traces.note('note', `now in ${into}, as you chose`);
      } catch (e) {
        this.sendCancel();
        this.fail(describeFailure(e));
      }
    };
    this.guard = back().finally(() => {
      this.guard = null;
      // One that came while the last was being dealt with.
      this.modesChanged();
      this.changed();
    });
  }

  /** Its owner's choice may have changed: the mode follows it, also while a turn runs. */
  syncMode(): void {
    this.modesChanged();
  }

  // --- Turns: one at a time.

  get busy(): boolean {
    return this.turn !== null;
  }

  /** Whether the agent was given the turn: it may have to change its mode first. */
  get turnSent(): boolean {
    return this.turn?.sent === true;
  }

  /** Starts a turn. False when it cannot take one now. */
  prompt(text: string): boolean {
    if (this.status !== 'idle' || this.turn) return false;
    this.turn = { n: this.config.next(), rpcId: 0, text: '', sent: false, cancelled: false, timedOut: false, toolSince: false };
    this.turnError = null;
    this.status = 'working';
    this.changed();
    void this.runTurn(this.turn, text);
    return true;
  }

  private async runTurn(turn: Turn, text: string): Promise<void> {
    // It may have changed its mode since the last turn, and be on its way back.
    await this.guard;
    // Whose turn it is counts for the mode, and is known by now (requests.ts `send`, modeControl.ts `modeFor`).
    this.modesChanged();
    while (this.guard) await this.guard;
    if (this.turn !== turn) return;
    if (turn.cancelled || !this.connection || this.sessionId === null) {
      this.finish(turn, 'cancelled', null);
      return;
    }
    const full = this.greeted ? text : `${this.config.introduction ?? firstPrompt()}\n\n${text}`;
    turn.sent = true;
    const request = this.connection.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: full }] });
    turn.rpcId = request.id;
    this.alive();
    this.config.emit({ type: 'sent' });
    await this.awaitTurn(turn, request.result);
  }

  private async awaitTurn(turn: Turn, result: Promise<Json>): Promise<void> {
    let stop = 'error';
    let why: Failure | null = null;
    try {
      const answer = await result;
      stop = cleanText(answer.stopReason, 40) || 'end_turn';
      // Not before: a prompt that failed may never have reached the model.
      this.greeted = true;
    } catch (e) {
      // The connection went away: `onClosed` says why.
      if (e instanceof RpcFailure && e.kind === 'closed') return;
      if (turn.cancelled && e instanceof RpcFailure && e.code === REQUEST_CANCELLED) stop = 'cancelled';
      else why = describeFailure(e);
    }
    if (turn.timedOut && !why) {
      const seconds = Math.round(this.config.timeouts.idle / 1000);
      why = failure('timeout', `${this.name} gave no sign of life for ${seconds} seconds, so the turn was stopped.`);
    }
    this.finish(turn, why ? 'error' : stop, why);
  }

  private finish(turn: Turn, stop: string, why: Failure | null): void {
    if (this.turn !== turn) return;
    this.turn = null;
    clearTimeout(this.idleTimer);
    clearTimeout(this.graceTimer);
    this.dropQuestions();
    this.activity = '';
    if (why) this.turnError = why;
    if (stop !== 'end_turn') this.traces.note('note', `the turn ended: ${stop}`);
    if (this.status === 'working' || this.status === 'waiting-permission') this.status = 'idle';
    this.grantWishes();
    this.config.emit({ type: 'done', turn: turn.n, text: turn.text, stop });
    this.changed();
  }

  /** A sign of life: the turn has its time again. */
  private alive(): void {
    clearTimeout(this.idleTimer);
    const turn = this.turn;
    const limit = this.config.timeouts.idle;
    // Not counted while the player is being asked.
    if (!turn?.sent || turn.cancelled || this.questions.length || limit === 0) return;
    this.idleTimer = setTimeout(() => {
      turn.timedOut = true;
      this.cancel();
    }, limit);
  }

  private sendCancel(): void {
    if (this.connection && this.sessionId !== null) this.connection.notify('session/cancel', { sessionId: this.sessionId });
  }

  /** Stops the turn. Its end is told like any other, with stop reason `cancelled`. */
  cancel(): boolean {
    const turn = this.turn;
    if (!turn || turn.cancelled) return false;
    turn.cancelled = true;
    this.dropQuestions();
    if (!turn.sent) return true;
    this.sendCancel();
    this.graceTimer = setTimeout(() => {
      this.fail(failure('timeout', `${this.name} did not stop when asked to, and was shut down.`));
    }, this.config.timeouts.cancelGrace);
    return true;
  }

  // --- Questions to the player.

  private onRequest(id: RpcId, method: string, params: Json): void {
    if (method !== 'session/request_permission') {
      this.connection?.refuse(id, -32601, 'Method not found');
    } else if (this.sessionId === null || params.sessionId !== this.sessionId) {
      this.connection?.refuse(id, -32602, 'Unknown session.');
    } else {
      this.onPermission(id, params);
    }
  }

  private answer(rpcId: RpcId, option: string | null): void {
    const outcome = option === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: option };
    this.connection?.respond(rpcId, { outcome });
  }

  private onPermission(rpcId: RpcId, params: Json): void {
    this.alive();
    const turn = this.turn;
    if (!turn?.sent || turn.cancelled || this.failed) {
      this.answer(rpcId, null);
      return;
    }
    const decision = decide(params, { cwd: this.cwd, ownTools: UNASKED_ROOM_TOOLS });
    if ('deny' in decision) {
      this.answer(rpcId, decision.deny.option);
      this.traces.note('note', `blocked by sandbox: ${decision.deny.reason}`);
      return;
    }
    if ('auto' in decision) {
      this.answer(rpcId, decision.auto);
      return;
    }
    // Whatever the agent asks is the player's to answer, in every mode.
    const { ask } = decision;
    this.traces.note('note', `asked you: ${ask.view.title}`);
    const limit = this.config.timeouts.permission;
    const question: Question = { id: `p${this.config.next()}`, rpcId, params, ask, timer: undefined };
    if (limit > 0) question.timer = setTimeout(() => this.settle(question, null), limit);
    this.questions.push(question);
    this.questionsChanged();
  }

  private approved(ask: Ask): void {
    this.traces.note('note', `allowed by you: ${ask.view.title} | ${ask.view.detail[0] ?? ''}`);
    this.activity = cleanText(`approved: ${ask.view.title}`, MAX_ACTIVITY_CHARS);
    this.activityTool = '';
    this.changed();
  }

  private questionsChanged(): void {
    if (this.questions.length && this.status === 'working') this.status = 'waiting-permission';
    else if (!this.questions.length && this.status === 'waiting-permission') this.status = 'working';
    this.alive();
    this.changed();
  }

  private settle(question: Question, option: string | null): void {
    const at = this.questions.indexOf(question);
    if (at < 0) return;
    this.questions.splice(at, 1);
    clearTimeout(question.timer);
    this.answer(question.rpcId, option);
    this.questionsChanged();
  }

  /** Answers every open question as cancelled. Never as allowed. */
  private dropQuestions(): void {
    for (const question of [...this.questions]) this.settle(question, null);
  }

  /**
   * The player's answer to the question that is shown; without an option, cancelled. False when there is
   * no such question or option: the question is then put again under a new id, as a page lets the player
   * answer an id only once.
   */
  answerPermission(id: string, optionId?: string): boolean {
    const question = this.questions.find((q) => q.id === id);
    if (!question) return false;
    const option = optionId === undefined ? null : question.ask.optionIds[optionId];
    if (option === undefined) {
      question.id = `p${this.config.next()}`;
      this.changed();
      return false;
    }
    this.settle(question, option);
    return true;
  }

  /** The player chose a mode that asks less, and wants the question they saw waiting allowed, this once. */
  allowWaiting(id: string): void {
    const head = this.questions[0];
    if (!head || head.id !== id || head.ask.allowOnce === null) return;
    this.approved(head.ask);
    this.settle(head, head.ask.allowOnce);
  }

  // --- Model and effort.

  private async applyOption(kind: ConfigKind, value: string): Promise<boolean> {
    const selector = this.options.selector(kind);
    if (!selector?.available.some((o) => o.value === value) || !this.connection || this.sessionId === null) return false;
    if (selector.current === value) return true;
    const [method, params]: [string, Json] =
      selector.configId === null
        ? ['session/set_model', { sessionId: this.sessionId, modelId: value }]
        : ['session/set_config_option', { sessionId: this.sessionId, configId: selector.configId, value }];
    try {
      await this.connection.request(method, params, { timeoutMs: this.config.timeouts.mode, onResult: (r) => this.absorb(r) }).result;
    } catch (e) {
      this.traces.note('note', `could not change ${kind}: ${describeFailure(e).message}`);
      return false;
    }
    if (kind === 'model') this.options.setLegacyModel(value);
    this.changed();
    return true;
  }

  /** The model or effort that waits for the running turn to end. */
  get waitingConfig(): ConfigKind[] {
    return [...this.wishes.keys()];
  }

  /** The turn is over: what was chosen during it is asked for now, before the next request goes out. */
  private grantWishes(): void {
    const wishes = [...this.wishes];
    this.wishes.clear();
    for (const [kind, wish] of wishes) void (this.status === 'idle' ? this.setConfig(kind, wish.value) : Promise.resolve(false)).then(wish.settle);
  }

  /**
   * Changes the model or effort: now while idle. During a turn it is kept and asked for by itself as soon as the
   * turn has ended, and the answer comes then.
   */
  async setConfig(kind: ConfigKind, value: string): Promise<boolean> {
    if (this.turn && (this.status === 'working' || this.status === 'waiting-permission')) {
      if (!this.options.selector(kind)?.available.some((o) => o.value === value)) return false;
      // A later choice takes the place of one that still waits.
      this.wishes.get(kind)?.settle(false);
      return new Promise((settle) => {
        this.wishes.set(kind, { value, settle });
        this.changed();
      });
    }
    if (this.status !== 'idle' || this.turn) return false;
    const done = await this.applyOption(kind, value);
    // Another model may have the mode that the last one did not.
    if (done && kind === 'model') {
      this.refused = null;
      this.modesChanged();
    }
    // Whatever became of it, the page is not left showing a choice that was not taken.
    this.changed();
    return done;
  }

  // --- What the agent sends without being asked.

  private onNotification(method: string, params: Json): void {
    if (method === '$/cancel_request') {
      const taken = this.questions.find((q) => q.rpcId === params.requestId);
      if (taken) this.settle(taken, null);
      return;
    }
    const update = params.update;
    if (method !== 'session/update' || this.sessionId === null || params.sessionId !== this.sessionId || !isObject(update)) return;
    // Turn or no turn.
    if (this.modes.absorb(update)) {
      this.modesChanged();
      this.changed();
    }
    this.options.absorb(update);
    if (update.sessionUpdate === 'config_option_update') this.changed();
    if (update.sessionUpdate === 'session_info_update') {
      const title = cleanText(update.title, 80);
      if (title) this.config.emit({ type: 'title', title });
    }
    if (this.loading) this.remember(update);
    else this.onTurnUpdate(update);
  }

  /** One update of an earlier session, while it is opened again. */
  private remember(update: Json): void {
    const kind = update.sessionUpdate;
    if (kind === 'tool_call') this.pastOpen = false;
    if (kind !== 'user_message_chunk' && kind !== 'agent_message_chunk') return;
    const from = kind === 'user_message_chunk' ? 'player' : 'agent';
    const piece = cleanText(textOf(update.content), MAX_REPLY_CHARS, true);
    const last = this.past.at(-1);
    if (this.pastOpen && last?.from === from) last.text = (last.text + piece).slice(0, MAX_REPLY_CHARS);
    else if (piece.trim()) this.past.push({ from, text: piece });
    this.pastOpen = true;
    if (this.past.length > MAX_PAST_LINES) this.past.shift();
  }

  private onTurnUpdate(update: Json): void {
    const turn = this.turn;
    if (!turn?.sent) return;
    this.alive();
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.onMessage(turn, textOf(update.content));
        break;
      case 'agent_thought_chunk': {
        const piece = cleanText(textOf(update.content), MAX_THOUGHT_CHARS, true);
        if (!piece) break;
        this.traces.note('thought', piece);
        this.config.emit({ type: 'reply', turn: turn.n, text: piece, thought: true });
        break;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.onTool(turn, update);
        break;
      // Plans, usage, and whatever a later version of the protocol adds.
      default:
    }
  }

  private onMessage(turn: Turn, text: string): void {
    const room = MAX_REPLY_CHARS - turn.text.length;
    let piece = cleanText(text, MAX_REPLY_CHARS, true);
    if (!piece || room <= 0) return;
    // Words on either side of a tool call are separate remarks.
    if (turn.toolSince && turn.text && !turn.text.endsWith('\n')) piece = `\n\n${piece}`;
    piece = piece.slice(0, room);
    turn.toolSince = false;
    turn.text += piece;
    this.config.emit({ type: 'reply', turn: turn.n, text: piece, thought: false });
    this.changed();
  }

  private onTool(turn: Turn, update: Json): void {
    turn.toolSince = true;
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    const title = cleanText(update.title, MAX_ACTIVITY_CHARS);
    const over = update.status === 'completed' || update.status === 'failed';
    this.traces.tool(`${turn.n}:${id}`, title, over ? String(update.status) : '');
    if (title && !over) {
      this.activity = title;
      this.activityTool = id;
    } else if (over && id === this.activityTool) {
      this.activity = '';
    }
    this.changed();
  }

  /** What it thought and did: all there is, for a window that opens later. */
  trace(): TracePiece[] {
    return this.traces.all();
  }

  // --- Failing and stopping.

  /** The process or the connection is gone. */
  lost(why: string): void {
    if (this.status === 'stopped') return;
    const said = cleanText(this.stderrTail.trim().split('\n').at(-1), 200);
    this.fail(failure('exited', `${this.name} ended unexpectedly (${why}${said ? `: ${said}` : ''}).`));
  }

  /** The agent is of no use any more. */
  private fail(why: Failure): void {
    if (this.failed || this.status === 'stopped') return;
    this.failed = why;
    this.diedLoading = this.loading;
    this.traces.note('error', why.message);
    this.dropQuestions();
    this.status = 'error';
    if (this.turn) this.finish(this.turn, 'error', why);
    this.changed();
    if (this.connection) this.connection.close();
    else this.channel.close();
  }

  /** Stops the turn and ends the process. */
  close(): void {
    if (this.turn) {
      this.cancel();
      this.finish(this.turn, 'cancelled', null);
    }
    this.dropQuestions();
    this.status = 'stopped';
    if (this.connection) this.connection.close();
    else this.channel.close();
  }

  /** The page goes: the process stays for the next one, its questions unanswered. */
  detach(): void {
    clearTimeout(this.idleTimer);
    clearTimeout(this.graceTimer);
    for (const q of this.questions) clearTimeout(q.timer);
    if (this.connection) this.connection.detach();
    else this.channel.detach();
  }

  // --- Telling.

  private changed(): void {
    this.config.emit({ type: 'changed' });
  }

  view(): HostedAgent {
    const busy = this.status === 'working' || this.status === 'waiting-permission';
    const agent: HostedAgent = { name: this.name, status: this.status, provider_id: this.config.providerId };
    if (busy && this.activity) agent.activity = this.activity;
    const error = this.failed ?? (this.status === 'idle' ? this.turnError : null);
    if (error) agent.error = error;
    const head = this.questions[0];
    if (head && this.status === 'waiting-permission') agent.permission = { id: head.id, ...head.ask.view };
    if (this.sessionId === null || this.failed || this.status === 'stopped') return agent;
    const mode = this.modes.selectors()[0];
    if (mode) agent.mode = modeLabel(mode).slice(0, MAX_MODE_CHARS);
    const offered = this.permissionModes();
    if (offered.length > 0) {
      agent.permissions = {
        current: this.target() ?? (mode && askingMode(mode, this.askMode())?.id) ?? offered[0]!.id,
        options: offered.map((m) => ({ value: m.id, name: m.name, ...(m.does ? { note: m.does } : {}) })),
      };
    }
    const note = this.modeNote();
    if (note) agent.permission_note = cleanText(note, 240);
    const model = this.options.view('model');
    if (model) agent.model = model;
    const effort = this.options.view('effort');
    if (effort) agent.effort = effort;
    return agent;
  }

  /** The agent's own sessions, newest first; null when it cannot say. */
  async list(): Promise<Array<{ id: string; title: string; updated_ms: number }> | null> {
    if (!this.canList || !this.connection || this.failed) return null;
    try {
      const answer = await this.connection.request('session/list', { cwd: this.cwd || '/' }, { timeoutMs: this.config.timeouts.mode }).result;
      const rows: Array<{ id: string; title: string; updated_ms: number }> = [];
      for (const s of Array.isArray(answer.sessions) ? answer.sessions.slice(0, MAX_LISTED) : []) {
        if (!isObject(s) || typeof s.sessionId !== 'string' || !s.sessionId || s.sessionId.length > 512) continue;
        const at = typeof s.updatedAt === 'string' ? Date.parse(s.updatedAt) : NaN;
        rows.push({ id: s.sessionId, title: cleanText(s.title, 80), updated_ms: Number.isFinite(at) ? at : 0 });
      }
      return rows;
    } catch {
      // It did not list them; what the page has kept is shown.
      return null;
    }
  }

  // --- Across a reload.

  snapshot(): LiveState | null {
    if (this.channel.handleId === null || this.sessionId === null || this.opening || this.failed || this.status === 'stopped') return null;
    const turn = this.turn;
    return {
      handle_id: this.channel.handleId,
      seq: this.channel.seq,
      rpc_next: this.connection?.nextId ?? 1,
      name: this.name,
      cwd: this.cwd,
      tag: this.tag,
      greeted: this.greeted,
      can_load: this.canLoad,
      can_list: this.canList,
      modes: this.modes.snapshot().map((s) => ({ ...s })),
      options: this.options.snapshot(),
      turn: turn?.sent ? { rpc_id: turn.rpcId, n: turn.n, text: turn.text, cancelled: turn.cancelled } : null,
      questions: this.questions.map((q) => ({ rpc_id: q.rpcId, params: q.params })),
    };
  }

  /**
   * Goes on with a process an earlier page started, as `live` left it. To be called before the channel
   * replays what it has: the lines after `live.seq` are news.
   */
  restore(sessionId: string, live: LiveState): void {
    this.sessionId = sessionId;
    this.name = live.name;
    this.cwd = live.cwd;
    this.tag = live.tag;
    this.greeted = live.greeted;
    this.canLoad = live.can_load;
    this.canList = live.can_list;
    this.modes.restore(live.modes);
    this.options.restore(live.options);
    this.status = 'idle';
    const connection = this.open(live.rpc_next);
    const kept = live.turn;
    if (!kept) return;
    const turn: Turn = { n: kept.n, rpcId: kept.rpc_id, text: kept.text, sent: true, cancelled: kept.cancelled, timedOut: false, toolSince: false };
    this.turn = turn;
    this.status = 'working';
    void this.awaitTurn(turn, connection.expect(kept.rpc_id));
    if (kept.text) this.config.emit({ type: 'reply', turn: turn.n, text: kept.text, thought: false, again: true });
    for (const q of live.questions) this.onPermission(q.rpc_id, q.params);
    this.alive();
  }
}
