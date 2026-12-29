/**
 * Where a push-to-talk goes when it is not for the agent: the field of the page that has the caret, or
 * the shared screen that is aimed at (audio/dictation.ts). Holds what Undo and Clear work on.
 */
import { cleanDictation, fieldTarget, isDictationField, keyboardTarget, type FieldElement, type TextTarget } from './dictation.ts';

export interface SharedKeyboard {
  typeable(): boolean;
  type(text: string): boolean;
  erase(count: number): boolean;
  clearField(): boolean;
}

export interface DictationOptions {
  /** The field that has the caret; null in VR, where the page cannot be seen. */
  focused: () => unknown;
  /** The screen this player shares and can type on; `key` tells one share from the next. */
  share: () => { key: object; keyboard: SharedKeyboard } | null;
  /** Words for the player. */
  say: (text: string) => void;
  /** A line on the shared screen about what is coming; null puts its usual one back. */
  screenHint: (text: string | null) => void;
  undoButton: HTMLButtonElement;
  clearButton: HTMLButtonElement;
}

export function createDictation(opts: DictationOptions) {
  /** The target last typed into. */
  let last: TextTarget | null = null;
  const fields = new WeakMap<FieldElement, TextTarget>();
  const screens = new WeakMap<object, TextTarget>();

  const render = (): void => {
    const alive = last?.alive() ?? false;
    opts.undoButton.classList.toggle('hidden', !alive);
    opts.clearButton.classList.toggle('hidden', !alive);
    opts.undoButton.disabled = !(alive && last!.canUndo);
  };

  const screenTarget = (): TextTarget | null => {
    const share = opts.share();
    if (!share) return null;
    let target = screens.get(share.key);
    if (!target) {
      const { key, keyboard } = share;
      target = keyboardTarget(
        {
          alive: () => opts.share()?.key === key && keyboard.typeable(),
          type: (text) => keyboard.type(text),
          erase: (count) => keyboard.erase(count),
          clearField: () => keyboard.clearField(),
        },
        'your screen',
      );
      screens.set(share.key, target);
    }
    return target;
  };

  const report = (text: string): void => {
    opts.say(text);
    render();
  };

  const undo = (): void => report(last?.undo() ? `Undone in ${last.label}.` : 'Nothing to undo: the text was changed or clicked since.');
  const clear = (): void => report(last?.clear() ? `Cleared ${last.label}.` : 'There is nothing to clear there.');

  // The caret stays in the field that is dictated into.
  for (const button of [opts.undoButton, opts.clearButton]) button.onmousedown = (ev) => ev.preventDefault();
  opts.undoButton.onclick = undo;
  opts.clearButton.onclick = clear;

  const isScreen = (target: TextTarget | null): boolean => {
    const share = opts.share();
    return share !== null && target !== null && target === screens.get(share.key);
  };

  return {
    undo,
    clear,
    render,
    isScreen,

    /** An aimed typeable own screen goes before a focused field; null when there is neither, and the agent is meant. */
    target(aimedAtOwnScreen: boolean): TextTarget | null {
      const screen = aimedAtOwnScreen ? screenTarget() : null;
      if (screen?.alive()) return screen;
      const field = opts.focused();
      // An empty message box is no target: its words would go to the agent anyway, which is what talking does.
      if (isDictationField(field) && !(field.id === 'ai-request' && field.value === '')) {
        let target = fields.get(field);
        if (!target) {
          const name = field.getAttribute('aria-label') || (field.id === 'ai-request' ? 'the message box' : 'the text field');
          fields.set(field, (target = fieldTarget(field, name)));
        }
        return target;
      }
      return null;
    },

    /** Types what was heard. True, or why it was not typed. */
    type(target: TextTarget, text: string): true | string {
      if (!target.insert(cleanDictation(text))) return `Not typed: ${target.label} cannot be typed in any more. You said: ${text}`;
      last = target;
      return true;
    },

    /** The player clicked or scrolled on their own screen. */
    screenTouched(): void {
      const share = opts.share();
      if (share) screens.get(share.key)?.touched();
      render();
    },

    /** While something is under way the screen it is for says so. */
    show(target: TextTarget | null, state: 'idle' | 'starting' | 'listening' | 'waiting'): void {
      if (isScreen(target) && state !== 'idle') opts.screenHint(state === 'waiting' ? 'Writing down… it will be typed here' : 'Listening… it will be typed here');
      else opts.screenHint(null);
      render();
    },

    /** For the wrist menu; null until something was dictated. */
    menu(): { canUndo: boolean } | null {
      return last?.alive() ? { canUndo: last.canUndo } : null;
    },
  };
}
