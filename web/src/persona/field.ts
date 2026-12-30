/**
 * The one real text field behind the windows' `Field`s: a keyboard types into it on a flat screen, and
 * push-to-talk dictates into it (audio/dictationControl.ts), in VR too.
 *
 * The friend who is shown the window can have the field instead (ui/guest.ts). Then there is no element on
 * the page, so that nothing the owner types or says lands in it, and what the friend does comes in `edit`.
 */
import { cleanDictation, fieldTarget, type FieldElement, type TextTarget } from '../audio/dictation.ts';
import type { FieldEdit } from '../protocol/panel.ts';
import { guestActing } from '../ui/guest.ts';

/** How long after they last did something the owner keeps their field from the friend. */
const OWNER_HOLDS_MS = 10_000;
/** The friend's field is ended when they have done nothing for so long. */
export const GUEST_IDLE_MS = 30_000;

export interface FieldOpenOptions {
  value: string;
  max: number;
  label: string;
  selection?: readonly [number, number];
  onChange: (value: string, selection: readonly [number, number]) => void;
  onSelection?: (selection: readonly [number, number]) => void;
  /** Enter (single-line) or Escape. */
  onDone: () => void;
}

export interface FieldInput {
  /** Starts typing into it. */
  open(options: FieldOpenOptions): void;
  setSelection(start: number, end: number): void;
  clear(): void;
  close(): void;
  /** The owner's element while it is open, for dictation. */
  element(): HTMLTextAreaElement | null;
  /** What the field the friend holds is called; null when they hold none. */
  guestLabel(): string | null;
  /** The owner has one and used it just now. */
  ownerBusy(): boolean;
  /** The friend has one and left it alone. */
  guestIdle(): boolean;
  /** The friend's hand on the field they hold; nothing when they hold none. */
  edit(edit: FieldEdit): void;
}

interface GuestField {
  element: FieldElement;
  target: TextTarget;
  label: string;
  done: () => void;
}

function clampRange(length: number, start: number, end: number): [number, number] {
  const clamp = (n: number): number => Math.min(length, Math.max(0, Math.round(n)));
  const a = clamp(start);
  const b = clamp(end);
  return a <= b ? [a, b] : [b, a];
}

function readSelection(el: HTMLTextAreaElement): [number, number] {
  return clampRange(el.value.length, el.selectionStart ?? el.value.length, el.selectionEnd ?? el.value.length);
}

/** An element's shape with nothing on the page behind it, for the friend's field. */
function guestField(opts: FieldOpenOptions): GuestField {
  const [from, to] = opts.selection ?? [opts.value.length, opts.value.length];
  const [start, end] = clampRange(opts.value.length, from, to);
  const element = {
    value: opts.value,
    selectionStart: start,
    selectionEnd: end,
    maxLength: opts.max,
    isConnected: true,
    disabled: false,
    readOnly: false,
    setSelectionRange(lo: number, hi: number) {
      [element.selectionStart, element.selectionEnd] = clampRange(element.value.length, lo, hi);
    },
    dispatchEvent() {
      opts.onChange(element.value, [element.selectionStart, element.selectionEnd]);
      return true;
    },
  };
  return { element, target: fieldTarget(element, opts.label), label: opts.label, done: opts.onDone };
}

/** Types `text` over the selection as it is, or takes back the character before the caret. */
function key(field: FieldElement, text: string | null): void {
  const value = field.value;
  const end = field.selectionEnd ?? value.length;
  let start = field.selectionStart ?? end;
  // Backspace with nothing selected takes one whole character, a surrogate pair too.
  if (text === null && start === end && start > 0) start -= Array.from(value.slice(0, start)).at(-1)!.length;
  const room = Math.max(0, (field.maxLength ?? Infinity) - (value.length - (end - start)));
  const piece = (text ?? '').slice(0, room);
  field.value = value.slice(0, start) + piece + value.slice(end);
  field.setSelectionRange(start + piece.length, start + piece.length);
  field.dispatchEvent(new Event('input'));
}

export function createFieldInput(parent: HTMLElement = document.body, now: () => number = () => performance.now()): FieldInput {
  let guest: GuestField | null = null;
  /** When whoever holds the field last did something in it. */
  let used = 0;
  let area: HTMLTextAreaElement | null = null;
  let done: (() => void) | null = null;
  let onSel: ((selection: readonly [number, number]) => void) | null = null;
  let lastSel: [number, number] = [0, 0];

  const reportSelection = (): void => {
    if (!area || document.activeElement !== area) return;
    const sel = readSelection(area);
    if (sel[0] === lastSel[0] && sel[1] === lastSel[1]) return;
    lastSel = sel;
    used = now();
    onSel?.(sel);
  };

  const close = (): void => {
    const old = area;
    guest = null;
    area = null;
    done = null;
    onSel = null;
    // The friend's field has nothing on the page to take away.
    if (!old) return;
    document.removeEventListener('selectionchange', reportSelection);
    old.remove();
  };

  return {
    open(opts) {
      close();
      used = now();
      if (guestActing()) {
        guest = guestField(opts);
        return;
      }
      const el = document.createElement('textarea');
      el.id = 'persona-input';
      el.setAttribute('aria-label', opts.label);
      el.maxLength = opts.max;
      el.value = opts.value;
      el.rows = opts.max > 200 ? 6 : 1;
      el.oninput = () => {
        used = now();
        const sel = readSelection(el);
        lastSel = sel;
        opts.onChange(el.value, sel);
      };
      el.onselect = reportSelection;
      el.onkeyup = reportSelection;
      el.onmouseup = reportSelection;
      el.onkeydown = (ev) => {
        if (ev.key === 'Escape' || (ev.key === 'Enter' && !ev.shiftKey && opts.max <= 200)) {
          ev.preventDefault();
          done?.();
        }
        ev.stopPropagation();
      };
      parent.append(el);
      area = el;
      done = opts.onDone;
      onSel = opts.onSelection ?? null;
      const [start, end] = opts.selection ? clampRange(el.value.length, opts.selection[0], opts.selection[1]) : [el.value.length, el.value.length];
      lastSel = [start, end];
      el.focus();
      el.setSelectionRange(start, end);
      document.addEventListener('selectionchange', reportSelection);
    },
    setSelection(start, end) {
      used = now();
      if (guest) return guest.element.setSelectionRange(start, end);
      if (!area) return;
      const [lo, hi] = clampRange(area.value.length, start, end);
      lastSel = [lo, hi];
      area.setSelectionRange(lo, hi);
    },
    clear() {
      used = now();
      if (guest) {
        guest.element.value = '';
        return guest.element.setSelectionRange(0, 0);
      }
      if (!area) return;
      area.value = '';
      lastSel = [0, 0];
      area.setSelectionRange(0, 0);
    },
    close,
    element: () => area,
    guestLabel: () => guest?.label ?? null,
    ownerBusy: () => area !== null && now() - used < OWNER_HOLDS_MS,
    guestIdle: () => guest !== null && now() - used >= GUEST_IDLE_MS,
    edit(edit) {
      if (!guest) return;
      used = now();
      if (edit.kind === 'done') return guest.done();
      if (edit.kind === 'insert') guest.target.insert(cleanDictation(edit.text));
      else if (edit.kind === 'type') key(guest.element, edit.text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' '));
      else if (edit.kind === 'erase') key(guest.element, null);
      else if (edit.kind === 'undo') guest.target.undo();
      else guest.target.clear();
    },
  };
}
