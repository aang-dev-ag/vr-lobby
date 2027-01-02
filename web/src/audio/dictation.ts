/**
 * Dictation: what was said, typed into a text field instead of being sent to an agent. A target is a
 * field of the page or the focused field of a computer whose screen the player shares; the words come
 * from the same push-to-talk as the agent's (agents/talk/agentTalk.ts).
 * Free of the DOM: a field is anything shaped like `<input>`.
 */
import type { Edit, KeyStroke } from '../protocol/keys.ts';
import { sentenceStart } from '../quick/editKeys.ts';

/** Keys pressed into a text field or a computer for the player (quick/). */
export interface Keys {
  /** Why `edit` cannot be done now; null when it can. */
  refuses(edit: Edit): string | null;
  press(edit: Edit): boolean;
  /** What is before the caret, as far as it is known. */
  before(): string;
}

/** Characters of one dictation, at most. */
export const MAX_DICTATION = 1000;

/** One line of plain text: never a line break, which would send what a field holds. */
export function cleanDictation(text: string): string {
  const line = text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  return Array.from(line).slice(0, MAX_DICTATION).join('');
}

/** `text` with the spaces it needs between what is before and after the caret. */
export function spaced(before: string, text: string, after: string, replaced = ''): string {
  const lead =
    before !== '' &&
    (replaced === '' || /^\s/u.test(replaced)) &&
    !/[\s([{"'„“‘/-]$/u.test(before) &&
    !/^[.,;:!?)\]}%]/u.test(text)
      ? ' '
      : '';
  const trail = after !== '' && (replaced === '' || /\s$/u.test(replaced)) && !/^[\s.,;:!?)\]}"'”’]/u.test(after) ? ' ' : '';
  return lead + text + trail;
}

export interface TextTarget {
  /** For the player: "your screen", "the message field". */
  readonly label: string;
  /** False when it is gone or cannot be typed in any more. */
  alive(): boolean;
  /** Puts `text` where the caret is, over what is selected. False when it could not. */
  insert(text: string): boolean;
  /** Takes back the last thing done here. False when there is nothing, or the text was changed since. */
  undo(): boolean;
  /** Empties the field. */
  clear(): boolean;
  readonly canUndo: boolean;
  /** The player clicked or scrolled there: where the caret is now, nobody knows. */
  touched(): void;
  /** Keys can be pressed in it. */
  readonly keys?: Keys;
  /** How often it was pressed again, for what goes to the input used last. */
  readonly presses?: number;
}

export interface FieldElement {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  readonly maxLength?: number;
  readonly isConnected: boolean;
  readonly disabled: boolean;
  readonly readOnly: boolean;
  setSelectionRange(start: number, end: number, direction?: 'forward' | 'backward'): void;
  dispatchEvent(event: Event): boolean;
}

interface FieldStep {
  before: string;
  after: string;
  start: number;
  end: number;
}

const UNDO_STEPS = 20;

export function fieldTarget(field: FieldElement, label: string): TextTarget {
  const steps: FieldStep[] = [];
  const alive = (): boolean => field.isConnected && !field.disabled && !field.readOnly;
  const set = (value: string, start: number, end = start): void => {
    field.value = value;
    try {
      field.setSelectionRange(start, end);
    } catch {
      // Some kinds of input have no selection.
    }
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const change = (value: string, caret: number): void => {
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    steps.push({ before: field.value, after: value, start, end });
    if (steps.length > UNDO_STEPS) steps.shift();
    set(value, caret);
  };
  return {
    label,
    alive,
    get canUndo() {
      return steps.at(-1)?.after === field.value;
    },
    insert(text) {
      if (!alive()) return false;
      const value = field.value;
      const start = field.selectionStart ?? value.length;
      const end = field.selectionEnd ?? start;
      const before = value.slice(0, start);
      const after = value.slice(end);
      const replaced = value.slice(start, end);
      let piece = spaced(before, text, after, replaced);
      const max = field.maxLength ?? -1;
      if (max >= 0) piece = piece.slice(0, Math.max(0, max - before.length - after.length));
      if (!piece) return false;
      change(before + piece + after, before.length + piece.length);
      return true;
    },
    undo() {
      const step = steps.at(-1);
      if (!alive() || !step || step.after !== field.value) return false;
      steps.pop();
      set(step.before, step.start, step.end);
      return true;
    },
    clear() {
      if (!alive() || field.value === '') return false;
      change('', 0);
      return true;
    },
    touched() {},
  };
}

/** A keyboard somewhere else: what is in the field there cannot be read. */
export interface RemoteKeyboard {
  alive(): boolean;
  type(text: string): boolean;
  /** Backspace, `count` times. */
  erase(count: number): boolean;
  /** Selects all of the focused field and deletes it. */
  clearField(): boolean;
  /** One key; missing where no single keys can be pressed. */
  press?(stroke: KeyStroke): boolean;
  /** Why `press` would not work now; null when it would. */
  pressNote?(): string | null;
}

export function keyboardTarget(keyboard: RemoteKeyboard, label: string): TextTarget {
  /** What was typed since the player last clicked there, one piece for each dictation, newest last. */
  let typed: string[] = [];
  const count = (text: string): number => Array.from(text).length;
  /** Backspace `n` times, and what is left of what was typed. */
  const erase = (n: number): boolean => {
    if (!keyboard.alive() || !keyboard.erase(n)) return false;
    for (let left = n; left > 0 && typed.length > 0; ) {
      const chars = Array.from(typed.at(-1)!);
      const gone = Math.min(left, chars.length);
      left -= gone;
      if (gone === chars.length) typed.pop();
      else typed[typed.length - 1] = chars.slice(0, -gone).join('');
    }
    return true;
  };
  const sentence = (): number => {
    const before = typed.join('');
    return count(before.slice(sentenceStart(before)));
  };
  const single = (edit: Edit): boolean => edit !== 'sentence' && edit.key === 'backspace' && !edit.ctrl && !edit.shift;
  const keys: Keys = {
    before: () => typed.join(''),
    refuses(edit) {
      if (!keyboard.alive()) return 'It cannot be typed into now';
      if (edit === 'sentence') return sentence() > 0 ? null : 'Only what you said there since your last click can be taken back';
      // Backspace is older than the other keys: every keyboard has it.
      if (single(edit)) return null;
      return keyboard.press ? (keyboard.pressNote?.() ?? null) : 'Only Backspace can be pressed there';
    },
    press(edit) {
      if (keys.refuses(edit) !== null) return false;
      if (edit === 'sentence') return erase(sentence());
      if (single(edit)) return erase(1);
      if (!keyboard.press!(edit)) return false;
      // The caret may be anywhere now, or the text something else.
      typed = [];
      return true;
    },
  };
  return {
    label,
    keys,
    alive: () => keyboard.alive(),
    get canUndo() {
      return typed.length > 0;
    },
    insert(text) {
      // One dictation after another is kept apart; after a click the caret may be anywhere.
      const piece = spaced(typed.length > 0 ? 'x' : '', text, '');
      if (!keyboard.alive() || !keyboard.type(piece)) return false;
      typed.push(piece);
      if (typed.length > UNDO_STEPS) typed.shift();
      return true;
    },
    undo() {
      const last = typed.at(-1);
      return last !== undefined && erase(count(last));
    },
    clear() {
      if (!keyboard.alive() || !keyboard.clearField()) return false;
      typed = [];
      return true;
    },
    touched() {
      typed = [];
    },
  };
}

const FIELD_TYPES = new Set(['', 'text', 'search', 'url']);

/** Whether dictation may type into `element`: a line or block of text, never a password. */
export function isDictationField(element: unknown): element is FieldElement & HTMLElement {
  const el = element as { tagName?: unknown; type?: unknown; disabled?: unknown; readOnly?: unknown } | null;
  if (!el || el.disabled || el.readOnly) return false;
  if (el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && typeof el.type === 'string' && FIELD_TYPES.has(el.type);
}
