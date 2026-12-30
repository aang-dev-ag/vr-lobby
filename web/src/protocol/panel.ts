/**
 * The control messages by which a player uses a panel their friend shares (protocol/README.md). A build
 * without them drops them and only looks, so the connection's version stays. `key` and `sentence` came later:
 * they are sent only to an owner whose `panel_edit` says `keys`.
 */
import { isKeyName, type KeyStroke } from './keys.ts';

/** A press or a scroll on the picture of the panel. `u`,`v` from its top left; `dy` in the stick's units. */
export type GuestInput =
  | { kind: 'down' | 'move' | 'up'; u: number; v: number }
  | { kind: 'scroll'; u: number; v: number; dy: number }
  | { kind: 'cancel' };

/** Into the text field they hold. `insert`: dictated, with the spaces it needs; `type`: as keyed. */
export type FieldEdit =
  | { kind: 'insert' | 'type'; text: string }
  | { kind: 'erase' | 'undo' | 'clear' | 'done' }
  | ({ kind: 'key' } & KeyStroke)
  /** The last sentence before the caret is taken away. */
  | { kind: 'sentence' };

export type PanelInput = GuestInput | FieldEdit;
export const PANEL_TEXT_MAX = 1000;

export type PanelMessage =
  | { type: 'panel_input'; peer_id: number; screen_id: string; input: PanelInput }
  /** The receiver holds a text field of the sender's panel `screen_id`; without both, they hold none. */
  | { type: 'panel_edit'; peer_id: number; screen_id?: string; label?: string; keys?: boolean };

export const isPointerInput = (input: PanelInput): input is GuestInput =>
  input.kind === 'down' || input.kind === 'move' || input.kind === 'up' || input.kind === 'scroll' || input.kind === 'cancel';

const isPeer = (v: unknown): boolean => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 255;
const isScreen = (v: unknown): boolean => typeof v === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(v);
const isAt = (v: unknown): boolean => typeof v === 'number' && v >= 0 && v <= 1;

function isPanelInput(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false;
  const i = v as Record<string, unknown>;
  switch (i.kind) {
    case 'down':
    case 'move':
    case 'up':
      return isAt(i.u) && isAt(i.v);
    case 'scroll':
      return isAt(i.u) && isAt(i.v) && Number.isFinite(i.dy);
    case 'cancel':
    case 'erase':
    case 'undo':
    case 'clear':
    case 'done':
    case 'sentence':
      return true;
    case 'key':
      // Never the owner's clipboard: it is not the friend's to read or to fill.
      return isKeyName(i.key) && !(i.ctrl === true && (i.key === 'c' || i.key === 'v' || i.key === 'x'));
    case 'insert':
    case 'type':
      return typeof i.text === 'string' && i.text.length <= PANEL_TEXT_MAX;
    default:
      return false;
  }
}

export function isPanelMessage(v: Record<string, unknown>): boolean {
  if (v.type === 'panel_input') return isPeer(v.peer_id) && isScreen(v.screen_id) && isPanelInput(v.input);
  return (
    v.type === 'panel_edit' &&
    isPeer(v.peer_id) &&
    (v.screen_id === undefined || isScreen(v.screen_id)) &&
    (v.label === undefined || (typeof v.label === 'string' && v.label.length <= 128))
  );
}
