import * as THREE from 'three';
import type { HostedAgent } from '../agentUi/types.ts';
import type { Movable } from '../ui/movable.ts';
import { chatOfAgent, HOSTED_AGENT_ID, sessionStateWord, type AgentRef } from './agentChat.ts';
import { agentGizmoKey, agentMovable, type AgentChoices } from './agentGizmo.ts';
import { AgentTraces, type TracePiece } from './agentTrace.ts';
import type { ActorView } from './actorView.ts';
import type { Actors } from './actors.ts';
import { calledTo, type AgentBodies, type Talkable } from './agentBodies.ts';
import type { AgentLink } from './agentLink.ts';
import { BodyTouch } from './bodyTouch.ts';
import { ChatWindows, type ChatWindowView } from './chatWindow.ts';

/**
 * What ties an agent's body to its conversation window and its panel (docs/EMBODIED-AGENTS.md §3b): the body owns
 * them. Coming near one stands its gizmo over it (agentGizmo.ts), which moves the body and opens its menu: the
 * conversation, the panel, calling it over.
 */
const isOpenActive = (state: string): boolean => state === 'working' || state === 'asking' || state === 'starting';
const isAgentActive = (status: HostedAgent['status'] | undefined): boolean =>
  status === 'working' || status === 'waiting-permission' || status === 'starting';

const HOSTED_MARK: Partial<Record<HostedAgent['status'], string>> = {
  working: 'working',
  'waiting-permission': 'asks you',
  starting: 'starting',
  error: 'stopped',
  stopped: 'stopped',
};

const SIMPLE_MARK = { idle: '', asking: 'asks you', working: 'working' } as const;

function baseMark(open: { state: string } | undefined, agent: HostedAgent | null, fallback: Talkable['state']): string {
  if (open) return open.state === 'ready' ? '' : sessionStateWord(open.state as 'working' | 'asking' | 'starting' | 'ready' | 'error' | 'desktop');
  if (agent) return HOSTED_MARK[agent.status] ?? '';
  return SIMPLE_MARK[fallback];
}

function controlFor(opts: {
  desktop: boolean;
  isResuming: boolean;
  stoppingNow: boolean;
  paused: boolean;
  down: boolean;
  canPauseIdle: boolean;
  active: boolean;
}): ChatWindowView['control'] {
  if (opts.desktop) return undefined;
  if (opts.isResuming) return 'resuming';
  if (opts.stoppingNow) return 'stopping';
  if (opts.paused || opts.down) return 'resume';
  if (opts.active || opts.canPauseIdle) return 'stop';
  return undefined;
}

export interface AgentWindowsOptions {
  scene: {
    readonly inVR: boolean;
    getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 };
    touchTips(): ReadonlyArray<THREE.Vector3 | null>;
  };
  /** Looked up at each use: the link is made anew when the pairing changes. */
  link(): AgentLink;
  on(): boolean;
  actors: Pick<Actors, 'get' | 'has' | 'moveTo' | 'lookAt' | 'setPose' | 'remove'>;
  view(): Pick<ActorView, 'signPoint'>;
  bodies(): Pick<AgentBodies, 'bodyOf' | 'keyOf' | 'entries' | 'recall' | 'dismiss'>;
  /** Opens or puts away the menu of a gizmo (place/arranger.ts), by its key. */
  toggleMenu(key: string): void;
  talkable(): Talkable[];
  talkKey(): string | null;
  talkTo(key: string): Talkable | null;
  /** The key of the hosted agent's conversation in front, '' where it has none. */
  frontKey(): string;
  panel: {
    visible(): boolean;
    /** It changed since it was last seen. */
    unread(): boolean;
    open(place: { head: [number, number, number]; forward: [number, number, number] }): void;
    close(): void;
  };
  personas?: {
    personaOf(convo: string | undefined): { id: string; name: string; outdated: boolean; canRefresh: boolean } | null;
    editFor(convo: string): void;
    refreshFor(convo: string): void;
    /** Puts the instance away, to be brought back. */
    putAway(convo: string): void;
    /** Calls the Assistant, or takes the player to the one that stands; `assistant` is null where there is none. */
    assistant(): unknown;
    callAssistant(front: (convo: string) => void): void;
  };
  status(text: string): void;
  onLink?(href: string, label: string): void;
}

export class AgentWindows {
  readonly windows: ChatWindows;
  private readonly traces = new AgentTraces();
  /** The bridge tells the hosted agent's: what the page hears of the one in front is not written down twice. */
  private traceFromBridge = false;
  private latestTraceConvo: string | null = null;
  private activityLogged = '';
  /** The windows are behind what there is to show; they catch up a few times a second, not with every word. */
  private stale = false;
  private refreshedMs = 0;
  private readonly touch = new BodyTouch();
  /** The bodies whose gizmo stands now. */
  private near = new Set<string>();
  private readonly gizmos = new Map<string, Movable>();
  /** A new conversation was asked for: its body is called over as soon as it is there. */
  private awaited: { known: ReadonlySet<string>; untilMs: number } | null = null;
  /** The agent whose window the panel was opened from: it goes when another conversation comes to the front. */
  private panelOwner: string | null = null;
  private panelFront: string | null = null;
  /** Transient button states until the bridge replies; `localPaused` is only for bridges without `convo_control`. */
  private readonly stopping = new Set<string>();
  private readonly resuming = new Set<string>();
  private readonly localPaused = new Set<string>();

  constructor(private readonly o: AgentWindowsOptions) {
    this.windows = new ChatWindows({
      // Pressing a window makes its agent the one that is talked to; a conversation goes on with what it is doing.
      onSelect: (key) => void o.talkTo(key),
      onStop: (key) => this.stopAgent(key),
      onResume: (key) => this.resumeAgent(key),
      // The Claude desktop app goes on with it; the bridge says what came of that, and when it is back.
      onDesktop: (key) => void o.link().desktopConvo(key),
      onCome: (key) => this.callBody(key),
      onPanel: (key) => this.togglePanel(key),
      ...(o.onLink ? { onLink: (href, label) => o.onLink?.(href, label) } : {}),
    });
  }

  /** What there is to show changed. */
  changed(): void {
    this.stale = true;
  }

  // --- What agents thought and did.

  trace(convo: string, pieces: readonly TracePiece[], reset: boolean): void {
    this.traceFromBridge = true;
    this.latestTraceConvo = convo;
    this.traces.apply(convo, pieces, reset);
    this.stale = true;
  }

  /** A bridge from before `acp.trace`: what the agent in front thinks aloud, and what it does. */
  thought(text: string): void {
    if (this.traceFromBridge) return;
    this.traces.add(this.traceKey(), 'thought', text, Date.now());
    this.stale = true;
  }

  hostedAgent(agent: HostedAgent | null): void {
    if (!this.traceFromBridge && agent?.activity && agent.activity !== this.activityLogged) {
      this.traces.add(this.traceKey(), 'tool', agent.activity, Date.now());
    }
    this.activityLogged = agent?.activity ?? '';
    this.syncTransient();
    this.stale = true;
  }

  sessionsChanged(): void {
    this.syncTransient();
    this.stale = true;
  }

  private convoState(t: Talkable, link: AgentLink) {
    const all = link.sessions;
    const open = all?.open.find((x) => x.key === t.convo);
    const isFront = t.convo === undefined || t.convo === all?.front;
    const agent = isFront ? link.hostedAgent : null;
    const active = open ? isOpenActive(open.state) : isAgentActive(agent?.status);
    const down = open ? open.state === 'error' : agent?.status === 'error' || agent?.status === 'stopped';
    const paused = open?.paused === true || (isFront && link.hostedAgent?.paused === true);
    return { open, agent, active, down, desktop: open?.state === 'desktop', paused };
  }

  private syncTransient(): void {
    const link = this.o.link();
    if (link.state !== 'connected') {
      this.stopping.clear();
      this.resuming.clear();
      this.localPaused.clear();
      return;
    }
    if (link.canControlConvo) this.localPaused.clear();
    for (const t of this.o.talkable()) {
      if (t.to !== undefined) continue;
      const { active, paused } = this.convoState(t, link);
      if (!active || paused) this.stopping.delete(t.key);
      if (!paused) this.resuming.delete(t.key);
    }
  }

  private convoControl(t: Talkable, link: AgentLink): { mark: string; control: ChatWindowView['control']; paused: boolean; openState: { canDesktop: boolean; desktop: boolean } | undefined } {
    const { open, agent, active, down, desktop, paused: bridgePaused } = this.convoState(t, link);
    const openState = open ? { canDesktop: open.canDesktop, desktop } : undefined;
    if (t.to !== undefined) return { mark: t.finished ? 'finished' : SIMPLE_MARK[t.state], control: undefined, paused: false, openState };
    const paused = bridgePaused || (!link.canControlConvo && this.localPaused.has(t.key));
    const isResuming = this.resuming.has(t.key);
    const stoppingNow = active && (this.stopping.has(t.key) || paused);
    const control = controlFor({
      desktop,
      isResuming,
      stoppingNow,
      paused,
      down,
      active,
      canPauseIdle: link.canControlConvo && (agent !== null || open !== undefined),
    });
    const mark = isResuming ? 'resuming…' : stoppingNow ? 'stopping…' : paused ? 'paused' : baseMark(open, agent, t.state);
    return { mark, control, paused, openState };
  }

  private stopAgent(key: string): void {
    const link = this.o.link();
    const t = this.o.talkable().find((x) => x.key === key);
    if (!t || t.to !== undefined) return;
    const { active } = this.convoState(t, link);
    if (!link.stopConvo(t.convo)) return;
    if (!link.canControlConvo) this.localPaused.add(key);
    if (active) this.stopping.add(key);
    this.resuming.delete(key);
    this.refresh();
  }

  private resumeAgent(key: string): void {
    const link = this.o.link();
    const t = this.o.talkable().find((x) => x.key === key);
    if (!t || t.to !== undefined) return;
    const { down } = this.convoState(t, link);
    if (!link.resumeConvo(t.convo, down)) return;
    this.localPaused.delete(key);
    this.stopping.delete(key);
    this.resuming.add(key);
    this.refresh();
  }

  /** One that connected by itself says things only here: kept in its log. */
  said(agent: AgentRef, text: string): void {
    if (agent.id === HOSTED_AGENT_ID) return;
    this.traces.add(agent.id, 'note', `said: ${text}`, Date.now());
    this.stale = true;
  }

  /**
   * The ops, written into the log of the agent that called: of one that connected by itself this is all the room
   * knows of what it does. The bridge tells the hosted agent's. `keyOfCaller`: who an op's arguments say it is from.
   */
  logged(
    ops: Record<string, (args: Record<string, unknown>) => Promise<unknown>>,
    keyOfCaller: (args: Record<string, unknown>) => string | undefined,
  ): Record<string, (args: Record<string, unknown>) => Promise<unknown>> {
    return Object.fromEntries(Object.entries(ops).map(([op, run]) => [op, async (args: Record<string, unknown>) => {
      const key = keyOfCaller(args);
      const log = (kind: 'tool' | 'error', text: string): void => {
        if (key === undefined || this.o.talkable().find((t) => t.key === key)?.to === undefined) return;
        this.traces.add(key, kind, text, Date.now());
        this.stale = true;
      };
      try {
        const result = await run(args);
        log('tool', op);
        return result;
      } catch (err) {
        log('error', `${op}: ${err instanceof Error ? err.message : 'failed'}`);
        throw err;
      }
    }]));
  }

  /** Under which the hosted agent's thoughts and log are kept: its conversation in front, also where it shows as one. */
  private traceKey(): string {
    return this.o.frontKey() || this.o.link().sessions?.front || this.latestTraceConvo || HOSTED_AGENT_ID;
  }

  // --- The windows.

  /** A window for each agent that can be talked to, to open beside its body. */
  private views(): ChatWindowView[] {
    const link = this.o.link();
    const all = link.sessions;
    const front = all?.front ?? null;
    const selected = this.o.talkKey();
    const { panel } = this.o;
    return this.o.talkable().map((t) => {
      const hosted = t.to === undefined;
      const { mark, control, openState } = this.convoControl(t, link);
      const isSelected = t.key === selected;
      const inFront = t.convo === undefined || t.convo === front;
      return {
        key: t.key,
        title: t.name || 'New conversation',
        mark,
        ...(control !== undefined ? { control } : {}),
        selected: isSelected,
        chat: chatOfAgent(link.chat, { convo: t.convo, id: t.to?.id ?? HOSTED_AGENT_ID }, isSelected, front),
        trace: this.traces.get(t.convo ?? (hosted ? this.traceKey() : t.key)),
        ...(hosted
          ? { panel: panel.visible() && inFront ? ('open' as const) : panel.unread() && inFront ? ('changed' as const) : ('closed' as const) }
          : { noThoughts: true }),
        ...openState,
      };
    });
  }

  private refresh(): void {
    const { state } = this.o.link();
    // While the bridge is away for a moment nothing is known of the agents: the windows wait, as the bodies do.
    if (this.o.on() && (state === 'connecting' || state === 'unreachable')) return;
    this.stale = false;
    this.refreshedMs = performance.now();
    this.windows.set(this.views());
  }

  /** Where the body of an agent is, for its window to stand beside. */
  private anchorOf = (key: string): THREE.Vector3 | null => {
    const puppet = this.o.bodies().bodyOf(key);
    const actor = puppet === undefined ? null : this.o.actors.get(puppet);
    return actor ? new THREE.Vector3(...actor.pos) : null;
  };

  /** Opens the window of an agent beside its body; one that has no body has it in front of the player. */
  open(key: string): void {
    this.refresh();
    const { pos, forward } = this.o.scene.getListenerPose();
    this.windows.open(key, { head: pos, forward, anchor: this.anchorOf(key) });
  }

  /** The body was pressed with the pointer: it is the one talked to, and its conversation opens beside it. */
  pressBody(puppet: string): boolean {
    const key = this.o.bodies().keyOf(puppet);
    if (key === undefined || !this.o.talkTo(key)) return false;
    this.open(key);
    return true;
  }

  // --- Calling a body over.

  /**
   * Calls the body of an agent ('' for the one talked to) a step in front of the player. Its window stays where it
   * is, unless `open` asks for it to come to stand beside the body there.
   */
  callBody(agentKey: string, open = false): void {
    const key = agentKey || this.o.talkKey() || '';
    const puppet = this.o.bodies().bodyOf(key);
    // One that was taken out of the room is made again when it is called.
    if (puppet === undefined) return this.o.status(this.o.bodies().recall(key) ? 'The puppet is back' : 'There is no puppet for it in the room yet');
    const { actors } = this.o;
    const { place, face } = calledTo(this.o.scene.getListenerPose());
    // At 1.5 m/s, and turned to where the player was once it is there, unless it was sent elsewhere meanwhile or is gone.
    void actors.moveTo(puppet, place, 1.5).then((moved) => {
      if (!moved.arrived || !actors.has(puppet)) return;
      actors.lookAt(puppet, face);
      if (!open) return;
      this.windows.close(key);
      this.open(key);
    }, () => undefined);
  }

  /** The wrist menu's button for the agent that is talked to: here, with its conversation. */
  callAgent(): void {
    const link = this.o.link();
    const key = this.o.talkKey() ?? this.o.talkable()[0]?.key;
    if (key === undefined) {
      // With nobody in the room, the one that is always there.
      if (link.personasOnly && this.o.personas?.assistant()) return this.callAssistant();
      return this.o.status(link.personasOnly ? 'Nobody is here to call' : 'No agent is connected');
    }
    // One without a body still has its window.
    if (this.o.bodies().bodyOf(key) !== undefined) return this.callBody(key, true);
    this.o.bodies().recall(key);
    this.open(key);
  }

  private callAssistant(): void {
    const known = new Set(this.o.talkable().map((t) => t.key));
    this.o.personas?.callAssistant((convo) => void this.o.link().frontConvo(convo));
    // One that has to be started comes to the player once it is there.
    this.awaited = { known, untilMs: performance.now() + 30_000 };
  }

  /** A new agent to talk to: a new conversation of the hosted one, which comes with a body. */
  newAgent(): void {
    const link = this.o.link();
    const all = link.sessions;
    // The one in front has nothing in it yet: that is the new one. A persona in front is not one of these.
    if (all?.current === null && all.front !== null && !all.open.find((o) => o.key === all.front)?.persona) return this.callBody(all.front, true);
    const known = new Set(this.o.talkable().map((t) => t.key));
    if (!link.openSession(null)) return this.o.status('The lobby bridge cannot start a new conversation now');
    this.awaited = { known, untilMs: performance.now() + 30_000 };
  }

  // --- The panel.

  /** The panel of an agent, opened toward its body; from the one it is open for, put away. */
  private togglePanel(key: string): void {
    const { panel } = this.o;
    if (panel.visible() && this.panelOwner === key) return panel.close();
    if (!this.o.talkTo(key) || !this.o.link().hostedAgent) return;
    const { pos, forward } = this.o.scene.getListenerPose();
    const toward = this.anchorOf(key)?.sub(pos).setY(0).normalize() ?? forward;
    this.panelOwner = key;
    panel.open({ head: pos.toArray(), forward: toward.toArray() });
    this.stale = true;
  }

  panelClosed(): void {
    this.panelOwner = null;
    this.stale = true;
  }

  /** Another conversation came to the front: the panel now shows that one's, so one opened for another goes. */
  frontChanged(front: string | null): void {
    const owner = this.panelOwner;
    if (front !== this.panelFront && front !== null && owner !== null && owner !== HOSTED_AGENT_ID && owner !== front && this.o.panel.visible()) this.o.panel.close();
    this.panelFront = front;
  }

  // --- The gizmos of the bodies.

  /** What the player moves the bodies by, and tells their agents things with. */
  movables(): Movable[] {
    const here = this.o.bodies().entries();
    for (const key of this.gizmos.keys()) if (!here.some(([k]) => k === key)) this.gizmos.delete(key);
    return here.map(([key]) => {
      let movable = this.gizmos.get(key);
      if (!movable) this.gizmos.set(key, (movable = this.gizmoOf(key)));
      return movable;
    });
  }

  private gizmoOf(key: string): Movable {
    const puppet = (): string => this.o.bodies().bodyOf(key) ?? '';
    return agentMovable({
      key,
      pose: () => this.o.actors.get(puppet()),
      put: (pos, rot) => void this.o.actors.setPose(puppet(), pos, rot),
      spot: () => this.o.view().signPoint(puppet()),
      sign: () => ({ asking: this.o.actors.get(puppet())?.state === 'asking', near: this.near.has(puppet()) }),
      choices: () => this.choicesOf(key),
      chosen: () => void this.o.talkTo(key),
    });
  }

  private choicesOf(key: string): AgentChoices {
    const { panel } = this.o;
    const link = this.o.link();
    const all = link.sessions;
    const t = this.o.talkable().find((x) => x.key === key);
    const hosted = t !== undefined && t.to === undefined;
    const inFront = t?.convo === undefined || t.convo === all?.front;
    const open = all?.open.find((x) => x.key === t?.convo);
    const show = this.windows.showOf(key);
    const shows = this.windows.isOpen(key);
    const set = (which: 'thoughts' | 'log') => (on: boolean): void => {
      this.windows.setShow(key, which, on);
      // Asked to see it: the window it is in comes.
      if (on) this.open(key);
    };
    const { paused, control } = t ? this.convoControl(t, link) : { paused: false, control: undefined };
    const convo = t?.convo;
    const persona = convo !== undefined ? (this.o.personas?.personaOf(convo) ?? null) : null;
    return {
      name: t?.name || 'Assistant',
      state: t?.state ?? 'idle',
      ...(paused ? { paused: true } : {}),
      ...(control === 'stop' ? { stop: () => this.stopAgent(key) } : {}),
      ...(control === 'resume' ? { resume: () => this.resumeAgent(key) } : {}),
      conversation: { open: shows, toggle: () => (shows ? this.windows.close(key) : this.open(key)) },
      callHere: () => this.callBody(key),
      ...(hosted && link.hostedAgent
        ? { panel: { open: panel.visible() && this.panelOwner === key, unread: inFront && panel.unread(), toggle: () => this.togglePanel(key) } }
        : {}),
      ...(persona !== null && convo !== undefined
        ? {
            persona: {
              edit: () => this.o.personas?.editFor(convo),
              ...(persona.canRefresh ? { refresh: () => this.o.personas?.refreshFor(convo) } : {}),
            },
          }
        : {}),
      thoughts: { on: show.thoughts, set: set('thoughts') },
      log: { on: show.log, set: set('log') },
      ...(shows ? { shared: { on: this.windows.isShared(key), set: (on: boolean) => this.windows.setShared(key, on) } } : {}),
      ...(open?.canDesktop ? { desktop: { has: open.state === 'desktop', open: () => void link.desktopConvo(key) } } : {}),
      ...(hosted && all?.can && !link.personasOnly ? { newAgent: () => this.newAgent() } : {}),
      putAway: () => {
        // A persona's instance leaves the room for good, and its persona keeps it; a guest only loses its puppet.
        if (link.personasOnly && persona !== null && convo !== undefined) return this.o.personas?.putAway(convo);
        const body = this.o.bodies().bodyOf(key);
        if (body === undefined) return;
        this.o.bodies().dismiss(body);
        this.o.actors.remove(body);
      },
    };
  }

  /** For the checks in a browser: which windows show, where the gizmos are and what the hands can touch with. */
  diag(): { open: string[]; signs: Record<string, [number, number, number] | null>; tips: Array<number[] | null> } {
    const bodies = this.o.bodies().entries();
    return {
      open: bodies.map(([key]) => key).filter((key) => this.windows.isOpen(key)),
      signs: Object.fromEntries(bodies.map(([key, puppet]) => [key, this.o.view().signPoint(puppet)])),
      tips: this.o.scene.touchTips().map((tip) => tip?.toArray() ?? null),
    };
  }

  // --- Once a frame.

  /**
   * The bodies the player is near enough to for their gizmos to stand, what their fingertips touch, and a new agent
   * that has arrived.
   */
  update(): void {
    const { pos } = this.o.scene.getListenerPose();
    const view = this.o.view();
    const bodies = this.o.scene.inVR
      ? this.o.bodies().entries().flatMap(([, puppet]) => {
          const sign = view.signPoint(puppet);
          return sign ? [{ id: puppet, sign, asking: this.o.actors.get(puppet)?.state === 'asking' }] : [];
        })
      : [];
    const { shown, pressed } = this.touch.update(pos, bodies, this.o.scene.touchTips());
    this.near = shown;
    for (const puppet of pressed) {
      const key = this.o.bodies().keyOf(puppet);
      if (key !== undefined) this.o.toggleMenu(agentGizmoKey(key));
    }
    const now = performance.now();
    if (this.stale && now - this.refreshedMs > 200) this.refresh();
    this.windows.update();
    this.arrive(now);
  }

  private arrive(now: number): void {
    const awaited = this.awaited;
    if (!awaited) return;
    const made = this.o.talkable().find((t) => t.convo !== undefined && !awaited.known.has(t.key) && this.o.bodies().bodyOf(t.key) !== undefined);
    if (made) {
      this.awaited = null;
      this.o.talkTo(made.key);
      this.callBody(made.key, true);
    } else if (now > awaited.untilMs) this.awaited = null;
  }
}
