import { describe, expect, it, vi } from 'vitest';
import { cleanDictation, fieldTarget, isDictationField, keyboardTarget, MAX_DICTATION, spaced, type FieldElement } from './dictation.ts';

function field(value = '', caret = value.length, over: Partial<FieldElement> = {}) {
  const el = {
    value,
    selectionStart: caret,
    selectionEnd: caret,
    maxLength: -1,
    isConnected: true,
    disabled: false,
    readOnly: false,
    setSelectionRange(start: number, end: number) {
      el.selectionStart = start;
      el.selectionEnd = end;
    },
    dispatchEvent: vi.fn(() => true),
    ...over,
  };
  return el;
}

describe('cleaning and spacing', () => {
  it('keeps one line, so that nothing presses Enter', () => {
    expect(cleanDictation('  Hello\r\nthere\t you\u2028 ')).toBe('Hello there you');
    expect(Array.from(cleanDictation('😀'.repeat(MAX_DICTATION + 5)))).toHaveLength(MAX_DICTATION);
  });

  it('adds spaces only where they are missing', () => {
    expect(spaced('', 'Hi', '')).toBe('Hi');
    expect(spaced('Say', 'hi', 'now')).toBe(' hi ');
    expect(spaced('Say ', 'hi', ' now')).toBe('hi');
    expect(spaced('Say (', 'hi', ')')).toBe('hi');
    expect(spaced('Say', ', please', '')).toBe(', please');
    expect(spaced('K', 'ae', 'len', 'ay')).toBe('ae');
    expect(spaced('put', 'a blue', ' ball', ' red')).toBe(' a blue');
    expect(spaced('put ', 'a blue', 'ball', 'red ')).toBe('a blue ');
  });
});

describe('a field of the page', () => {
  it('inserts at the caret and replaces the selection, and tells the page', () => {
    const el = field('put red ball', 4);
    el.selectionEnd = 7;
    const target = fieldTarget(el, 'the field');
    expect(target.insert('a blue')).toBe(true);
    expect(el.value).toBe('put a blue ball');
    expect(el.selectionStart).toBe(10);
    expect(el.dispatchEvent).toHaveBeenCalledOnce();
  });

  it('replaces full and partial selections cleanly and restores selection on undo', () => {
    const name = field('New persona', 0);
    name.selectionEnd = name.value.length;
    const nameTarget = fieldTarget(name, 'name');
    expect(nameTarget.insert('Scout')).toBe(true);
    expect(name.value).toBe('Scout');
    expect(nameTarget.undo()).toBe(true);
    expect(name.value).toBe('New persona');
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, 11]);

    const mid = field('Kaylen', 1);
    mid.selectionEnd = 3;
    const midTarget = fieldTarget(mid, 'name');
    expect(midTarget.insert('ae')).toBe(true);
    expect(mid.value).toBe('Kaelen');
    expect(midTarget.undo()).toBe(true);
    expect(mid.value).toBe('Kaylen');
    expect([mid.selectionStart, mid.selectionEnd]).toEqual([1, 3]);

    const start = field('Kaylen', 0);
    start.selectionEnd = 3;
    expect(fieldTarget(start, 'name').insert('Kae')).toBe(true);
    expect(start.value).toBe('Kaelen');

    const end = field('Kaylen', 3);
    end.selectionEnd = 6;
    expect(fieldTarget(end, 'name').insert('lin')).toBe(true);
    expect(end.value).toBe('Kaylin');

    const withSpace = field('put red ball', 4);
    withSpace.selectionEnd = 8;
    expect(fieldTarget(withSpace, 'notes').insert('a blue')).toBe(true);
    expect(withSpace.value).toBe('put a blue ball');
  });

  it('undoes dictation and clearing, newest first', () => {
    const el = field('one');
    const target = fieldTarget(el, 'the field');
    target.insert('two');
    target.clear();
    expect(el.value).toBe('');
    expect(target.undo()).toBe(true);
    expect(el.value).toBe('one two');
    expect(target.undo()).toBe(true);
    expect(el.value).toBe('one');
    expect(target.undo()).toBe(false);
  });

  it('does not undo over what was typed since', () => {
    const el = field();
    const target = fieldTarget(el, 'the field');
    target.insert('hello');
    el.value = 'hello!';
    expect(target.canUndo).toBe(false);
    expect(target.undo()).toBe(false);
    expect(el.value).toBe('hello!');
  });

  it('keeps to the length the field takes', () => {
    const el = field('ab', 2, { maxLength: 5 });
    fieldTarget(el, 'the field').insert('cdefg');
    expect(el.value).toBe('ab cd');
  });

  it('does nothing when the field is gone', () => {
    const el = field('a', 1, { isConnected: false });
    expect(fieldTarget(el, 'the field').insert('b')).toBe(false);
    expect(el.value).toBe('a');
  });

  it('is never a password, a number or a locked field', () => {
    expect(isDictationField({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isDictationField({ tagName: 'TEXTAREA' })).toBe(true);
    for (const type of ['password', 'number', 'checkbox', 'range']) expect(isDictationField({ tagName: 'INPUT', type })).toBe(false);
    expect(isDictationField({ tagName: 'INPUT', type: 'text', readOnly: true })).toBe(false);
    expect(isDictationField({ tagName: 'BUTTON' })).toBe(false);
    expect(isDictationField(null)).toBe(false);
  });
});

describe('a keyboard of another computer', () => {
  function setup() {
    const keyboard = { alive: vi.fn(() => true), type: vi.fn(() => true), erase: vi.fn(() => true), clearField: vi.fn(() => true) };
    return { keyboard, target: keyboardTarget(keyboard, 'your screen') };
  }

  it('keeps dictations apart, and takes them back by their length', () => {
    const { keyboard, target } = setup();
    target.insert('Hello.');
    target.insert('Žluť 😀');
    expect(keyboard.type).toHaveBeenNthCalledWith(1, 'Hello.');
    expect(keyboard.type).toHaveBeenNthCalledWith(2, ' Žluť 😀');
    target.undo();
    expect(keyboard.erase).toHaveBeenLastCalledWith(7);
    target.undo();
    expect(keyboard.erase).toHaveBeenLastCalledWith(6);
    expect(target.undo()).toBe(false);
  });

  it('forgets what it could take back once the player clicks there', () => {
    const { keyboard, target } = setup();
    target.insert('one');
    target.touched();
    expect(target.canUndo).toBe(false);
    target.insert('two');
    expect(keyboard.type).toHaveBeenLastCalledWith('two');
  });

  it('records nothing it could not type', () => {
    const { keyboard, target } = setup();
    keyboard.type.mockReturnValue(false);
    expect(target.insert('one')).toBe(false);
    expect(target.canUndo).toBe(false);
    keyboard.alive.mockReturnValue(false);
    expect(target.clear()).toBe(false);
    expect(keyboard.clearField).not.toHaveBeenCalled();
  });
});
