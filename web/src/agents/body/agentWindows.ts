import * as THREE from 'three';
import type { HostedAgent } from '../../agentUi/types.ts';
import type { Movable } from '../../ui/movable.ts';
import { chatOfAgent, HOSTED_AGENT_ID, sessionStateWord, type AgentRef } from '../agentChat.ts';
import { agentGizmoKey, agentMovable, type AgentChoices } from './agentGizmo.ts';
import { AgentTraces, type TracePiece } from '../agentTrace.ts';
import type { PuppetView } from '../../world/puppets/puppetView.ts';
import { lookRotation, type Puppets } from '../../world/puppets/puppets.ts';
import { calledTo, type AgentBodies, type Talkable } from './agentBodies.ts';
import type { AgentLink } from '../agentLink.ts';
import { BodyTouch } from './bodyTouch.ts';
import { ChatWindows, type ChatWindowView } from '../chat/chatWindow.ts';
import type { KeptStore } from '../../live/keptStore.ts';
import type { TalkChoice } from '../talks/types.ts';
import { onForgottenHomes } from './bodyPlaces.ts';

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
  if (open) return open.state === 'ready' ? '' : sessionStateWord(open.state as 'working' | 'asking' | 'starting' | 'ready' | 'error');
  if (agent) return HOSTED_MARK[agent.status] ?? '';
  return SIMPLE_MARK[fallback];
}

function controlFor(opts: {
  isResuming: boolean;
  stoppingNow: boolean;
  paused: boolean;
  down: boolean;
  canPauseIdle: boolean;
  active: boolean;
}): ChatWindowView['control'] {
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
  puppets: Pick<Puppets, 'get' | 'has' | 'moveTo' | 'lookAt' | 'setPose' | 'remove'>;
  view(): Pick<PuppetView, 'signPoint' | 'hangPanel'>;
  bodies(): Pick<AgentBodies, 'bodyOf' | 'keyOf' | 'entries' | 'recall' | 'dismiss' | 'bring'>;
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
    instancesFor?(convo: string): void;
    refreshFor(convo: string): void;
  };
  /** What the agent `convo` and other personas said to each other (agents/talks/). */
  talks?(convo: string): readonly TalkChoice[];
  status(text: string): void;
  onLink?(href: string, label: string): void;
  /**
   * Where the conversations' windows stood and which were open, to be so again after a reload of the page. By the
   * seat and what an agent is known by across a reload (`Talkable.home`), as the bodies' places are (bodyPlaces.ts).
   */
  kept?: { seat(): number; store: KeptStore };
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
      onCome: (key) => this.callBody(key),
      onPanel: (key) => this.togglePanel(key),
      onRefresh: (key) => {
        const convo = this.o.talkable().find((x) => x.key === key)?.convo;
        if (convo !== undefined) this.o.personas?.refreshFor(convo);
      },
      ...(o.onLink ? { onLink: (href, label) => o.onLink?.(href, label) } : {}),
    }, o.kept?.store, {
      puppetOf: (key) => o.bodies().bodyOf(key),
      over: (puppet, out) => o.view().hangPanel(puppet, true, out),
    });
    // An agent that is deleted takes its window's place along, as its body's goes (bodyPlaces.ts).
    if (o.kept) onForgottenHomes((homes) => this.windows.forget(homes));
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
    return { open, agent, active, down, paused };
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

  private convoControl(t: Talkable, link: AgentLink): { mark: string; control: ChatWindowView['control']; paused: boolean } {
    const { open, agent, active, down, paused: bridgePaused } = this.convoState(t, link);
    if (t.to !== undefined) return { mark: t.finished ? 'finished' : SIMPLE_MARK[t.state], control: undefined, paused: false };
    const paused = bridgePaused || (!link.canControlConvo && this.localPaused.has(t.key));
    const isResuming = this.resuming.has(t.key);
    const stoppingNow = active && (this.stopping.has(t.key) || paused);
    const control = controlFor({
      isResuming,
      stoppingNow,
      paused,
      down,
      active,
      canPauseIdle: link.canControlConvo && (agent !== null || open !== undefined),
    });
    const mark = isResuming ? 'resuming…' : stoppingNow ? 'stopping…' : paused ? 'paused' : baseMark(open, agent, t.state);
    return { mark, control, paused };
  }

  /** Trace entries for `convo` (or the front conversation), for the flatscreen `#ai-chat` drawer. */
  traceOf(convo: string | null): readonly import('../agentTrace.ts').TraceEntry[] {
    return this.traces.get(convo ?? this.traceKey());
  }

  /** Instance controls exposed to Personas Studio and the wrist menu. */
  openChat(convo: string): void {
    const key = this.o.talkable().find((x) => x.convo === convo)?.key ?? convo;
    this.open(key);
  }
  isChatOpen(convo: string): boolean {
    const key = this.o.talkable().find((x) => x.convo === convo)?.key ?? convo;
    return this.windows.isOpen(key);
  }
  stop(convo: string): void {
    const key = this.o.talkable().find((x) => x.convo === convo)?.key ?? convo;
    this.stopAgent(key);
  }
  resume(convo: string): void {
    const key = this.o.talkable().find((x) => x.convo === convo)?.key ?? convo;
    this.resumeAgent(key);
  }
  isPaused(convo: string): boolean {
    const t = this.o.talkable().find((x) => x.convo === convo);
    return t ? this.convoControl(t, this.o.link()).paused : false;
  }
  hasPanel(convo: string): boolean {
    const t = this.o.talkable().find((x) => x.convo === convo);
    return t !== undefined && t.to === undefined && this.o.link().hostedAgent !== null;
  }
  togglePanelFor(convo: string): void {
    const key = this.o.talkable().find((x) => x.convo === convo)?.key ?? convo;
    this.togglePanel(key);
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

  /** A window for each agent that can be talked to, to open over its body. */
  private views(): ChatWindowView[] {
    const link = this.o.link();
    const all = link.sessions;
    const front = all?.front ?? null;
    const selected = this.o.talkKey();
    const { panel } = this.o;
    return this.o.talkable().map((t) => {
      const hosted = t.to === undefined;
      const { mark, control } = this.convoControl(t, link);
      const isSelected = t.key === selected;
      const inFront = t.convo === undefined || t.convo === front;
      const persona = t.convo !== undefined ? (this.o.personas?.personaOf(t.convo) ?? null) : null;
      return {
        key: t.key,
        ...(t.home !== undefined && this.o.kept ? { home: `${this.o.kept.seat()}|${t.home}` } : {}),
        title: t.name || 'New conversation',
        mark,
        ...(control !== undefined ? { control } : {}),
        selected: isSelected,
        chat: chatOfAgent(link.chat, { convo: t.convo, id: t.to?.id ?? HOSTED_AGENT_ID }, isSelected, front),
        trace: this.traces.get(t.convo ?? (hosted ? this.traceKey() : t.key)),
        ...(persona ? { outdated: persona.outdated, canRefresh: persona.canRefresh } : {}),
        ...(hosted
          ? { panel: panel.visible() && inFront ? ('open' as const) : panel.unread() && inFront ? ('changed' as const) : ('closed' as const) }
          : { noThoughts: true }),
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

  /** Where the body of an agent is, for its panel to open toward. */
  private anchorOf = (key: string): THREE.Vector3 | null => {
    const puppet = this.o.bodies().bodyOf(key);
    const actor = puppet === undefined ? null : this.o.puppets.get(puppet);
    return actor ? new THREE.Vector3(...actor.pos) : null;
  };

  /** Opens the window of an agent over its body's head; one that has no body has it in front of the player. */
  open(key: string): void {
    this.refresh();
    const { pos, forward } = this.o.scene.getListenerPose();
    this.windows.open(key, { head: pos, forward });
  }

  /** The body was pressed with the pointer: it is the one talked to, and its conversation opens over it. */
  pressBody(puppet: string): boolean {
    const key = this.o.bodies().keyOf(puppet);
    if (key === undefined || !this.o.talkTo(key)) return false;
    this.open(key);
    return true;
  }

  // --- Calling a body over.

  /**
   * Calls the body of an agent ('' for the one talked to) a step in front of the player. One put elsewhere
   * stays there, unless `open` asks for it to come back over the body.
   */
  callBody(agentKey: string, open = false): void {
    const key = agentKey || this.o.talkKey() || '';
    if (this.bring(key)) {
      if (open) this.reopen(key);
      return;
    }
    const puppet = this.o.bodies().bodyOf(key);
    // One that was taken out of the room is made again when it is called.
    if (puppet === undefined) return this.o.status(this.o.bodies().recall(key) ? 'Its puppet is back' : 'It has no puppet in the room yet');
    const { puppets } = this.o;
    const { place, face } = calledTo(this.o.scene.getListenerPose());
    // At 1.5 m/s, and turned to where the player was once it is there, unless it was sent elsewhere meanwhile or is gone.
    void puppets.moveTo(puppet, place, 1.5).then((moved) => {
      if (!moved.arrived || !puppets.has(puppet)) return;
      puppets.lookAt(puppet, face);
      if (open) this.reopen(key);
    }, () => undefined);
  }

  /** Its window comes to hang over the body. */
  private reopen(key: string): void {
    this.windows.putAway(key);
    this.open(key);
  }

  /** One that stayed in another room comes to stand before the player in this one. False: it is in no other room. */
  bring(key: string): boolean {
    const { place, face } = calledTo(this.o.scene.getListenerPose());
    const rot = lookRotation([face[0] - place[0], 0, face[2] - place[2]]) ?? [0, 0, 0, 1];
    return this.o.bodies().bring(key, { pos: place, rot });
  }

  /** The wrist menu's button for the agent that is talked to: here, with its conversation. */
  callAgent(): void {
    const key = this.o.talkKey() ?? this.o.talkable()[0]?.key;
    if (key === undefined) return this.o.status('Nobody is in the room');
    // One without a body still has its window.
    if (this.o.bodies().bodyOf(key) !== undefined || this.bring(key)) return this.callBody(key, true);
    this.o.bodies().recall(key);
    this.open(key);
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
      pose: () => this.o.puppets.get(puppet()),
      put: (pos, rot) => void this.o.puppets.setPose(puppet(), pos, rot),
      spot: () => this.o.view().signPoint(puppet()),
      sign: () => ({ asking: this.o.puppets.get(puppet())?.state === 'asking', near: this.near.has(puppet()) }),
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
    const shows = this.windows.isOpen(key);
    const { paused, control } = t ? this.convoControl(t, link) : { paused: false, control: undefined };
    const convo = t?.convo;
    const persona = convo !== undefined ? (this.o.personas?.personaOf(convo) ?? null) : null;
    return {
      name: t?.name || 'Persona',
      state: t?.state ?? 'idle',
      ...(paused ? { paused: true } : {}),
      ...(control === 'stop' ? { stop: () => this.stopAgent(key) } : {}),
      ...(control === 'resume' ? { resume: () => this.resumeAgent(key) } : {}),
      conversation: { open: shows, toggle: () => (shows ? this.windows.putAway(key) : this.open(key)) },
      ...(convo !== undefined && this.o.talks ? { talks: this.o.talks(convo) } : {}),
      callHere: () => this.callBody(key),
      ...(hosted && link.hostedAgent
        ? { panel: { open: panel.visible() && this.panelOwner === key, unread: inFront && panel.unread(), toggle: () => this.togglePanel(key) } }
        : {}),
      ...(persona !== null && convo !== undefined
        ? {
            persona: {
              ...(persona.outdated ? { outdated: true } : {}),
              edit: () => this.o.personas?.editFor(convo),
              ...(this.o.personas?.instancesFor ? { instances: () => this.o.personas?.instancesFor?.(convo) } : {}),
              ...(persona.canRefresh ? { refresh: () => this.o.personas?.refreshFor(convo) } : {}),
            },
          }
        : {}),
      putAway: () => this.putAway(key),
    };
  }

  /** Takes the body of this conversation or program out of the room. */
  putAway(key: string): void {
    this.o.link().putAway?.(key);
    this.windows.bodyGone(key);
    const body = this.o.bodies().bodyOf(key);
    if (body === undefined) return;
    this.o.bodies().dismiss(body);
    this.o.puppets.remove(body);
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
          return sign ? [{ id: puppet, sign, asking: this.o.puppets.get(puppet)?.state === 'asking' }] : [];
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
    this.windows.update(this.o.scene.getListenerPose().pos);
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
