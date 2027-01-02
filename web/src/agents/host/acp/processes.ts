/**
 * The process of each conversation: what it is started with, how it is started for the first time or again, and how one
 * that outlived the page or the connection is gone on with. When that is done, and for which, is decided in slots.ts.
 */
import type { MinimalBridgePrefs, MinimalTransport } from '../../../minimalBridge/contracts.ts';
import { ExecChannel, ExecRouter, openHttpChannel, openSocketChannel, type LineChannel } from './client.ts';
import type { AcpHostOptions } from './hostContract.ts';
import type { AgentSource } from './options.ts';
import { introductionOf } from './prompts.ts';
import type { Records } from './records.ts';
import { AcpSession, type LiveState, type SessionEvent, type Timeouts } from './session.ts';
import { openSetup, playerInstructions, wire } from './setup.ts';
import { nameOf, type Slot } from './slot.ts';

/** Two failed restarts within this long, and a request no longer starts the agent by itself. */
const RESTART_WINDOW_MS = 60_000;

const random = (): string => Math.random().toString(36).slice(2, 10);

export interface ProcessesDeps {
  transport: MinimalTransport;
  slots: readonly Slot[];
  records: Records;
  timeouts: Timeouts;
  /** How an agent is reached; undefined for one that is not offered now. */
  kindOf: (source: string) => AgentSource['kind'] | undefined;
  getPrefs: () => MinimalBridgePrefs;
  modeFor: (slot: Slot) => () => string | null;
  isDisposed: () => boolean;
  /** What the process of a conversation says. */
  onEvent: (slot: Slot, event: SessionEvent) => void;
  /** Saves the conversation and tells the page; `now`: written at once. */
  changed: (slot: Slot, now?: boolean) => void;
  /** It is ready for the requests that wait. */
  drain: (slot: Slot) => void;
  publish: () => void;
  about: AcpHostOptions['about'];
  mcpIngressFor: AcpHostOptions['mcpIngressFor'];
}

export class Processes {
  private readonly router: ExecRouter;
  private counter = Date.now() % 1_000_000_000;

  constructor(private readonly deps: ProcessesDeps) {
    this.router = new ExecRouter(deps.transport);
  }

  /** What its persona sets. The plain persona of an agent goes by what the player chose for that agent. */
  private settingsOf(slot: Slot): { introduction?: string | undefined; model?: string | undefined; effort?: string | undefined; mode: () => string | null } {
    const { persona } = slot;
    const introduction = introductionOf(persona, [playerInstructions(slot.source), this.deps.about?.(slot.key) ?? ''].filter(Boolean).join('\n'));
    const mode = this.deps.modeFor(slot);
    if (persona) return { introduction, model: persona.model, effort: persona.effort, mode };
    const prefs = this.deps.getPrefs();
    const chosen = prefs.agent === slot.source ? prefs : undefined;
    return { introduction, model: chosen?.model, effort: chosen?.effort, mode };
  }

  private session(slot: Slot, channel: LineChannel, tag: string): AcpSession {
    slot.channel = channel instanceof ExecChannel ? channel : null;
    const { introduction, model, effort, mode } = this.settingsOf(slot);
    const session: AcpSession = new AcpSession(channel, {
      introduction,
      name: slot.source,
      providerId: slot.source,
      ingress: this.deps.mcpIngressFor ? this.deps.mcpIngressFor(slot.source) : this.deps.transport.manifest?.mcp_ingress,
      tag,
      timeouts: this.deps.timeouts,
      defaultModel: model,
      defaultEffort: effort,
      mode,
      tap: (to, line) => wire(nameOf(slot), to, line),
      next: () => ++this.counter,
      emit: (event) => {
        // What an earlier process still says does not count.
        if (slot.session === session && !this.deps.isDisposed()) this.deps.onEvent(slot, event);
      },
    });
    slot.session = session;
    return session;
  }

  private async connect(source: string): Promise<LineChannel> {
    // Before the process: what it is started with and told comes from there.
    await openSetup();
    const kind = this.deps.kindOf(source);
    if (kind === 'ws') return openSocketChannel(this.deps.transport, source);
    if (kind === 'http') return openHttpChannel(this.deps.transport, source);
    return ExecChannel.spawn(this.router, source);
  }

  /** Starts the agent of a conversation, for the first time or again. Resolves with whether it is ready. */
  launch(slot: Slot): Promise<boolean> {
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
        if (!this.deps.slots.includes(slot) || this.deps.isDisposed()) {
          channel.close();
          return false;
        }
        const session = this.session(slot, channel, `acp-${random()}`);
        const ready = await session.start(resume);
        if (ready) {
          slot.acpId = session.sessionId;
          // A persona's instance goes on in the new session: the old one is not another instance.
          if (slot.persona && before !== null && before !== slot.acpId) this.deps.records.delete(before);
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
        if (!this.deps.slots.includes(slot)) return false;
        this.deps.changed(slot, true);
        if (ready) this.deps.drain(slot);
        return ready;
      });
    slot.launching = launching;
    this.deps.publish();
    return launching;
  }

  /** Starts one that is gone. Only ever for something the player did. */
  async restart(slot: Slot): Promise<void> {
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
    else this.deps.drain(slot);
  }

  /** The connection was lost, or the page loaded anew: takes in what the process said meanwhile. */
  async replay(channel: ExecChannel, session: AcpSession): Promise<void> {
    try {
      const { truncated } = await channel.attach();
      if (truncated) console.warn('some of what the agent said while the page was away is lost');
    } catch (e) {
      session.lost(e instanceof Error ? e.message : String(e));
    }
  }

  /** Goes on with the process that ran a conversation before the page was loaded again. */
  async takeLive(slot: Slot, id: string, live: LiveState): Promise<void> {
    const channel = ExecChannel.of(this.router, live.handle_id, live.seq);
    const session = this.session(slot, channel, live.tag);
    session.restore(id, live);
    await this.replay(channel, session);
  }

  /** The processes themselves stay for the next page, within their grace time. */
  dispose(): void {
    this.router.dispose();
  }
}
