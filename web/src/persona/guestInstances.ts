/** What the page and its persona host tell each other of instances that run here at the other player's asking. */
import type { GuestChat, GuestOp, Persona } from './messages.ts';

/** The page's own window to its persona host. */
export interface GuestFrame {
  type: 'persona.guest';
  op: GuestOp;
  persona?: Persona;
  instance?: string;
}

/** The host's answer to a `read`. */
export type HistoryMessage = { type: 'persona.history' } & GuestChat;
