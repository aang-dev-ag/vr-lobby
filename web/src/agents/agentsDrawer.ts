/** The drawer of the page where the player turns their agents on, pairs the bridge, reads, and writes to them. */
import { stripAgentFragment, parseAgentFragment, parseAgentPairing, type AgentLinkState, type AgentPairing } from './agentLink.ts';
import { element } from '../ui/dom.ts';
import { chatOf, sessionName, sessionStateWord, withPersonas, type SessionInfo } from './agentChat.ts';
import type { renderChatList } from './chat/chatList.ts';
import type { TraceEntry } from './agentTrace.ts';
import type { OwnAgents } from './ownAgents.ts';

/** In the list of conversations: none of them, but a new one. */
const SESSION_NEW = ':new';

export interface AgentsDrawerDeps {
  agents: () => OwnAgents;
  /** The Windows helper pairs the bridge by itself once it is asked for. */
  pairsItself: () => boolean;
  say: (text: string) => void;
  /** What the status line says now. */
  said: () => string;
  setDrawer: (open: boolean) => void;
  /** An agent, its conversation or its body changed: their windows in the room show it too. */
  changed: () => void;
  /** Whether there is a body to call to the player. */
  hasBodies: () => boolean;
  callBody: () => void;
  traceOf?: (convo: string | null) => readonly TraceEntry[];
  openLink: NonNullable<Parameters<typeof renderChatList>[2]>['onLink'];
  /** Sends what was written. `sinceMs`: when the player went to write it. Returns what it is about, or false. */
  send: (text: string, sinceMs: number) => { about: string | null } | false;
  gone: () => boolean;
}

export type AgentsDrawer = ReturnType<typeof createAgentsDrawer>;

export function createAgentsDrawer(deps: AgentsDrawerDeps) {
  const { say } = deps;
  const openButton = element<HTMLButtonElement>('btn-ai-agent');
  const drawer = element<HTMLDivElement>('ai-drawer');
  const toggle = element<HTMLButtonElement>('btn-ai-toggle');
  const status = element<HTMLSpanElement>('ai-status');
  const pairingInput = element<HTMLInputElement>('ai-pairing');
  const requestInput = element<HTMLInputElement>('ai-request');
  const targetSelect = element<HTMLSelectElement>('ai-target');
  const sessionSelect = element<HTMLSelectElement>('ai-session');
  const sessionRow = element('ai-session-row');
  const sessionNew = element<HTMLButtonElement>('ai-session-new');
  const sessionArchive = element<HTMLButtonElement>('ai-session-archive');
  const sessionArchived = element<HTMLSelectElement>('ai-session-archived');
  const chat = element<HTMLDivElement>('ai-chat');
  const showChatBox = element<HTMLInputElement>('ai-show-chat');
  const showThoughtsBox = element<HTMLInputElement>('ai-show-thoughts');
  const showLogBox = element<HTMLInputElement>('ai-show-log');
  const bodyButton = element<HTMLButtonElement>('btn-ai-body');
  let requestFocusMs = -Infinity;
  const syncFilters = (ev?: Event): void => {
    if (!showChatBox.checked && !showThoughtsBox.checked && !showLogBox.checked) {
      if (ev?.target instanceof HTMLInputElement) ev.target.checked = true;
      else showChatBox.checked = true;
    }
    renderChat();
  };
  showChatBox.onchange = syncFilters;
  showThoughtsBox.onchange = syncFilters;
  showLogBox.onchange = syncFilters;

  // Not in the entry chunk, which is at its size budget: the list is empty until this has come.
  let talkList: typeof import('./talk/talkList.ts') | null = null;
  void import('./talk/talkList.ts').then((module) => {
    talkList = module;
    renderAgents();
  });
  let chatList: typeof import('./chat/chatList.ts') | null = null;
  void import('./chat/chatList.ts').then((module) => {
    chatList = module;
    renderChat();
  });
  let linkText: typeof import('./agentLinkText.ts') | null = null;
  void import('./agentLinkText.ts').then((module) => {
    linkText = module;
    render();
  });

  function statusText(state: AgentLinkState): string {
    const { replaced, pairing, link } = deps.agents();
    if (replaced) return 'Personas are running in your other tab. Turn them on here to use them in this one.';
    if (!pairing) return 'Not paired. Start the lobby bridge on this PC and open the pairing link it gives, or paste it here.';
    return linkText?.agentLinkText(state, link, window.location.origin) ?? '';
  }

  function render(): void {
    if (deps.gone()) return;
    const { on, link } = deps.agents();
    openButton.classList.toggle('active', on);
    toggle.textContent = on ? 'Turn personas off' : 'Turn personas on';
    toggle.classList.toggle('primary', !on);
    status.textContent = statusText(link.state);
    renderAgents();
    renderChat();
  }

  /** The list of agents to choose from. */
  function renderAgents(): void {
    if (deps.gone()) return;
    const agents = deps.agents();
    agents.checkTarget();
    talkList?.renderTalkList(targetSelect, agents.link, agents.target);
    deps.changed();
  }

  /** The conversation as a list. */
  function renderChat(): void {
    if (deps.gone()) return;
    const { link } = deps.agents();
    deps.changed();
    bodyButton.disabled = link.state !== 'connected' || !deps.hasBodies();
    // On the page there is one list: of the conversation that is talked to, where there are several.
    const front = link.sessions?.front ?? null;
    const trace = deps.traceOf?.(front) ?? [];
    const show = { chat: showChatBox.checked, thoughts: showThoughtsBox.checked, log: showLogBox.checked };
    chatList?.renderChatList(chat, chatOf(link.chat, front, front), { onLink: deps.openLink, onReady: renderChat, trace, show });
  }

  /** The conversations to choose from: the running personas are in it too. */
  const choices = () => {
    const { sessions } = deps.agents().link;
    return sessions && withPersonas(sessions);
  };

  /** The hosted agent's conversations to choose from. Their titles are the agent's words: put in as text. */
  function renderSessions(): void {
    if (deps.gone()) return;
    const all = choices();
    const shown = deps.agents().link.hostedAgent !== null && all !== null && all.can;
    sessionRow.classList.toggle('hidden', !shown);
    if (!shown) return;
    const when = (ms: number): string => (ms > 0 ? ` · ${new Date(ms).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}` : '');
    const doing = (s: SessionInfo): string => (s.state && s.id !== all.current ? ` · ${sessionStateWord(s.state)}` : '');
    const options = all.sessions.map((s) => new Option(`${sessionName(s)}${doing(s)}${when(s.changedMs)}`, s.id));
    // Open and still empty: it is in the agent's list only once something was said in it.
    options.unshift(new Option(all.current === null ? 'New conversation (nothing in it yet)' : 'Start a new conversation', SESSION_NEW));
    sessionSelect.replaceChildren(...options);
    sessionSelect.value = all.current ?? SESSION_NEW;
    // Each open conversation has an agent of its own: the one that is left goes on with what it is doing.
    sessionSelect.disabled = false;
    sessionNew.disabled = all.current === null;
    sessionArchive.disabled = all.current === null || !all.canArchive;
    sessionArchive.title = all.canArchive
      ? 'Puts the conversation you are in away: it is kept, but no longer listed. You can bring it back.'
      : 'The lobby bridge on this PC is from before archiving. Restart it to archive conversations.';
    sessionArchived.classList.toggle('hidden', all.archived.length === 0);
    sessionArchived.replaceChildren(
      new Option(`Archived (${all.archived.length})…`, ''),
      ...all.archived.map((s) => new Option(`Restore: ${sessionName(s)}${when(s.changedMs)}`, s.id)),
    );
    sessionArchived.value = '';
  }

  sessionNew.onclick = () => void deps.agents().link.openSession(null);
  // The one that is open: the bridge starts a new one in its place.
  sessionArchive.onclick = () => {
    const { link } = deps.agents();
    const open = link.sessions?.current;
    if (open) link.archiveSession(open, true);
  };
  sessionArchived.onchange = () => {
    const chosen = sessionArchived.value;
    if (chosen) deps.agents().link.archiveSession(chosen, false);
    sessionArchived.value = '';
  };
  sessionSelect.onchange = () => {
    const chosen = sessionSelect.value;
    if (chosen === (choices()?.current ?? SESSION_NEW)) return;
    if (!deps.agents().link.openSession(chosen === SESSION_NEW ? null : chosen)) renderSessions();
  };
  targetSelect.onchange = () => {
    const agents = deps.agents();
    agents.setTarget(talkList?.chooseRow(agents.link, targetSelect.value) ?? null);
  };

  openButton.onclick = () => deps.setDrawer(drawer.classList.contains('hidden'));
  toggle.onclick = () => {
    const agents = deps.agents();
    const on = !agents.on;
    if (on && !agents.pairing && !deps.pairsItself()) {
      say('Pair your lobby bridge first: paste the link it prints');
      pairingInput.focus();
      return;
    }
    // What it said before may have asked for just this.
    if (deps.said().startsWith('Paired with your lobby bridge')) say(on ? 'Paired with your lobby bridge' : 'Personas are off');
    agents.setOn(on);
  };
  pairingInput.onchange = () => {
    const text = pairingInput.value.trim();
    if (!text) return;
    const pairing = parseAgentPairing(text);
    if (!pairing) {
      say('That is not a pairing link or token. Copy it from the lobby bridge’s window');
      return;
    }
    // Not left in the field: it is a password, and a live update carries field contents over.
    pairingInput.value = '';
    deps.agents().setPairing(pairing);
    say(deps.agents().on ? 'Paired with your lobby bridge' : 'Paired with your lobby bridge. Now turn personas on');
  };
  bodyButton.onclick = deps.callBody;

  function sendRequest(): void {
    const text = requestInput.value.trim();
    if (!text) return;
    const sent = deps.send(text, requestFocusMs);
    const { link } = deps.agents();
    if (!sent) {
      const off = link.state === 'off' || link.state === 'unauthorized';
      say(off ? 'Not sent: personas are off' : 'Not sent: too many requests are waiting for the bridge');
      return;
    }
    requestInput.value = '';
    const about = sent.about ? ` (about "${sent.about}")` : '';
    // What goes out at once needs no word.
    if (link.state !== 'connected') say(`Your request${about} goes out once the bridge answers`);
    else if (link.agents === 0) say(`Your request${about} waits until a persona is in the room`);
  }
  requestInput.onfocus = () => {
    requestFocusMs = performance.now();
  };
  requestInput.onkeydown = (ev) => {
    if (ev.key === 'Enter' && !ev.isComposing) sendRequest();
  };
  element<HTMLButtonElement>('btn-ai-send').onclick = sendRequest;

  /** The pairing in the address, and an address without it. */
  function pairingInAddress(previousUrl?: string): { pairing: AgentPairing | null } | null {
    const { pathname, search, hash } = window.location;
    let rest = stripAgentFragment(hash);
    if (rest === hash) return null;
    const pairing = parseAgentFragment(hash);
    // Opened over a page that had a lobby link in its address: put that back.
    if (!rest && previousUrl) rest = stripAgentFragment(new URL(previousUrl).hash);
    window.history.replaceState(null, '', pathname + search + rest);
    return { pairing };
  }

  return {
    chat,
    element: drawer,
    get open(): boolean {
      return !drawer.classList.contains('hidden');
    },
    render,
    renderAgents,
    renderSessions,
    renderChat,

    /**
     * Takes the pairing out of the address (`#agent=…`, from the link the bridge prints), so that it
     * is not shared or bookmarked with it. An invite in the same fragment stays for the join.
     */
    takePairingFromAddress(previousUrl?: string): void {
      const found = pairingInAddress(previousUrl);
      if (!found) return;
      if (!found.pairing) {
        say('The pairing link is not valid. Copy it again from the lobby bridge’s window');
        return;
      }
      deps.agents().setPairing(found.pairing);
      deps.setDrawer(true);
      if (!deps.agents().on) say('Paired with your lobby bridge. Turn personas on in this panel');
    },
  };
}
