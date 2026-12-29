import { describe, expect, it, vi } from 'vitest';
import { createDictation, type DictationOptions } from './dictationControl.ts';

const button = () => ({ classList: { toggle: vi.fn() }, disabled: false }) as unknown as HTMLButtonElement;

function setup(extra: Partial<DictationOptions> = {}) {
  const keyboard = { typeable: vi.fn(() => true), type: vi.fn(() => true), erase: vi.fn(() => true), clearField: vi.fn(() => true) };
  const state = { focused: null as unknown, share: { key: {}, keyboard } as DictationOptions['share'] extends () => infer R ? R : never };
  const opts: DictationOptions = {
    focused: () => state.focused,
    share: () => state.share,
    say: vi.fn(),
    screenHint: vi.fn(),
    undoButton: button(),
    clearButton: button(),
    ...extra,
  };
  return { state, keyboard, opts, dictation: createDictation(opts) };
}

const field = (value = '', over: Record<string, unknown> = {}) => {
  const el = {
    tagName: 'TEXTAREA',
    id: 'notes',
    value,
    selectionStart: value.length,
    selectionEnd: value.length,
    isConnected: true,
    disabled: false,
    readOnly: false,
    getAttribute: () => null as string | null,
    setSelectionRange(start: number, end: number) {
      el.selectionStart = start;
      el.selectionEnd = end;
    },
    dispatchEvent: vi.fn(() => true),
    ...over,
  };
  return el;
};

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

describe('dictation history clipboard and paste', () => {
  it('pastes into a focused panel field (replacing selection and spacing) and into an empty message box', () => {
    const { state, dictation, opts } = setup();
    const notes = field('put red ball', { selectionStart: 4, selectionEnd: 7, getAttribute: () => 'persona instructions' });
    state.focused = notes;
    expect(dictation.clipboard().target).toBe('persona instructions');
    expect(dictation.paste('blue')).toBe(true);
    expect(notes.value).toBe('put blue ball');
    expect(opts.say).toHaveBeenLastCalledWith('Pasted into persona instructions.');
    expect(dictation.menu()).toEqual({ canUndo: true });

    const aiBox = field('', { id: 'ai-request' });
    state.focused = aiBox;
    expect(dictation.target(false)).toBeNull();
    expect(dictation.clipboard().target).toBe('the message box');
    expect(dictation.paste('check status')).toBe(true);
    expect(aiBox.value).toBe('check status');
  });

  it('pastes into an open shared screen without aiming, with Undo/Clear, and prefers an active field first', () => {
    const { state, dictation, keyboard } = setup();
    expect(dictation.clipboard().target).toBe('your screen');
    expect(dictation.paste('hello world')).toBe(true);
    expect(keyboard.type).toHaveBeenCalledWith('hello world');
    expect(dictation.menu()).toEqual({ canUndo: true });
    dictation.undo();
    expect(keyboard.erase).toHaveBeenCalledWith(11);
    dictation.clear();
    expect(keyboard.clearField).toHaveBeenCalledOnce();

    const active = field('', { id: 'persona-input', getAttribute: () => "the persona's name" });
    state.focused = active;
    expect(dictation.clipboard().target).toBe("the persona's name");
    expect(dictation.paste('Scout')).toBe(true);
    expect(active.value).toBe('Scout');
    expect(keyboard.type).toHaveBeenCalledTimes(1);

    state.focused = null;
    expect(dictation.clipboard().target).toBe('your screen');
    expect(dictation.paste('back to screen')).toBe(true);
    expect(keyboard.type).toHaveBeenLastCalledWith('back to screen');
  });

  it('uses pasteShare fallback and calls prepare only on actual paste, never on clipboard polling', () => {
    const secondKey = {};
    const secondKb = { typeable: vi.fn(() => true), type: vi.fn(() => true), erase: vi.fn(() => true), clearField: vi.fn(() => true) };
    const prepare = vi.fn(() => {
      state.share = { key: secondKey, label: 'Work PC', keyboard: secondKb };
    });
    const { state, dictation } = setup({
      pasteShare: () => ({ target: { key: secondKey, label: 'Work PC', keyboard: secondKb, prepare }, note: '' }),
    });
    const view = dictation.clipboard();
    expect(view.target).toBe('Work PC');
    expect(prepare).not.toHaveBeenCalled();

    expect(dictation.paste('ship it')).toBe(true);
    expect(prepare).toHaveBeenCalledOnce();
    expect(secondKb.type).toHaveBeenCalledWith('ship it');
    expect(dictation.menu()).toEqual({ canUndo: true });
    dictation.undo();
    expect(secondKb.erase).toHaveBeenCalledWith(7);
  });

  it('records successful and failed dictations plus agent utterances without duplicating on pasteEntry', () => {
    let saved = '';
    const { state, dictation, keyboard } = setup({
      history: { read: () => saved, store: (v) => (saved = v), now: () => new Date(2026, 11, 29, 10, 15) },
    });
    const target = dictation.target(true)!;
    expect(dictation.type(target, 'first note')).toBe(true);
    keyboard.type.mockReturnValue(false);
    expect(dictation.type(target, 'failed note')).toMatch(/^Not typed/);
    dictation.record('build a tower', 'Builder');

    expect(dictation.clipboard().items.map((e) => [e.text, e.where, e.at])).toEqual([
      ['build a tower', 'Builder', '10:15'],
      ['failed note', 'not typed', '10:15'],
      ['first note', 'your screen', '10:15'],
    ]);

    const id = dictation.clipboard().items[2]!.id;
    keyboard.type.mockReturnValue(true);
    state.focused = field('');
    expect(dictation.pasteEntry(id)).toBe(true);
    expect(dictation.clipboard().items).toHaveLength(3);

    dictation.deleteEntry(id);
    expect(dictation.clipboard().items).toHaveLength(2);

    dictation.clearHistory();
    expect(dictation.clipboard().items).toEqual([]);
    expect(saved).toBe('[]');
  });

  it('falls back to copy when no target is ready, handling both false and rejected promises', async () => {
    const copy = vi.fn(() => Promise.resolve(true));
    const { state, dictation, opts } = setup({ copy });
    state.share = null;
    expect(dictation.clipboard()).toMatchObject({ target: null });
    expect(dictation.paste('remember this')).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(copy).toHaveBeenCalledWith('remember this');
    expect(opts.say).toHaveBeenLastCalledWith('Copied to clipboard. Click a text field or open a controllable screen.');

    copy.mockRejectedValueOnce(new Error('denied'));
    expect(dictation.paste('denied case')).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(opts.say).toHaveBeenLastCalledWith('Nothing ready to paste into: Click a text field or open a controllable screen.');
  });
});
