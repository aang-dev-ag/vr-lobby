/**
 * The one real text field behind the windows' `Field`s: a keyboard types into it on a flat screen, and
 * push-to-talk dictates into it (audio/dictationControl.ts), in VR too.
 */
export interface FieldInput {
  /** Starts typing into it. `onDone`: Enter, or the player left it. */
  open(value: string, max: number, label: string, onChange: (value: string) => void, onDone: () => void): void;
  close(): void;
  /** The element while it is open, for dictation. */
  element(): HTMLTextAreaElement | null;
}

export function createFieldInput(parent: HTMLElement = document.body): FieldInput {
  let area: HTMLTextAreaElement | null = null;
  let done: (() => void) | null = null;

  const close = (): void => {
    const old = area;
    area = null;
    done = null;
    old?.remove();
  };

  return {
    open(value, max, label, onChange, onDone) {
      close();
      const el = document.createElement('textarea');
      el.id = 'persona-input';
      el.setAttribute('aria-label', label);
      el.maxLength = max;
      el.value = value;
      el.rows = max > 200 ? 6 : 1;
      el.oninput = () => onChange(el.value);
      el.onkeydown = (ev) => {
        if (ev.key === 'Escape' || (ev.key === 'Enter' && !ev.shiftKey && max <= 200)) {
          ev.preventDefault();
          done?.();
        }
        ev.stopPropagation();
      };
      parent.append(el);
      area = el;
      done = onDone;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    },
    close,
    element: () => area,
  };
}
