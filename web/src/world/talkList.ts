/**
 * Whom the player addresses when they do not face a puppet: the "To" list on the page and the button on the wrist.
 *
 * With a Minimal Bridge (`personasOnly`) there are no agents to talk to, only personas' instances in the room, and
 * the guests that connected by themselves. Choosing an instance turns to it, so nobody else is named as the target.
 * With the legacy bridge it is the list of agents, as before.
 */
import { HOSTED_AGENT_ID, agentActivity, agentLabel, talkTargetName, type AgentInfo, type AgentRef } from './agentChat.ts';
import type { AgentLink } from './agentLink.ts';
import { isMinimalBridgeUrl } from './bridgeRouter.ts';
import { nextTalkPick, type TalkPick } from './talkAim.ts';

/** Before an instance's key where it stands in the list. */
const CONVO = 'convo:';
/** Who is called when the player speaks with nobody in front. */
const ASSISTANT = 'Assistant';

export type TalkLink = Pick<AgentLink, 'personasOnly' | 'agentList' | 'sessions' | 'hostedAgent' | 'frontConvo' | 'state' | 'agents'>;

/** Those there are to choose from. */
export function talkRows(link: TalkLink): readonly AgentInfo[] {
  if (!link.personasOnly) return link.agentList;
  const standing = (link.sessions?.open ?? []).map((o) => ({ id: CONVO + o.key, name: o.name ?? o.title, listening: o.state === 'ready' && !o.paused }));
  return [...standing, ...link.agentList.filter((a) => a.id !== HOSTED_AGENT_ID)];
}

const inFront = (link: TalkLink) => link.sessions?.open.find((o) => o.key === link.sessions?.front);

/** Whom what is said is for, in words. */
export function talkName(link: TalkLink, target: AgentRef | null): string {
  if (target) return target.name;
  if (!link.personasOnly) return talkTargetName(link.agentList, null);
  return inFront(link)?.name ?? ASSISTANT;
}

/** The entries of the "To" list, as label and value, and the value that is chosen. */
export function talkOptions(link: TalkLink, target: AgentRef | null): { options: Array<[string, string]>; value: string } {
  const rows = talkRows(link);
  const options: Array<[string, string]> = [];
  const front = link.personasOnly ? inFront(link) : undefined;
  if (link.personasOnly) {
    if (!front) options.push([`${ASSISTANT} (comes when you speak)`, '']);
    for (const a of rows) options.push([`${a.name}${a.id.startsWith(CONVO) ? '' : ' (guest)'} · ${agentActivity(a)}`, a.id]);
  } else {
    // The hosted agent takes whatever is not for another one, so the first choice is that agent, by name.
    const hosted = rows.find((a) => a.id === HOSTED_AGENT_ID)?.name;
    options.push([hosted ? `${hosted} (unless you choose another)` : rows.length > 1 ? 'Any agent (whichever asks first)' : 'Any agent', '']);
    for (const a of rows) options.push([`${agentLabel(a)} · ${agentActivity(a, link.hostedAgent?.status)}`, a.id]);
  }
  // Chosen before the bridge went away: kept, so that it holds when the bridge is back.
  if (target && !rows.some((a) => a.id === target.id)) options.push([target.name, target.id]);
  return { options, value: target?.id ?? (front ? CONVO + front.key : '') };
}

/** An entry was chosen: who is the target from now on. An instance is turned to, and is none. */
export function chooseRow(link: TalkLink, id: string | null): AgentRef | null {
  if (id?.startsWith(CONVO)) {
    link.frontConvo(id.slice(CONVO.length));
    return null;
  }
  const found = link.agentList.find((a) => a.id === id);
  return found ? { id: found.id, name: found.name } : null;
}

/** The wrist's button: facing a puppet, then each of the list in turn. */
export function createTalkCycle(): (link: TalkLink, pick: TalkPick, target: AgentRef | null) => { pick: TalkPick; target: AgentRef | null } {
  /** The entry it stands on: an instance that was turned to is no target, so that is not told by it. */
  let at: string | null = null;
  return (link, pick, target) => {
    if (pick === 'puppet') at = null;
    const step = nextTalkPick(pick, talkRows(link), target?.id ?? (link.personasOnly ? at : null));
    at = step.target;
    return { pick: step.pick, target: chooseRow(link, step.target) };
  };
}

/** What the page says once a typed request is on its way. */
export function sentText(link: TalkLink, target: AgentRef | null, about: string): string {
  if (link.state !== 'connected') return `Your request${about} goes out once the bridge answers`;
  if (link.personasOnly) return `Sent to ${talkName(link, target)}${about}`;
  if (link.agents === 0) return `Your request${about} is waiting at the bridge for an agent to join`;
  return `Sent to ${target ? target.name : 'your agent'}${about}`;
}

/** What the wrist menu calls its buttons, and whether its page is the personas'. */
export function talkMenuLabels(link: AgentLink): { callLabel: string; newLabel: string | null; personasOnly?: true } {
  if (link.personasOnly) return { callLabel: 'Call over', newLabel: null, personasOnly: true };
  // With a third button in its row there is only room for the short forms.
  return { callLabel: 'Call agent', newLabel: link.hostedAgent !== null && link.sessions?.can ? 'New agent' : null };
}

/** The words of the page's drawer. `url`: the paired bridge, which names its kind before anything is connected. */
export function labelDrawer(link: TalkLink, on: boolean, url?: string, doc: Document = document): void {
  const only = link.personasOnly === true || (url !== undefined && isMinimalBridgeUrl(url));
  const text = (id: string, words: string): void => {
    const element = doc.getElementById(id);
    if (element && element.textContent !== words) element.textContent = words;
  };
  text('btn-ai-agent', only ? 'Personas' : 'AI Agent');
  text('btn-ai-toggle', only ? (on ? 'Turn bridge off' : 'Turn bridge on') : on ? 'Turn agent off' : 'Turn agent on');
  text('btn-personas', only ? 'Set up personas' : 'Personas');
  const request = doc.getElementById('ai-request') as HTMLInputElement | null;
  if (request) request.placeholder = only ? 'Say what you want, e.g. put a red ball on the floor' : 'Ask your agent, e.g. put a red ball on the floor';
  const to = doc.getElementById('ai-target');
  if (to && only) to.title = 'Who gets what you type or say. In VR the talk button is for the one whose puppet you face, unless you switch to this list under Personas on your wrist menu. Guests are programs that connected by themselves.';
  // A persona's voice is chosen where it is set up.
  doc.getElementById('btn-agent-voice')?.classList.toggle('hidden', only);
}
