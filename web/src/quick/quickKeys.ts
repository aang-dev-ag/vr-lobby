/**
 * Where the quick actions go: the text input the player used last. That is a field of one of the room's
 * windows, the field they hold on a panel of the friend's, or a shared screen (which types it on its
 * computer). Free of the DOM and of the room.
 */
import type { Keys, TextTarget } from '../audio/dictation.ts';
import { editsOf, type QuickAction } from './actions.ts';

export interface ScreenInput {
  name: string;
  /** What types on it; null when nothing can now, and `note` says why. */
  keys: Keys | null;
  note: string;
}

export interface QuickSources {
  /** The open field of the room's windows. `key` is the same as long as it is the same field. */
  room: () => { key: object; keys: Keys & { readonly label: string } } | null;
  /** The field of the friend's panel that the player holds. */
  friend: () => TextTarget | null;
  /** The shared screen pressed last, or else the one dictation would type into; null with none. */
  screen: (pressed: string) => ScreenInput | null;
}

export interface QuickView {
  /** What kind of thing the actions go to; empty when there is none. */
  kind: string;
  name: string;
  /** The end of what is before the caret there, or a word about why nothing can be done. */
  preview: string;
  /** Why an action cannot be done now; an action that is not here can. */
  refused: Partial<Record<QuickAction, string>>;
}

export const NO_TARGET: Readonly<QuickView> = {
  kind: '',
  name: 'Nothing to type into',
  preview: 'Press a text field or a shared screen first',
  refused: {},
};

const PREVIEW = 46;

interface Found {
  kind: string;
  name: string;
  keys: Keys | null;
  note: string;
}

export function createQuickKeys(sources: QuickSources) {
  /** When each was used last; the most recent one that is there takes the actions. */
  const used = { room: 0, friend: 0, screen: 0 };
  let count = 0;
  let pressedScreen = '';
  let roomKey: object | null = null;
  let friendKey = '';
  let friendTarget: TextTarget | null = null;

  function find(): Found | null {
    const room = sources.room();
    if (room && room.key !== roomKey) used.room = ++count;
    roomKey = room?.key ?? null;
    const friend = sources.friend();
    const presses = `${friend?.presses ?? 0}`;
    if (friend && (friend !== friendTarget || presses !== friendKey)) used.friend = ++count;
    friendTarget = friend;
    friendKey = presses;

    if (room && !(friend && used.friend > used.room) && used.room > used.screen) {
      return { kind: 'Window field', name: room.keys.label, keys: room.keys, note: '' };
    }
    if (friend && used.friend > used.screen) {
      return { kind: "Friend's panel", name: friend.label, keys: friend.keys ?? null, note: "Your friend's page is too old for keys" };
    }
    const screen = sources.screen(pressedScreen);
    return screen ? { kind: 'Shared screen', ...screen } : null;
  }

  const refusal = (keys: Keys, action: QuickAction): string | null => {
    for (const edit of editsOf(action, false)) {
      const why = keys.refuses(edit);
      if (why !== null) return why;
    }
    return null;
  };

  return {
    /** A shared screen was pressed, scrolled or dictated into. */
    screenUsed(id: string): void {
      pressedScreen = id;
      used.screen = ++count;
    },

    view(actions: readonly QuickAction[]): QuickView {
      const at = find();
      if (!at) return NO_TARGET;
      if (!at.keys) return { kind: at.kind, name: at.name, preview: at.note, refused: Object.fromEntries(actions.map((a) => [a, at.note])) };
      const keys = at.keys;
      const before = keys.before().replace(/\n/g, ' ⏎ ');
      const refused: QuickView['refused'] = {};
      for (const action of actions) {
        const why = refusal(keys, action);
        if (why !== null) refused[action] = why;
      }
      return { kind: at.kind, name: at.name, preview: before.length > PREVIEW ? `…${before.slice(-PREVIEW)}` : before, refused };
    },

    /** Does `action` where the view says. Null when done, else why not. */
    run(action: QuickAction, selecting: boolean): string | null {
      const at = find();
      if (!at) return NO_TARGET.preview;
      if (!at.keys) return at.note;
      const why = refusal(at.keys, action);
      if (why !== null) return why;
      for (const edit of editsOf(action, selecting)) {
        if (!at.keys.press(edit)) return `${at.name} did not take it`;
      }
      return null;
    },
  };
}
export type QuickKeys = ReturnType<typeof createQuickKeys>;
