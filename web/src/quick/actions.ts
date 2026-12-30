/** The quick actions on the right wrist: what is hard to say, as the keys it is. */
import type { Edit, KeyName } from '../protocol/keys.ts';

export type QuickAction =
  | 'backspace' | 'delete' | 'delete_word' | 'delete_sentence'
  | 'delete_line' | 'select_all' | 'undo' | 'redo'
  | 'copy' | 'cut' | 'paste' | 'escape'
  | 'home' | 'up' | 'end' | 'tab'
  | 'left' | 'down' | 'right' | 'enter'
  | 'new_line';

/** Held down, these go on as a key of a keyboard does. */
export const REPEATS: ReadonlySet<QuickAction> = new Set<QuickAction>(['backspace', 'delete', 'delete_word', 'left', 'right', 'up', 'down']);

/** What `action` presses, one after the other. `selecting`: Shift is held with the keys that move the caret. */
export function editsOf(action: QuickAction, selecting: boolean): readonly Edit[] {
  const key = (name: KeyName, ctrl = false, shift = false): Edit => ({ key: name, ...(ctrl ? { ctrl } : {}), ...(shift ? { shift } : {}) });
  switch (action) {
    case 'delete_sentence':
      return ['sentence'];
    case 'delete_word':
      return [key('backspace', true)];
    // From the caret back to where the line starts, then that selection goes.
    case 'delete_line':
      return [key('home', false, true), key('backspace')];
    case 'select_all':
      return [key('a', true)];
    case 'undo':
      return [key('z', true)];
    case 'redo':
      return [key('y', true)];
    case 'copy':
      return [key('c', true)];
    case 'cut':
      return [key('x', true)];
    case 'paste':
      return [key('v', true)];
    case 'new_line':
      return [key('enter', false, true)];
    case 'left':
    case 'right':
    case 'up':
    case 'down':
    case 'home':
    case 'end':
      return [key(action, false, selecting)];
    default:
      return [key(action)];
  }
}
