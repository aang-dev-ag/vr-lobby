import { describe, expect, it, vi } from 'vitest';
import { createDictation } from './dictationControl.ts';

const button = () => ({ classList: { toggle: vi.fn() }, disabled: false }) as unknown as HTMLButtonElement;

function setup() {
  const keyboard = { typeable: vi.fn(() => true), type: vi.fn(() => true), erase: vi.fn(() => true), clearField: vi.fn(() => true) };
  const state = { focused: null as unknown, share: { key: {}, keyboard } };
  const opts = {
    focused: () => state.focused,
    share: () => state.share,
    say: vi.fn(),
    screenHint: vi.fn(),
    undoButton: button(),
    clearButton: button(),
  };
  return { state, keyboard, opts, dictation: createDictation(opts) };
}

const field = () => ({
  tagName: 'TEXTAREA',
  id: 'notes',
  value: '',
  selectionStart: 0,
  selectionEnd: 0,
  isConnected: true,
  disabled: false,
  readOnly: false,
  getAttribute: () => null,
  setSelectionRange: () => {},
  dispatchEvent: () => true,
});

describe('where a push-to-talk goes', () => {
  it('to an aimed typeable screen first, then to a focused field, else to the agent', () => {
    const { state, dictation, keyboard } = setup();
    expect(dictation.target(false)).toBeNull();
    expect(dictation.isScreen(null)).toBe(false);
    const screen = dictation.target(true);
    expect(screen?.label).toBe('your screen');
    expect(dictation.isScreen(screen)).toBe(true);
    state.focused = field();
    expect(dictation.target(true)?.label).toBe('your screen');
    const focused = dictation.target(false);
    expect(focused?.label).toBe('the text field');
    expect(dictation.isScreen(focused)).toBe(false);
    keyboard.typeable.mockReturnValue(false);
    expect(dictation.target(true)?.label).toBe('the text field');
    state.focused = null;
    expect(dictation.target(true)).toBeNull();
  });

  it('leaves the empty message box to the agent, which keeps the caret after a typed request', () => {
    const { state, dictation } = setup();
    state.focused = { ...field(), id: 'ai-request' };
    expect(dictation.target(false)).toBeNull();
    state.focused = { ...field(), id: 'ai-request', value: 'and then' };
    expect(dictation.target(false)?.label).toBe('the message box');
  });

  it('types a cleaned line, then offers Undo and Clear on it', () => {
    const { dictation, keyboard, opts } = setup();
    expect(dictation.menu()).toBeNull();
    expect(dictation.type(dictation.target(true)!, ' hello\nthere ')).toBe(true);
    expect(keyboard.type).toHaveBeenCalledWith('hello there');
    expect(dictation.menu()).toEqual({ canUndo: true });
    dictation.undo();
    expect(keyboard.erase).toHaveBeenCalledWith(11);
    expect(opts.say).toHaveBeenLastCalledWith('Undone in your screen.');
    dictation.clear();
    expect(keyboard.clearField).toHaveBeenCalledOnce();
  });

  it('does not type into a share that has ended', () => {
    const { state, dictation, keyboard } = setup();
    const target = dictation.target(true)!;
    state.share = { key: {}, keyboard };
    expect(dictation.type(target, 'late')).toMatch(/^Not typed/);
    expect(keyboard.type).not.toHaveBeenCalled();
  });

  it('cannot undo after a click on the screen', () => {
    const { dictation } = setup();
    dictation.type(dictation.target(true)!, 'one');
    dictation.screenTouched();
    expect(dictation.menu()).toEqual({ canUndo: false });
  });
});
