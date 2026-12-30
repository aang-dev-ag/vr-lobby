/**
 * What the keys of the quick actions do to a text that can be read: a field of the room's windows. A shared
 * computer presses them itself. Free of the DOM.
 */
import type { KeyStroke } from '../protocol/keys.ts';

export interface EditState {
  value: string;
  start: number;
  end: number;
  /** The selection was made leftwards: its start is the end that moves. */
  backward?: boolean;
}

/** Where the last sentence of `before` begins, with the space in front of it. */
export function sentenceStart(before: string): number {
  // What ends the sentence that is taken away is part of it.
  const body = before.replace(/[\s.!?…"'”’)\]]+$/u, '');
  let from = 0;
  for (const match of body.matchAll(/[.!?…]+["'”’)\]]*(?=\s)|\n/gu)) from = match.index + match[0].length;
  return from;
}

/** One character back from `at`, a surrogate pair whole. */
const charBack = (value: string, at: number): number => at - (Array.from(value.slice(Math.max(0, at - 2), at)).at(-1)?.length ?? 0);
const charForward = (value: string, at: number): number => at + (Array.from(value.slice(at, at + 2))[0]?.length ?? 0);
const wordBack = (value: string, at: number): number => at - (/(?:[\p{L}\p{N}_'’]+|[^\p{L}\p{N}_'’\s]+)?\s*$/u.exec(value.slice(0, at))?.[0].length ?? 0);
const wordForward = (value: string, at: number): number => at + (/^\s*(?:[\p{L}\p{N}_'’]+|[^\p{L}\p{N}_'’\s]+)?/u.exec(value.slice(at))?.[0].length ?? 0);
const lineStart = (value: string, at: number): number => (at === 0 ? 0 : value.lastIndexOf('\n', at - 1) + 1);
const lineEnd = (value: string, at: number): number => {
  const next = value.indexOf('\n', at);
  return next < 0 ? value.length : next;
};

/** Where the caret goes for a key that moves it; null for any other. */
function moved(value: string, at: number, { key, ctrl }: KeyStroke): number | null {
  switch (key) {
    case 'left':
      return ctrl ? wordBack(value, at) : charBack(value, at);
    case 'right':
      return ctrl ? wordForward(value, at) : charForward(value, at);
    case 'home':
      return ctrl ? 0 : lineStart(value, at);
    case 'end':
      return ctrl ? value.length : lineEnd(value, at);
    case 'up': {
      const here = lineStart(value, at);
      if (here === 0) return 0;
      const above = lineStart(value, here - 1);
      return Math.min(above + (at - here), here - 1);
    }
    case 'down': {
      const next = lineEnd(value, at) + 1;
      if (next > value.length) return value.length;
      return Math.min(next + (at - lineStart(value, at)), lineEnd(value, next));
    }
    default:
      return null;
  }
}

/** `text` in place of `from`..`to`, cut to what still fits in `max`. */
export function replaced(state: EditState, from: number, to: number, text: string, max = Infinity): EditState {
  const piece = text.slice(0, Math.max(0, max - (state.value.length - (to - from))));
  const at = from + piece.length;
  return { value: state.value.slice(0, from) + piece + state.value.slice(to), start: at, end: at };
}

/**
 * What `stroke` leaves of the text. Keys that mean nothing to a text, Enter and Escape among them, leave it
 * as it is; the clipboard and undo are the field's own.
 */
export function pressOnText(state: EditState, stroke: KeyStroke): EditState {
  const { value, start, end, backward = false } = state;
  const { key, ctrl = false, shift = false } = stroke;
  if (key === 'a' && ctrl) return { value, start: 0, end: value.length };
  if (key === 'backspace' || key === 'delete') {
    if (start !== end) return replaced(state, start, end, '');
    if (key === 'backspace') return replaced(state, ctrl ? wordBack(value, start) : charBack(value, start), start, '');
    return replaced(state, start, ctrl ? wordForward(value, start) : charForward(value, start), '');
  }
  const focus = backward ? start : end;
  // Without Shift, an arrow only collapses a selection to the side it points to.
  if (!shift && start !== end && (key === 'left' || key === 'right')) {
    const at = key === 'left' ? start : end;
    return { value, start: at, end: at };
  }
  const to = moved(value, focus, stroke);
  if (to === null) return state;
  if (!shift) return { value, start: to, end: to };
  const anchor = backward ? end : start;
  return { value, start: Math.min(anchor, to), end: Math.max(anchor, to), backward: to < anchor };
}

const STEPS = 100;

/** Undo and redo of one field, told of every change to it, however it was made. */
export function createEditHistory(initial: EditState) {
  let now = initial;
  const past: EditState[] = [];
  let future: EditState[] = [];
  const step = (from: EditState[], to: EditState[]): EditState | null => {
    const state = from.pop();
    if (!state) return null;
    to.push(now);
    return (now = state);
  };
  return {
    record(state: EditState): void {
      if (state.value !== now.value) {
        past.push(now);
        if (past.length > STEPS) past.shift();
        future = [];
      }
      now = state;
    },
    undo: (): EditState | null => step(past, future),
    redo: (): EditState | null => step(future, past),
    get canUndo(): boolean {
      return past.length > 0;
    },
    get canRedo(): boolean {
      return future.length > 0;
    },
  };
}

/** What was cut or copied in the room. The browser's clipboard cannot be read from VR, so it is kept here. */
let clipboard = '';
export const roomClipboard = {
  read: (): string => clipboard,
  write(text: string): void {
    clipboard = text;
    // The computer's clipboard gets it too where the browser allows that.
    void globalThis.navigator?.clipboard?.writeText(text).catch(() => {});
  },
};
