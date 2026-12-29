import * as THREE from 'three';
import type { GraphicsProfile } from '../scene/graphicsProfile.ts';
import type { HostedAgent } from '../agentUi/types.ts';
import { chatOfAgent, HOSTED_AGENT_ID, sessionStateWord, type AgentRef } from './agentChat.ts';
import { AgentTraces, type TracePiece } from './agentTrace.ts';
import type { ActorView } from './actorView.ts';
import type { Actors } from './actors.ts';
import { calledTo, type AgentBodies, type Talkable } from './agentBodies.ts';
import type { AgentLink } from './agentLink.ts';
import { BodyTouch } from './bodyTouch.ts';
import { ChatWindows, type ChatWindowView } from './chatWindow.ts';

/**
 * What ties an agent's body to its conversation window and its panel (docs/EMBODIED-AGENTS.md §3b): the body owns
 * them. Coming near one shows a talk icon, touching or pointing at it opens the window beside the body, and from the
 * window the body is called over and its panel opened.
 */
export interface AgentWindowsOptions {
  profile: Pick<GraphicsProfile, 'id'>;
  scene: {
    readonly inVR: boolean;
    getListenerPose(): { pos: THREE.Vector3; forward: THREE.Vector3 };
    touchTips(): ReadonlyArray<THREE.Vector3 | null>;
  };
  /** Looked up at each use: the link is made anew when the pairing changes. */
  link(): AgentLink;
  on(): boolean;
  actors: Pick<Actors, 'get' | 'has' | 'moveTo' | 'lookAt'>;
  view(): Pick<ActorView, 'iconPoint' | 'setIcons'>;
  bodies(): Pick<AgentBodies, 'bodyOf' | 'keyOf' | 'entries'>;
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
  status(text: string): void;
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
  private pressedMs = -Infinity;
  /** A new conversation was asked for: its body is called over as soon as it is there. */
  private awaited: { known: ReadonlySet<string>; untilMs: number } | null = null;
  /** The agent whose window the panel was opened from: it goes when another conversation comes to the front. */
  private panelOwner: string | null = null;
  private panelFront: string | null = null;

  constructor(private readonly o: AgentWindowsOptions) {
    this.windows = new ChatWindows(o.profile, {
      // Pressing a window makes its agent the one that is talked to; a conversation goes on with what it is doing.
      onSelect: (key) => void o.talkTo(key),
      // The Claude desktop app goes on with it; the bridge says what came of that, and when it is back.
      onDesktop: (key) => void o.link().desktopConvo(key),
      onCome: (key) => this.callBody(key),
      onPanel: (key) => this.togglePanel(key),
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
    this.stale = true;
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
      const open = all?.open.find((x) => x.key === t.convo);
      const hosted = t.to === undefined;
      const doing = open ? (open.state === 'ready' ? '' : sessionStateWord(open.state)) : t.state === 'idle' ? '' : t.state === 'asking' ? 'asks you' : 'working';
      const isSelected = t.key === selected;
      const name = t.name || 'New conversation';
      const inFront = t.convo === undefined || t.convo === front;
      return {
        key: t.key,
        title: isSelected && doing ? `${name} · ${doing}` : name,
        mark: doing,
        selected: isSelected,
        chat: chatOfAgent(link.chat, { convo: t.convo, id: t.to?.id ?? HOSTED_AGENT_ID }, isSelected, front),
        trace: this.traces.get(t.convo ?? (hosted ? this.traceKey() : t.key)),
        ...(hosted
          ? { panel: panel.visible() && inFront ? ('open' as const) : panel.unread() && inFront ? ('changed' as const) : ('closed' as const) }
          : { noThoughts: true }),
        ...(open ? { canDesktop: open.canDesktop, desktop: open.state === 'desktop' } : {}),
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

  /**
   * The body was pressed, by the pointer or by a fingertip on its icon: it is the one talked to, and its conversation
   * opens beside it. The icon of an open one puts it away.
   */
  pressBody(puppet: string, icon: boolean): boolean {
    const key = this.o.bodies().keyOf(puppet);
    if (key === undefined) return false;
    // A pinch at the icon is a press and a touch at once: one of them.
    const now = performance.now();
    if (now - this.pressedMs < 400) return true;
    this.pressedMs = now;
    if (icon && this.windows.isOpen(key)) {
      this.windows.close(key);
      return true;
    }
    if (!this.o.talkTo(key)) return false;
    this.open(key);
    return true;
  }

  // --- Calling a body over.

  /**
   * Calls the body of an agent ('' for the one talked to) a step in front of the player. With `open`, or when its
   * window shows, that comes to stand beside it there.
   */
  callBody(agentKey: string, open = false): void {
    const key = agentKey || this.o.talkKey() || '';
    const puppet = this.o.bodies().bodyOf(key);
    // One that was taken out of the room is made again when it is called.
    if (puppet === undefined) return this.o.status(this.o.bodies().recall(key) ? 'That agent’s puppet is back' : 'That agent has no puppet in the room yet');
    const reopen = open || this.windows.isOpen(key);
    const { actors } = this.o;
    const { place, face } = calledTo(this.o.scene.getListenerPose());
    // At 1.5 m/s, and turned to where the player was once it is there, unless it was sent elsewhere meanwhile or is gone.
    void actors.moveTo(puppet, place, 1.5).then((moved) => {
      if (!moved.arrived || !actors.has(puppet)) return;
      actors.lookAt(puppet, face);
      if (!reopen) return;
      this.windows.close(key);
      this.open(key);
    }, () => undefined);
  }

  /** The wrist menu's button for the agent that is talked to: here, with its conversation. */
  callAgent(): void {
    const key = this.o.talkKey() ?? this.o.talkable()[0]?.key;
    if (key === undefined) return this.o.status('No agent is connected');
    // One without a body still has its window.
    if (this.o.bodies().bodyOf(key) !== undefined) return this.callBody(key, true);
    this.o.bodies().recall(key);
    this.open(key);
  }

  /** A new agent to talk to: a new conversation of the hosted one, which comes with a body. */
  newAgent(): void {
    const link = this.o.link();
    const all = link.sessions;
    // The one in front has nothing in it yet: that is the new one.
    if (all?.current === null && all.front !== null) return this.callBody(all.front, true);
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

  /** For the checks in a browser: which windows show, where the icons are and what the hands can touch with. */
  diag(): { open: string[]; icons: Record<string, [number, number, number] | null>; tips: Array<number[] | null> } {
    const bodies = this.o.bodies().entries();
    return {
      open: bodies.map(([key]) => key).filter((key) => this.windows.isOpen(key)),
      icons: Object.fromEntries(bodies.map(([key, puppet]) => [key, this.o.view().iconPoint(puppet)])),
      tips: this.o.scene.touchTips().map((tip) => tip?.toArray() ?? null),
    };
  }

  // --- Once a frame.

  /**
   * The talk icons over the bodies the player is near, what their fingertips touch, the windows that go along with
   * their bodies, and a new agent that has arrived.
   */
  update(): void {
    const { pos } = this.o.scene.getListenerPose();
    const view = this.o.view();
    const bodies = this.o.scene.inVR
      ? this.o.bodies().entries().flatMap(([key, puppet]) => {
          const icon = view.iconPoint(puppet);
          return icon ? [{ id: puppet, icon, asking: this.o.actors.get(puppet)?.state === 'asking', open: this.windows.isOpen(key) }] : [];
        })
      : [];
    const { icons, pressed } = this.touch.update(pos, bodies, this.o.scene.touchTips());
    view.setIcons(icons);
    for (const puppet of pressed) this.pressBody(puppet, true);
    this.windows.follow(this.anchorOf, pos);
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
