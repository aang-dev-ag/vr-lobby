import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fieldTarget, keyboardTarget, type FieldElement, type Keys, type RemoteKeyboard, type TextTarget } from '../audio/dictation.ts';
import { createFieldInput, fieldKeys } from '../persona/field.ts';
import type { KeyStroke } from '../protocol/keys.ts';
import { isControlMessage } from '../protocol/controlMessages.ts';
import { createEditHistory, pressOnText, sentenceStart, type EditState } from './editKeys.ts';
import { createQuickKeys, type QuickSources } from './quickKeys.ts';

const at = (value: string, start = value.length, end = start): EditState => ({ value, start, end });
const press = (state: EditState, key: KeyStroke['key'], more: Omit<KeyStroke, 'key'> = {}): EditState => pressOnText(state, { key, ...more });

describe('the last sentence', () => {
  const cases: Array<[string, string]> = [
    ['One. Two is here.', 'One.'],
    ['One. Two is here. ', 'One.'],
    ['One! Two without an end', 'One!'],
    ['Only one sentence.', ''],
    ['Version 3.5 is out. Use it', 'Version 3.5 is out.'],
    ['First line\nsecond line', 'First line\n'],
    ['He said "go." Then left.', 'He said "go."'],
    ['', ''],
  ];
  it.each(cases)('of %j leaves %j', (before, left) => {
    expect(before.slice(0, sentenceStart(before))).toBe(left);
  });
});

describe('keys on a readable text', () => {
  it('takes a whole character or word back and forward', () => {
    expect(press(at('hi 👋'), 'backspace').value).toBe('hi ');
    expect(press(at('👋 hi', 0), 'delete').value).toBe(' hi');
    expect(press(at('one two  '), 'backspace', { ctrl: true }).value).toBe('one ');
    expect(press(at('one two', 0), 'delete', { ctrl: true }).value).toBe(' two');
    expect(press(at('one two', 0, 4), 'backspace')).toEqual(at('two', 0));
  });

  it('moves the caret by lines and grows a selection both ways', () => {
    const text = 'abc\ndefgh';
    expect(press(at(text, 6), 'home').start).toBe(4);
    expect(press(at(text, 6), 'up').start).toBe(2);
    expect(press(at(text, 2), 'down').start).toBe(6);
    let state = press(at(text, 6), 'left', { shift: true });
    expect([state.start, state.end, state.backward]).toEqual([5, 6, true]);
    state = press(state, 'right', { shift: true });
    expect([state.start, state.end]).toEqual([6, 6]);
    expect(press(at(text, 4, 7), 'right')).toEqual(at(text, 7));
    expect(press(at(text), 'a', { ctrl: true })).toMatchObject({ start: 0, end: text.length });
  });

  it('keeps undo and redo of what changed the text, not of the caret', () => {
    const history = createEditHistory(at(''));
    history.record(at('a'));
    history.record(at('a', 0));
    history.record(at('ab'));
    expect(history.undo()).toEqual(at('a', 0));
    expect(history.redo()).toEqual(at('ab'));
    history.undo();
    history.record(at('ac'));
    expect(history.canRedo).toBe(false);
  });
});

/** As much of a `<textarea>` as the field uses; tests run without a page. */
function fakeTextarea() {
  const el = {
    tagName: 'TEXTAREA',
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: 'forward',
    maxLength: -1,
    isConnected: true,
    oninput: null as null | (() => void),
    setSelectionRange(start: number, end: number, direction = 'forward') {
      Object.assign(el, { selectionStart: start, selectionEnd: end, selectionDirection: direction });
    },
    dispatchEvent: () => (el.oninput?.(), true),
    setAttribute: () => {},
    focus: () => {},
    remove: () => {},
  };
  return el;
}

describe('a field of the room', () => {
  beforeAll(() => {
    vi.stubGlobal('document', { createElement: fakeTextarea, addEventListener: () => {}, removeEventListener: () => {}, activeElement: null });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  const open = (value: string, max = 2000) => {
    const changes: string[] = [];
    const done = vi.fn();
    const field = createFieldInput({ append: () => {} } as unknown as HTMLElement);
    field.open({ value, max, label: 'Purpose', onChange: (v) => changes.push(v), onDone: done });
    return { field, keys: fieldKeys(field.element())!, changes, done };
  };

  it('takes away sentences, selects, copies, pastes and undoes', () => {
    const { keys, changes, field } = open('Keep this. Drop this.');
    expect(keys.press('sentence')).toBe(true);
    expect(field.element()!.value).toBe('Keep this.');
    keys.press({ key: 'a', ctrl: true });
    expect(keys.press({ key: 'x', ctrl: true })).toBe(true);
    expect(field.element()!.value).toBe('');
    keys.press({ key: 'v', ctrl: true });
    keys.press({ key: 'v', ctrl: true });
    expect(field.element()!.value).toBe('Keep this.Keep this.');
    keys.press({ key: 'z', ctrl: true });
    expect(field.element()!.value).toBe('Keep this.');
    keys.press({ key: 'y', ctrl: true });
    expect(changes.at(-1)).toBe('Keep this.Keep this.');
    field.close();
  });

  it('finishes a one-line field with Enter and breaks the line in a long one', () => {
    const one = open('Ada', 40);
    expect(one.keys.refuses({ key: 'enter', shift: true })).not.toBeNull();
    one.keys.press({ key: 'enter' });
    expect(one.done).toHaveBeenCalledOnce();
    one.field.close();
    const long = open('Line');
    long.keys.press({ key: 'enter' });
    expect(long.field.element()!.value).toBe('Line\n');
    expect(long.done).not.toHaveBeenCalled();
    long.field.close();
    expect(fieldKeys(long.field.element())).toBeNull();
  });
});

describe('a shared screen', () => {
  const screen = (more: Partial<RemoteKeyboard> = {}) => {
    const sent: unknown[] = [];
    const keyboard: RemoteKeyboard = {
      alive: () => true,
      type: (text) => (sent.push(text), true),
      erase: (count) => (sent.push(count), true),
      clearField: () => true,
      press: (stroke) => (sent.push(stroke), true),
      ...more,
    };
    const target = keyboardTarget(keyboard, 'the laptop');
    return { target, keys: target.keys!, sent };
  };

  it('takes back the last sentence of what was said there, and only that', () => {
    const { target, keys, sent } = screen();
    expect(keys.refuses('sentence')).not.toBeNull();
    target.insert('One.');
    target.insert('Two words.');
    keys.press({ key: 'backspace' });
    expect(keys.before()).toBe('One. Two words');
    keys.press('sentence');
    expect(sent.at(-1)).toBe(' Two words'.length);
    expect(keys.before()).toBe('One.');
    keys.press({ key: 'left' });
    expect(keys.before()).toBe('');
    expect(keys.refuses('sentence')).not.toBeNull();
  });

  it('keeps Undo right after Backspace', () => {
    const { target, keys, sent } = screen();
    target.insert('abc');
    keys.press({ key: 'backspace' });
    target.undo();
    expect(sent.at(-1)).toBe(2);
    expect(target.canUndo).toBe(false);
  });

  it('still presses Backspace where no other key can be', () => {
    const { keys, sent } = screen({ pressNote: () => 'Update the PC helper' });
    expect(keys.refuses({ key: 'enter' })).toBe('Update the PC helper');
    expect(keys.press({ key: 'enter' })).toBe(false);
    expect(keys.press({ key: 'backspace' })).toBe(true);
    expect(sent).toEqual([1]);
  });
});

describe('where the quick actions go', () => {
  const keys = (label: string, press: Keys['press'] = () => true): Keys & { label: string } => ({ label, before: () => `in ${label}`, refuses: () => null, press });

  it('follows the input that was used last', () => {
    let room: ReturnType<QuickSources['room']> = null;
    let friend: TextTarget | null = null;
    let presses = 0;
    const laptop = keys('laptop');
    const quick = createQuickKeys({
      room: () => room,
      friend: () => friend,
      screen: (pressed) => ({ name: pressed || 'Window 1', keys: laptop, note: '' }),
    });
    const name = () => quick.view([]).name;

    expect(name()).toBe('Window 1');
    room = { key: {}, keys: keys('Purpose') };
    expect(name()).toBe('Purpose');
    quick.screenUsed('c2');
    expect(name()).toBe('c2');
    friend = { ...fieldTarget({ value: '', isConnected: true } as FieldElement, 'their Name'), keys: keys('their Name'), get presses() { return presses; } };
    expect(name()).toBe('their Name');
    quick.screenUsed('c2');
    expect(name()).toBe('c2');
    presses = 1;
    expect(name()).toBe('their Name');
    friend = null;
    room = { key: {}, keys: keys('Name') };
    expect(name()).toBe('Name');
    room = null;
    expect(name()).toBe('c2');
  });

  it('presses every key of an action, and says why one cannot be', () => {
    const press = vi.fn<Keys['press']>(() => true);
    const laptop = keys('laptop', press);
    const quick = createQuickKeys({ room: () => null, friend: () => null, screen: () => ({ name: 'laptop', keys: laptop, note: '' }) });
    expect(quick.run('delete_line', false)).toBeNull();
    expect(press.mock.calls.map(([edit]) => edit)).toEqual([{ key: 'home', shift: true }, { key: 'backspace' }]);
    quick.run('left', true);
    expect(press).toHaveBeenLastCalledWith({ key: 'left', shift: true });

    const none = createQuickKeys({ room: () => null, friend: () => null, screen: () => ({ name: 'tab', keys: null, note: 'Browser tabs cannot be typed into' }) });
    expect(none.run('enter', false)).toBe('Browser tabs cannot be typed into');
    expect(none.view(['enter']).refused.enter).toBe('Browser tabs cannot be typed into');
  });
});

describe('the friend’s field', () => {
  const message = (input: unknown) => ({ type: 'panel_input', peer_id: 1, screen_id: 's1', input });
  it('takes keys, but never the owner’s clipboard', () => {
    expect(isControlMessage(message({ kind: 'sentence' }))).toBe(true);
    expect(isControlMessage(message({ kind: 'key', key: 'left', shift: true }))).toBe(true);
    expect(isControlMessage(message({ kind: 'key', key: 'v', ctrl: true }))).toBe(false);
    expect(isControlMessage(message({ kind: 'key', key: 'f4' }))).toBe(false);
  });
});
