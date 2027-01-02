/** The conversation with the player's agents as a list on the page. Everything in it is put in as text, never as HTML. */
import { chatLine, type ChatMessage } from '../agentChat.ts';
import type { TraceEntry } from '../agentTrace.ts';
import { renderChatText } from './chatDomDoor.ts';

export interface ChatListOptions {
  /** A link in what an agent wrote was pressed. */
  onLink: (href: string, label: string) => void;
  /** An agent's text can be shown as formatted text now: render the list again. */
  onReady: () => void;
  trace?: readonly TraceEntry[];
  show?: { chat: boolean; thoughts: boolean; log: boolean };
}

function makeTraceRow(e: TraceEntry): HTMLElement {
  const row = document.createElement('div');
  const thought = e.kind === 'thought';
  const isError = e.kind === 'error' || e.text.endsWith(' · failed');
  const isDone = e.text.endsWith(' · completed');
  const cls = thought ? 'is-thought' : isError ? 'is-log warn' : isDone ? 'is-log ok' : e.kind === 'tool' ? 'is-log run' : 'is-log';
  row.className = `ai-chat-line ${cls}`;
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = thought ? 'Thought' : isError ? 'Error' : isDone ? 'Done' : e.kind === 'tool' ? 'Tool' : 'Note';
  const text = document.createElement('span');
  text.className = 'text';
  text.textContent = e.text.replace(/ · (completed|failed)$/, '');
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = new Date(e.at_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  row.append(who, text, meta);
  return row;
}

export function renderChatList(list: HTMLElement, messages: readonly ChatMessage[], { onLink, onReady, trace = [], show = { chat: true, thoughts: true, log: true } }: ChatListOptions): void {
  // Follows the newest line unless the player has scrolled up to read.
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  const shownTrace = trace.filter((e) => (e.kind === 'thought' ? show.thoughts : show.log));
  let next = 0;
  const rows: HTMLElement[] = [];
  const flush = (upToMs: number): void => {
    for (; next < shownTrace.length && shownTrace[next]!.at_ms <= upToMs; next++) rows.push(makeTraceRow(shownTrace[next]!));
  };
  for (const message of messages) {
    flush(message.at_ms);
    if (!show.chat) continue;
    const line = chatLine(message);
    const row = document.createElement('div');
    const side = message.from === 'agent' ? 'from-agent' : message.speaker_side === 'friend' ? 'from-friend' : 'from-player';
    row.className = `ai-chat-line ${side}${line.failed ? ' failed' : ''}`;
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
    rows.push(row);
  }
  flush(Infinity);
  if (rows.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ai-chat-empty';
    empty.textContent = 'Nothing said yet. What you ask your agents and what they answer is kept here.';
    rows.push(empty);
  }
  list.replaceChildren(...rows);
  if (atEnd) list.scrollTop = list.scrollHeight;
}
