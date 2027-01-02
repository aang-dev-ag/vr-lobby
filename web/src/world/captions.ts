/** Lines for the player that are not a window: on the page, and in VR, where the page cannot be seen, in front of them. */
import { element } from '../ui/dom.ts';
import type { LobbyScene } from '../scene/lobbyScene.ts';
import type { PuppetView } from './puppets/puppetView.ts';
import type { AgentRef, AgentSessions } from '../agents/agentChat.ts';
import { CAPTION_MS, CaptionPanel } from './captionPanel.ts';

export type Captions = ReturnType<typeof createCaptions>;

/** `inTheWay`: the panel that a line in front of the player has to keep clear of. */
export function createCaptions(stage: LobbyScene, inTheWay: () => Parameters<CaptionPanel['show']>[4]) {
  const line = element<HTMLDivElement>('ai-caption');
  const panel = new CaptionPanel(stage.graphics);
  stage.scene.add(panel.group);
  let timer = 0;

  function hide(): void {
    window.clearTimeout(timer);
    timer = 0;
    line.classList.add('hidden');
  }

  function onPage(text: string): void {
    window.clearTimeout(timer);
    line.textContent = text;
    line.classList.remove('hidden');
    timer = window.setTimeout(hide, CAPTION_MS);
  }

  /** A line of the page's own. */
  function show(text: string): void {
    onPage(text);
    if (!stage.inVR) return;
    const { pos, forward } = stage.getListenerPose();
    panel.show(text, pos, forward, performance.now(), inTheWay());
  }

  return {
    panel,
    onPage,
    show,
    update: (nowMs: number): void => panel.update(nowMs, inTheWay()),
    stop: (): void => window.clearTimeout(timer),
  };
}

export interface AgentWordsDeps {
  captions: Captions;
  inVR: () => boolean;
  bodyOf: (who: { convo: string | undefined; by: string }) => string | undefined;
  view: Pick<PuppetView, 'say'>;
  /** Its conversation has it too. */
  noted: (agent: AgentRef, text: string) => void;
  sessions: () => AgentSessions | null;
  /** The player has the conversation they talk to open on the page. */
  reading: () => boolean;
}

/**
 * What an agent says never comes up in front of the player in VR: its puppet says it from where it is, and its
 * conversation has it. The page writes it down. Of an answer of the hosted agent, which is in its conversation
 * whole, there is only a notice, and none while the player has that conversation open.
 */
export function agentWords({ captions, inVR, bodyOf, view, noted, sessions, reading }: AgentWordsDeps) {
  return (said: string, agent?: AgentRef, about?: { convo: string; reply: boolean }): void => {
    const body = agent ? bodyOf({ convo: about?.convo, by: agent.id }) : undefined;
    if (body !== undefined && view.say(body, said, performance.now()) && inVR()) return;
    if (agent) noted(agent, said);
    if (!about?.reply) return captions.onPage(agent ? `${agent.name}: ${said}` : said);
    const all = sessions();
    if (about.convo === all?.front && reading()) return;
    const title = all?.open.find((o) => o.key === about.convo)?.title;
    captions.onPage(`${agent?.name ?? 'Your agent'} replied${title ? ` in “${title}”` : all && all.open.length > 1 ? ' in a new conversation' : ''}`);
  };
}
