/**
 * The agent the bridge itself hosts, as this player has it: the panel it wrote (agentPanel.ts), in the room
 * and on the page, and its part of the AI Agent drawer (hostedSection.ts). What the player presses on either
 * goes to the bridge from here, and what the bridge says of the agent is shown on both. main.ts wires it to
 * the link, the page and the room (protocol/agent-ui.md).
 */
import { Vector3 } from 'three';
import type { AgentLink, AgentLinkOptions } from '../agents/agentLink.ts';
import { AgentPanel, type PanelPlace } from './agentPanel.ts';
import type { HostedSection, HostedSectionCallbacks } from './hostedSection.ts';
import { onRoom } from '../shared/roomNow.ts';
import { LiveReply, PanelNews, askKey, canRestart, type PermissionWish } from './hostedView.ts';
import type { HostedAgent } from './types.ts';

/** What of the link to the bridge the hosted agent's panel needs. */
export type HostedLink = Pick<
  AgentLink,
  | 'state'
  | 'hostedAgent'
  | 'agentChange'
  | 'providers'
  | 'stopConvo'
  | 'resumeConvo'
  | 'restartAgent'
  | 'answerPermission'
  | 'resolveChange'
  | 'setPermissionMode'
  | 'openSession'
  | 'archiveSession'
  | 'selectProvider'
  | 'setAgentConfig'
  | 'sendUiInput'
>;

/** The parts of the page it shows on: the AI Agent drawer, the conversation in it, and the button for the panel in the room. */
export interface HostedPage {
  drawer: { classList: Pick<DOMTokenList, 'contains' | 'toggle'> };
  chat: { scrollTop: number; readonly scrollHeight: number };
  panelButton: { textContent: string | null };
}

export interface HostedAgentPanelOptions {
  /** The link as it is now: a live update and a new pairing replace it. */
  link: () => HostedLink;
  /** The conversation that is talked to, or '' for none. */
  frontKey: () => string;
  /** Where the panel was open before a live update or a reload, or null. */
  before: PanelPlace | null;
  /** The rooms besides this one where it was open then, and where. */
  elsewhere?: ReadonlyArray<[room: string, place: PanelPlace]>;
  /** The agent's part of the drawer, which answers to the same presses as the panel. */
  section: (callbacks: HostedSectionCallbacks) => Pick<HostedSection, 'render' | 'renderReply' | 'answered' | 'shown'>;
  page: HostedPage;
  /** The page was handed over to the next build: nothing is drawn on it any more. */
  gone: () => boolean;
  inVR: () => boolean;
  /** Where the player is and looks. */
  pose: () => { pos: Vector3; forward: Vector3 };
  /** The player put the panel down elsewhere. */
  moved: () => void;
  /** Stands the panel at this place as a screen of the room; false when there was no room for it. */
  pull: (at: Vector3 | null) => boolean;
  /** Whether that screen is shared with the friend, and the switch for it. */
  keptShared: () => boolean;
  toggleKeptShare: () => void;
  /** The conversations' windows, which follow the agent and the panel. */
  windows: { panelClosed(): void; hostedAgent(agent: HostedAgent | null): void; thought(text: string): void };
  /** The agents and the conversations as the drawer lists them. */
  renderAgent: () => void;
  renderSessions: () => void;
}

export interface HostedAgentPanel {
  readonly panel: AgentPanel;
  /** Whether the panel has changed since the player last had it before them. */
  readonly news: PanelNews;
  /** Where it is open in other rooms: it is there again when the players are (docs/ROOMS.md). */
  readonly elsewhere: ReadonlyMap<string, PanelPlace>;
  open(place?: PanelPlace): void;
  close(): void;
  readonly toggle: () => void;
  setDrawer(open: boolean): void;
  /** The panel is painted for the page only while the page shows it. */
  sync(): void;
  /** Draws the agent's part of the drawer again. */
  render(): void;
  /** What the link tells of the agent: how it is, what it is saying right now, and its panel. */
  readonly answers: Required<Pick<AgentLinkOptions, 'onProviders' | 'onHostedAgent' | 'onAgentReply' | 'onAgentChange' | 'onUi'>>;
  /** The question that waits is to come in front of the player once they are in VR. */
  askInVR(): void;
  /** Once a frame: brings that question up as soon as the player is `settled` in VR. */
  showAsk(settled: boolean): void;
}

export function createHostedAgentPanel(options: HostedAgentPanelOptions): HostedAgentPanel {
  const { link, frontKey, page } = options;
  /** The question that is open now, to tell a new one from more news about the same. */
  let aiAsked: string | null = null;
  /** The same for the host's own question before a permission mode goes on. */
  let aiConfirm: string | null = null;
  /** The player chose the mode: that question comes up where they are looking already. */
  let aiSwitchPressed = false;
  /** Its status as last shown among the agents. */
  let aiHostedStatus: string | null = null;
  /** What the player answered already: the question is on the panel and on the page. */
  let aiAnswered: string | null = null;
  /** The panel was open before a live update or a reload: it comes back where it was as soon as the bridge sends it. */
  let aiPanelBefore: PanelPlace | null = options.before;
  /** The player asked for the hosted agent to be started again; until the bridge says how it is. */
  let aiRestarting = false;
  /** A question to bring in front of the player as soon as they are in VR. */
  let aiAskToShow: string | null = null;
  const aiReply = new LiveReply();
  const aiPanelNews = new PanelNews();
  const aiHosted = {
    onStop: () => void link().stopConvo(frontKey() || undefined),
    onResume: () => void link().resumeConvo(frontKey() || undefined),
    onRestart: restartAiAgent,
    onPermission: answerAiPermission,
    onChangeAction: (action: 'keep' | 'undo') => void link().resolveChange(action),
    onPermissionMode: (wish: PermissionWish) => {
      aiSwitchPressed = link().setPermissionMode(wish) && wish.on && wish.id === undefined;
    },
    onOpenSession: (id: string | null) => void link().openSession(id),
    onArchiveSession: (id: string, archived: boolean) => void link().archiveSession(id, archived),
    onSelectProvider: (id: string) => {
      aiReply.clear();
      aiHostedSection.renderReply(aiReply);
      void link().selectProvider(id);
    },
    onSetConfig: (kind: 'model' | 'effort', value: string) => {
      void link().setAgentConfig(kind, value);
    },
  };
  const aiHostedSection = options.section(aiHosted);
  const aiPanel = new AgentPanel({
    ...aiHosted,
    onCancel: aiHosted.onStop,
    onInput: (input) => void link().sendUiInput(input),
    onClose: closeAiPanel,
    // Written down as it is put down elsewhere: a page can go without saying so.
  }, { keep: keepAiPanel, moved: options.moved });
  aiPanel.model.setClosable(false);

  /** Stands the agent's panel where it floats, as a screen of the room that stays there across reloads. */
  function keepAiPanel(): void {
    const shared = aiPanel.elements().length > 0;
    if (!options.pull(aiPanel.mesh?.getWorldPosition(new Vector3()) ?? null)) return;
    // Who saw it keeps seeing it.
    if (shared !== options.keptShared()) options.toggleKeptShare();
    closeAiPanel();
  }

  function answerAiPermission(id: string, optionId: string | undefined): void {
    if (id === aiAnswered || !link().answerPermission(id, optionId)) return;
    aiAnswered = id;
    aiHostedSection.answered(id);
  }

  /** Once until the bridge has news of the agent, from whichever of the two buttons. */
  function restartAiAgent(): void {
    const agent = link().hostedAgent;
    if (aiRestarting || !agent || !canRestart(agent) || !link().restartAgent()) return;
    aiRestarting = true;
    aiPanel.model.restartSent();
    renderAiHosted();
  }

  /** In front of the player, also when it was open somewhere else. */
  function openAiPanel(place?: PanelPlace): void {
    aiPanelBefore = null;
    const { pos, forward } = place
      ? { pos: new Vector3(...place.head), forward: new Vector3(...place.forward) }
      : options.pose();
    aiPanel.model.setClosable(true);
    aiPanel.open(pos, forward, place?.at);
    syncAiPanel();
  }

  function closeAiPanel(): void {
    options.windows.panelClosed();
    aiPanel.close();
    aiPanel.model.setClosable(false);
    syncAiPanel();
  }

  const elsewhere = new Map(options.elsewhere);
  onRoom((room, left) => {
    const place = aiPanel.place ?? aiPanelBefore;
    if (place) elsewhere.set(left, place);
    if (aiPanel.visible) closeAiPanel();
    aiPanelBefore = elsewhere.get(room) ?? null;
    elsewhere.delete(room);
    if (aiPanelBefore && link().hostedAgent) openAiPanel(aiPanelBefore);
    // A question that waits for the player is asked wherever they are.
    aiAskToShow = askKey(link().hostedAgent);
    options.moved();
  });

  function toggleAiPanel(): void {
    if (aiPanel.visible) closeAiPanel();
    else if (link().hostedAgent) openAiPanel();
  }

  function setAiDrawer(open: boolean): void {
    const opening = open && page.drawer.classList.contains('hidden');
    if (opening) aiHostedSection.shown();
    page.drawer.classList.toggle('hidden', !open);
    // Lines that came while it was hidden could not scroll it, and it follows only from the end.
    if (opening) page.chat.scrollTop = page.chat.scrollHeight;
    syncAiPanel();
  }

  function aiPanelSeen(): boolean {
    return aiPanel.visible || aiPanel.flatShown;
  }

  /** The panel is painted for the page only while the page shows it. */
  function syncAiPanel(): void {
    if (options.gone()) return;
    const shown = link().hostedAgent !== null && !options.inVR() && !page.drawer.classList.contains('hidden');
    if (shown !== aiPanel.flatShown) aiPanel.flatShown = shown;
    if (aiPanelSeen()) aiPanelNews.opened();
    page.panelButton.textContent = aiPanel.visible ? 'Hide panel in the room' : 'Show panel in the room';
  }

  function onAiHostedAgent(): void {
    const agent = link().hostedAgent;
    options.windows.hostedAgent(agent);
    aiRestarting = false;
    aiPanel.model.setAgent(agent);
    if (options.gone()) return;
    const ask = agent?.permission?.id ?? null;
    if (ask !== aiAnswered) aiAnswered = null;
    if (!agent) {
      aiReply.clear();
      aiHostedSection.renderReply(aiReply);
      if (aiPanel.visible) closeAiPanel();
    }
    const confirm = agent?.confirm?.id ?? null;
    const isNew = (ask !== null && ask !== aiAsked) || (confirm !== null && confirm !== aiConfirm && !aiSwitchPressed);
    if (confirm !== null) aiSwitchPressed = false;
    aiAsked = ask;
    aiConfirm = confirm;
    if (ask === null && confirm === null) aiAskToShow = null;
    renderAiHosted();
    // Whether it runs is also said where the agents are listed, and that list need not change with it.
    if (agent && agent.status !== aiHostedStatus) options.renderAgent();
    if (agent?.status !== aiHostedStatus) options.renderSessions();
    aiHostedStatus = agent?.status ?? null;
    // The one thing that opens by itself: a question that waits for the answer.
    if (isNew) {
      aiAskToShow = askKey(agent);
      if (!options.inVR()) setAiDrawer(true);
    }
    syncAiPanel();
  }

  function renderAiHosted(): void {
    if (!options.gone()) aiHostedSection.render(link().hostedAgent, link().agentChange, aiRestarting, link().providers);
  }

  return {
    panel: aiPanel,
    news: aiPanelNews,
    elsewhere,
    open: openAiPanel,
    close: closeAiPanel,
    toggle: toggleAiPanel,
    setDrawer: setAiDrawer,
    sync: syncAiPanel,
    render: renderAiHosted,
    answers: {
      onProviders: (providers) => {
        aiPanel.model.setProviders(providers);
        renderAiHosted();
      },
      onHostedAgent: onAiHostedAgent,
      onAgentReply: (reply) => {
        aiPanel.model.agentReply(reply);
        if (reply.thought) options.windows.thought(reply.text);
        if (aiReply.add(reply) && !options.gone()) aiHostedSection.renderReply(aiReply);
      },
      onAgentChange: (change) => {
        aiPanel.model.setChange(change);
        renderAiHosted();
      },
      onUi: (frame) => {
        aiPanel.model.applyUi(frame);
        // A bridge that went away takes its panel with it, which is not news.
        if ('panel' in frame && link().state === 'connected') aiPanelNews.arrived(frame.panel, aiPanelSeen());
        if ('panel' in frame && aiPanelBefore && link().hostedAgent) openAiPanel(aiPanelBefore);
      },
    },
    askInVR() {
      aiAskToShow = askKey(link().hostedAgent);
    },
    showAsk(settled) {
      if (aiAskToShow !== null && settled) {
        aiAskToShow = null;
        openAiPanel();
      }
    },
  };
}
