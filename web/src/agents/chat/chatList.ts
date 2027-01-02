/** The conversation with the player's agents as a list on the page. Everything in it is put in as text, never as HTML. */
import { chatLine, type ChatMessage } from '../agentChat.ts';
import { renderChatText } from './chatDomDoor.ts';

export interface ChatListOptions {
  /** A link in what an agent wrote was pressed. */
  onLink: (href: string, label: string) => void;
  /** An agent's text can be shown as formatted text now: render the list again. */
  onReady: () => void;
}

export function renderChatList(list: HTMLElement, messages: readonly ChatMessage[], { onLink, onReady }: ChatListOptions): void {
  // Follows the newest line unless the player has scrolled up to read.
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  const rows = messages.map((message) => {
    const line = chatLine(message);
    const row = document.createElement('div');
    row.className = `ai-chat-line ${message.from === 'agent' ? 'from-agent' : 'from-player'}${line.failed ? ' failed' : ''}`;
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = line.who;
    const text = document.createElement('span');
    text.className = message.from === 'agent' ? 'text md' : 'text';
    renderChatText(text, line.text, { markdown: message.from === 'agent', onLink, onReady });
    const meta = document.createElement('span');
    meta.className = 'meta';
    const time = new Date(message.at_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    meta.textContent = line.status ? `${time} · ${line.status}` : time;
    row.append(who, text, meta);
    return row;
  });
  if (rows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ai-chat-empty';
    empty.textContent = 'Nothing said yet. What you ask your agents and what they answer is kept here.';
    rows.push(empty);
  }
  list.replaceChildren(...rows);
  if (atEnd) list.scrollTop = list.scrollHeight;
}
