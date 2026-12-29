/**
 * The one real text field behind the windows' `Field`s: a keyboard types into it on a flat screen, and
 * push-to-talk dictates into it (audio/dictationControl.ts), in VR too.
 */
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
  /** The element while it is open, for dictation. */
  element(): HTMLTextAreaElement | null;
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

export function createFieldInput(parent: HTMLElement = document.body): FieldInput {
  let area: HTMLTextAreaElement | null = null;
  let done: (() => void) | null = null;
  let onSel: ((selection: readonly [number, number]) => void) | null = null;
  let lastSel: [number, number] = [0, 0];

  const reportSelection = (): void => {
    if (!area || document.activeElement !== area) return;
    const sel = readSelection(area);
    if (sel[0] === lastSel[0] && sel[1] === lastSel[1]) return;
    lastSel = sel;
    onSel?.(sel);
  };

  const close = (): void => {
    const old = area;
    area = null;
    done = null;
    onSel = null;
    document.removeEventListener('selectionchange', reportSelection);
    old?.remove();
  };

  return {
    open(opts) {
      close();
      const el = document.createElement('textarea');
      el.id = 'persona-input';
      el.setAttribute('aria-label', opts.label);
      el.maxLength = opts.max;
      el.value = opts.value;
      el.rows = opts.max > 200 ? 6 : 1;
      el.oninput = () => {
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
      if (!area) return;
      const [lo, hi] = clampRange(area.value.length, start, end);
      lastSel = [lo, hi];
      area.setSelectionRange(lo, hi);
    },
    clear() {
      if (!area) return;
      area.value = '';
      lastSel = [0, 0];
      area.setSelectionRange(0, 0);
    },
    close,
    element: () => area,
  };
}
