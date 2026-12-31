/**
 * Who hears you: the "To" list on the page.
 *
 * With a Minimal Bridge (`personasOnly`) there are only personas' instances in the room, and the guests that
 * connected by themselves. Choosing an instance turns to it, so nobody else is named as the target. With the legacy
 * bridge it is the list of agents.
 */
import { HOSTED_AGENT_ID, agentActivity, agentLabel, type AgentInfo, type AgentRef } from './agentChat.ts';
import type { AgentLink } from './agentLink.ts';

/** Before an instance's key where it stands in the list. */
const CONVO = 'convo:';

export type TalkLink = Pick<AgentLink, 'personasOnly' | 'agentList' | 'sessions' | 'hostedAgent' | 'frontConvo'>;

/** Those there are to choose from. */
export function talkRows(link: TalkLink): readonly AgentInfo[] {
  if (!link.personasOnly) return link.agentList;
  const standing = (link.sessions?.open ?? []).map((o) => ({ id: CONVO + o.key, name: o.name ?? o.title, listening: o.state === 'ready' && !o.paused }));
  return [...standing, ...link.agentList.filter((a) => a.id !== HOSTED_AGENT_ID)];
}

/** The first choice, which is nobody by name: what is said then goes to whoever this says. */
function unnamed(link: TalkLink, rows: readonly AgentInfo[]): string {
  if (link.personasOnly) return rows.length > 0 ? 'Any guest (whichever asks first)' : 'Nobody yet: your Assistant comes when you speak';
  // The hosted agent takes whatever is not for another one, so the first choice is that agent, by name.
  const hosted = rows.find((a) => a.id === HOSTED_AGENT_ID)?.name;
  return hosted ? `${hosted} (unless you choose another)` : rows.length > 1 ? 'Any agent (whichever asks first)' : 'Any agent';
}

/** The entries of the "To" list, as label and value, and the value that is chosen. */
export function talkOptions(link: TalkLink, target: AgentRef | null): { options: Array<[string, string]>; value: string } {
  const rows = talkRows(link);
  const front = link.personasOnly ? link.sessions?.open.find((o) => o.key === link.sessions?.front) : undefined;
  const options: Array<[string, string]> = front ? [] : [[unnamed(link, rows), '']];
  for (const a of rows) {
    const guest = link.personasOnly && !a.id.startsWith(CONVO);
    const label = link.personasOnly ? `${a.name}${guest ? ' (guest)' : ''} · ${agentActivity(a)}` : `${agentLabel(a)} · ${agentActivity(a, link.hostedAgent?.status)}`;
    options.push([label, a.id]);
  }
  // Chosen before the bridge went away: kept, so that it holds when the bridge is back.
  if (target && !rows.some((a) => a.id === target.id)) options.push([target.name, target.id]);
  return { options, value: target?.id ?? (front ? CONVO + front.key : '') };
}

/** Fills the list on the page. */
export function renderTalkList(select: HTMLSelectElement, link: TalkLink, target: AgentRef | null): void {
  const { options, value } = talkOptions(link, target);
  select.replaceChildren(...options.map(([label, id]) => new Option(label, id)));
  select.value = value;
  select.disabled = talkRows(link).length === 0 && !target;
}

/** An entry was chosen: who is the target from now on. An instance is turned to, and is none. */
export function chooseRow(link: TalkLink, id: string): AgentRef | null {
  if (id.startsWith(CONVO)) {
    link.frontConvo(id.slice(CONVO.length));
    return null;
  }
  const found = link.agentList.find((a) => a.id === id);
  return found ? { id: found.id, name: found.name } : null;
}
