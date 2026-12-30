/**
 * Where a push-to-talk goes when it is not for the agent: the field of the page that has the caret, or
 * the shared screen that is aimed at (audio/dictation.ts). Holds what Undo, Clear, and the wrist menu's
 * dictation history clipboard work on.
 */
import type { ClipboardMenu } from '../xr/menu/types.ts';
import { cleanDictation, fieldTarget, isDictationField, keyboardTarget, type FieldElement, type RemoteKeyboard, type TextTarget } from './dictation.ts';
import { createDictationHistory } from './dictationHistory.ts';

export interface SharedKeyboard {
  typeable(): boolean;
  type(text: string): boolean;
  erase(count: number): boolean;
  clearField(): boolean;
  press?: RemoteKeyboard['press'];
  pressNote?: RemoteKeyboard['pressNote'];
}

export interface ShareEntry {
  key: object;
  label?: string;
  keyboard: SharedKeyboard;
  prepare?: () => void;
}

export interface DictationOptions {
  /** The field that has the caret; null in VR, where the page cannot be seen. */
  focused: () => unknown;
  /** The screen this player shares and can type on; `key` tells one share from the next. */
  share: () => ShareEntry | null;
  /** Optional fallback/multi-screen paste target finder; defaults to `share()`. */
  pasteShare?: () => { target: ShareEntry | null; note: string };
  /** The field of the friend's shared panel that the player holds, if any. */
  remote?: () => TextTarget | null;
  /** Optional persistence for dictation history. */
  history?: { read: () => string; store: (value: string) => void; now?: () => Date };
  /** Optional browser clipboard fallback when no VR field or typeable screen is ready. */
  copy?: (text: string) => Promise<boolean> | boolean;
  /** The player clicked or scrolled on their own screen. */
  onScreenTouched?: () => void;
  /** Words for the player. */
  say: (text: string) => void;
  /** A line on the shared screen about what is coming; null puts its usual one back. */
  screenHint: (text: string | null) => void;
  undoButton: HTMLButtonElement;
  clearButton: HTMLButtonElement;
}

const DEFAULT_NOTE = 'Click a text field or open a controllable screen';

export function createDictation(opts: DictationOptions) {
  /** The target last typed into. */
  let last: TextTarget | null = null;
  const fields = new WeakMap<FieldElement, TextTarget>();
  const screens = new WeakMap<object, TextTarget>();
  const history = createDictationHistory(
    opts.history?.read() ?? '',
    opts.history?.store ?? (() => {}),
    opts.history?.now,
  );

  const render = (): void => {
    const alive = last?.alive() ?? false;
    opts.undoButton.classList.toggle('hidden', !alive);
    opts.clearButton.classList.toggle('hidden', !alive);
    opts.undoButton.disabled = !(alive && last!.canUndo);
  };

  const screenTargetOf = (share: ShareEntry | null): TextTarget | null => {
    if (!share) return null;
    let target = screens.get(share.key);
    if (!target) {
      const { key, keyboard, label } = share;
      target = keyboardTarget(
        {
          alive: () => opts.share()?.key === key && keyboard.typeable(),
          type: (text) => keyboard.type(text),
          erase: (count) => keyboard.erase(count),
          clearField: () => keyboard.clearField(),
          ...(keyboard.press ? { press: (stroke) => keyboard.press!(stroke) } : {}),
          pressNote: () => keyboard.pressNote?.() ?? null,
        },
        label || 'your screen',
      );
      screens.set(share.key, target);
    }
    return target;
  };

  const fieldTargetFor = (field: unknown, allowEmptyAiRequest: boolean): TextTarget | null => {
    if (!isDictationField(field)) return null;
    if (!allowEmptyAiRequest && field.id === 'ai-request' && field.value === '') return null;
    let target = fields.get(field);
    if (!target) {
      const name = field.getAttribute('aria-label') || (field.id === 'ai-request' ? 'the message box' : 'the text field');
      fields.set(field, (target = fieldTarget(field, name)));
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

  const resolvePasteShare = (): { target: ShareEntry | null; note: string } => {
    const res = opts.pasteShare ? opts.pasteShare() : { target: opts.share(), note: '' };
    const usable = res.target && (opts.pasteShare ? true : res.target.keyboard.typeable());
    return usable ? res : { target: null, note: res.note || DEFAULT_NOTE };
  };

  const pasteInfo = (): { target: string | null; note: string } => {
    const field = opts.remote?.() ?? fieldTargetFor(opts.focused(), true);
    if (field?.alive()) return { target: field.label, note: '' };
    const res = resolvePasteShare();
    if (res.target) return { target: res.target.label || 'your screen', note: '' };
    return { target: null, note: res.note };
  };

  const paste = (text: string): boolean => {
    const cleaned = cleanDictation(text);
    if (!cleaned) return false;
    const field = opts.remote?.() ?? fieldTargetFor(opts.focused(), true);
    if (field?.alive()) {
      if (field.insert(cleaned)) {
        last = field;
        report(`Pasted into ${field.label}.`);
        return true;
      }
      report(`Not pasted: ${field.label} cannot be typed in any more.`);
      return false;
    }
    const res = resolvePasteShare();
    if (res.target) {
      res.target.prepare?.();
      const target = screenTargetOf(res.target);
      if (target?.alive() && target.insert(cleaned)) {
        last = target;
        report(`Pasted into ${target.label}.`);
        return true;
      }
      if (target) {
        report(`Not pasted: ${target.label} cannot be typed in any more.`);
        return false;
      }
    }
    const note = res.note || DEFAULT_NOTE;
    if (opts.copy) {
      void Promise.resolve(opts.copy(cleaned)).then(
        (copied) => report(copied ? `Copied to clipboard. ${note}.` : `Nothing ready to paste into: ${note}.`),
        () => report(`Nothing ready to paste into: ${note}.`),
      );
    } else {
      report(`Nothing ready to paste into: ${note}.`);
    }
    return false;
  };

  return {
    undo,
    clear,
    render,
    isScreen,
    paste,
    /** A shared screen as what is typed into; it must be the one `share` names when it is used. */
    screenTarget: (share: ShareEntry): TextTarget | null => screenTargetOf(share),
    pasteInfo,

    /** An aimed typeable own screen goes before a focused field; null when there is neither, and the agent is meant. */
    target(aimedAtOwnScreen: boolean): TextTarget | null {
      const screen = aimedAtOwnScreen ? screenTargetOf(opts.share()) : null;
      if (screen?.alive()) return screen;
      const remote = opts.remote?.();
      if (remote) return remote;
      // An empty message box is no target: its words would go to the agent anyway, which is what talking does.
      return fieldTargetFor(opts.focused(), false);
    },

    /** Types what was heard and records it in history. True, or why it was not typed. */
    type(target: TextTarget, text: string): true | string {
      const ok = target.insert(cleanDictation(text));
      history.record(text, ok ? target.label : 'not typed');
      if (!ok) return `Not typed: ${target.label} cannot be typed in any more. You said: ${text}`;
      last = target;
      return true;
    },

    /** Records any dictated utterance (for example one sent to an agent) in history. */
    record(text: string, where: string): void {
      history.record(text, where);
    },

    /** Pastes a saved history entry without duplicating it in history. */
    pasteEntry(id: string): boolean {
      const entry = history.find(id);
      return entry ? paste(entry.text) : false;
    },

    deleteEntry(id: string): void {
      history.remove(id);
    },

    clearHistory(): void {
      history.clear();
      report('Cleared dictation history.');
    },

    /** The player clicked or scrolled on their own screen. */
    screenTouched(): void {
      opts.onScreenTouched?.();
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

    /** State for the wrist menu's Clipboard page. */
    clipboard(): ClipboardMenu {
      return { ...pasteInfo(), items: history.entries() };
    },
  };
}
