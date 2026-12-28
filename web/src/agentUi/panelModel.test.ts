import { describe, expect, it, vi } from 'vitest';
import { PanelModel, REPLY_LINE_MAX, type PanelCallbacks } from './panelModel.ts';
import { CHANGE, COUNTER_PANEL, COUNTER_STATE, LONG_PANEL, LONG_STATE, PERMISSION_AGENT, TIMER_PANEL, TIMER_STATE } from './samples.ts';
import { measure, panelOf } from './testHelpers.testhelper.ts';
import { readAgent, readChange } from './types.ts';

/** The node with this id, wherever it is in the document. */
function findNode(tree: unknown, id: string): object {
  const found = (v: unknown): object | null => {
    if (typeof v !== 'object' || v === null) return null;
    if ((v as { id?: unknown }).id === id) return v;
    for (const child of Object.values(v)) {
      const hit = found(child);
      if (hit) return hit;
    }
    return null;
  };
  return found(tree)!;
}

function setup(panel: unknown = COUNTER_PANEL, state: unknown = COUNTER_STATE) {
  const calls = {
    onInput: vi.fn<PanelCallbacks['onInput']>(),
    onCancel: vi.fn<PanelCallbacks['onCancel']>(),
    onRestart: vi.fn<PanelCallbacks['onRestart']>(),
    onPermission: vi.fn<PanelCallbacks['onPermission']>(),
    onChangeAction: vi.fn<PanelCallbacks['onChangeAction']>(),
    onAutoApprove: vi.fn<PanelCallbacks['onAutoApprove']>(),
    onClose: vi.fn<PanelCallbacks['onClose']>(),
    onOpenSession: vi.fn<PanelCallbacks['onOpenSession']>(),
    onArchiveSession: vi.fn<PanelCallbacks['onArchiveSession']>(),
  };
  const clock = { ms: 0 };
  const model = new PanelModel(measure, calls, { now: () => clock.ms });
  model.applyUi({ panel, state, errors: [] });
  /** `u`,`v` of a region, `fx` of the way across it. */
  const uv = (key: string, fx = 0.5): [number, number] => {
    const l = model.layout();
    const hit = l.hits.find((h) => h.key === key);
    if (!hit) throw new Error(`no region ${key} among ${l.hits.map((h) => h.key).join(' ')}`);
    return [(hit.rect.x + hit.rect.w * fx) / l.width, (hit.rect.y + hit.rect.h / 2) / l.height];
  };
  const click = (key: string): void => {
    model.pointerDown(...uv(key));
    model.pointerUp();
  };
  const keyOf = (index: number): string | null => (index < 0 ? null : model.layout().hits[index].key);
  const shown = (text: string): boolean => model.layout().commands.some((c) => c.op === 'text' && c.text === text);
  return { model, calls, uv, click, keyOf, shown, clock };
}

describe('PanelModel', () => {
  it('sends a button when it is let go where it was pressed', () => {
    const { model, calls, uv, keyOf } = setup();
    model.pointerMove(...uv('node:score/plus'));
    expect(keyOf(model.hover)).toBe('node:score/plus');
    expect(model.pressed).toBe(-1);
    model.pointerDown(...uv('node:score/plus'));
    expect(keyOf(model.pressed)).toBe('node:score/plus');
    expect(model.busy).toBe(true);
    expect(calls.onInput).not.toHaveBeenCalled();
    model.pointerUp();
    expect(calls.onInput).toHaveBeenCalledExactlyOnceWith({ revision: 7, widget: 'score', node: 'plus' });
    expect(model.pressed).toBe(-1);
    expect(model.busy).toBe(false);
    model.pointerUp();
    expect(calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the pointer left the button before it was let go', () => {
    const { model, calls, uv } = setup();
    model.pointerDown(...uv('node:score/plus'));
    model.pointerMove(...uv('node:score/minus'));
    // Held, but not shown as held, and the other one does not light up either.
    expect(model.pressed).toBe(-1);
    expect(model.hover).toBe(-1);
    model.pointerUp();
    model.pointerDown(...uv('node:score/plus'));
    model.pointerLeave();
    model.pointerUp();
    model.pointerDown(0.5, 0.01);
    model.pointerMove(...uv('node:score/plus'));
    model.pointerUp();
    expect(calls.onInput).not.toHaveBeenCalled();
    // Back on it, it counts again.
    model.pointerDown(...uv('node:score/plus'));
    model.pointerMove(...uv('node:score/minus'));
    model.pointerMove(...uv('node:score/plus'));
    model.pointerUp();
    expect(calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('sends the new value of a toggle and shows it until the bridge answers', () => {
    const { model, calls, click } = setup();
    const on = (): boolean => (model.layout().commands.find((c) => c.op === 'toggle') as { on: boolean }).on;
    expect(on()).toBe(false);
    click('node:sound/mute');
    expect(calls.onInput).toHaveBeenLastCalledWith({ revision: 7, widget: 'sound', node: 'mute', value: true });
    expect(on()).toBe(true);
    // The bridge refused: its state says so.
    model.applyUi({ revision: 7, state: COUNTER_STATE });
    expect(on()).toBe(false);
    model.applyUi({ revision: 7, state: { ...COUNTER_STATE, 'sound.muted': true } });
    click('node:sound/mute');
    expect(calls.onInput).toHaveBeenLastCalledWith({ revision: 7, widget: 'sound', node: 'mute', value: false });
  });

  it('drags a slider and sends its value when it is let go', () => {
    const { model, calls, uv, keyOf, shown } = setup();
    model.pointerDown(...uv('node:sound/volume', 0.5));
    expect(shown('50%')).toBe(true);
    expect(keyOf(model.pressed)).toBe('node:sound/volume');
    model.pointerMove(...uv('node:sound/volume', 0.25));
    const quarter = (model.layout().commands.find((c) => c.op === 'slider') as { frac: number }).frac;
    expect(quarter).toBeGreaterThan(0.15);
    expect(quarter).toBeLessThan(0.3);
    // It follows the pointer off the track and off the panel, clamped.
    const [, v] = uv('node:sound/volume');
    model.pointerMove(2, v - 0.3);
    expect(shown('100%')).toBe(true);
    expect(keyOf(model.pressed)).toBe('node:sound/volume');
    model.pointerMove(-1, 5);
    expect(shown('0%')).toBe(true);
    model.pointerMove(...uv('node:sound/volume', 0.5));
    // State that arrives meanwhile does not take the knob out of the hand.
    model.applyUi({ revision: 7, state: { ...COUNTER_STATE, 'score.count': 13 } });
    expect(shown('13')).toBe(true);
    expect(shown('50%')).toBe(true);
    expect(calls.onInput).not.toHaveBeenCalled();
    model.pointerUp();
    expect(calls.onInput).toHaveBeenCalledExactlyOnceWith({ revision: 7, widget: 'sound', node: 'volume', value: 0.5 });
    // Shown until the bridge sends the state again.
    expect(shown('50%')).toBe(true);
    model.applyUi({ revision: 7, state: { ...COUNTER_STATE, 'sound.volume': 0.5 } });
    expect(shown('50%')).toBe(true);
    model.applyUi({ revision: 7, state: COUNTER_STATE });
    expect(shown('65%')).toBe(true);
  });

  it('sends slider values on a step', () => {
    const { model, calls, uv } = setup(LONG_PANEL, LONG_STATE);
    model.scroll(1e9);
    for (const fx of [0, 0.13, 0.37, 0.5, 0.81, 0.999]) {
      model.pointerDown(...uv('node:g/pitch', fx));
      model.pointerUp();
      const value = calls.onInput.mock.lastCall![0].value as number;
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(-12);
      expect(value).toBeLessThanOrEqual(12);
    }
    expect(calls.onInput.mock.calls.map((c) => c[0].value)).toEqual([...calls.onInput.mock.calls.map((c) => c[0].value)].sort((a, b) => (a as number) - (b as number)));
    expect(calls.onInput.mock.calls[0][0].value).toBe(-12);
    expect(calls.onInput.mock.lastCall![0].value).toBe(12);
  });

  it('drops a held button or toggle when the document changes under it', () => {
    const { model, calls, uv } = setup();
    model.pointerDown(...uv('node:score/plus'));
    model.applyUi({ revision: 8, panel: { ...COUNTER_PANEL, revision: 8 }, state: COUNTER_STATE, errors: [] });
    expect(model.busy).toBe(false);
    model.pointerUp();
    expect(calls.onInput).not.toHaveBeenCalled();

    model.pointerDown(...uv('node:sound/mute'));
    model.applyUi({ revision: 9, panel: { ...COUNTER_PANEL, revision: 9 }, state: COUNTER_STATE, errors: [] });
    model.pointerUp();
    expect(calls.onInput).not.toHaveBeenCalled();

    // What is sent next carries the new revision.
    model.pointerDown(...uv('node:score/plus'));
    model.pointerUp();
    expect(calls.onInput).toHaveBeenLastCalledWith({ revision: 9, widget: 'score', node: 'plus' });
    // The panel taken away: nothing left to press but the frame.
    model.applyUi({ revision: 10, panel: null, state: {}, errors: [] });
    expect(model.panel).toBeNull();
    expect(model.layout().hits.map((h) => h.key)).toEqual(['host:close']);
  });

  it('keeps a press through a change of state alone', () => {
    const { model, calls, uv } = setup();
    model.pointerDown(...uv('node:score/plus'));
    model.applyUi({ revision: 7, state: { ...COUNTER_STATE, 'score.count': 99 } });
    model.pointerUp();
    expect(calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('lists the conversations under the agent\'s name, and opens the one that is pressed', () => {
    const { model, calls, click, shown } = setup();
    const keys = () => model.layout().hits.map((h) => h.key);
    model.setAgent(readAgent({ name: 'A', status: 'idle' }));
    expect(keys()).not.toContain('host:sessions');
    model.setSessions({ items: [{ id: 's1', title: 'Red ball' }, { id: 's2', title: '' }], current: 's1' });
    expect(shown('Red ball ▾')).toBe(true);
    expect(model.layout().modal).toBe(false);
    click('host:sessions');
    expect(model.layout().modal).toBe(true);
    expect(shown('● Red ball')).toBe(true);
    expect(shown('Untitled conversation')).toBe(true);
    // The one that is open is not a button.
    expect(keys()).not.toContain('host:session:s1');
    click('host:session:s2');
    expect(calls.onOpenSession).toHaveBeenLastCalledWith('s2');
    expect(model.layout().modal).toBe(false);
    click('host:sessions');
    click('host:session:new');
    expect(calls.onOpenSession).toHaveBeenLastCalledWith(null);
    click('host:sessions');
    click('host:sessions:close');
    expect(model.layout().modal).toBe(false);
    expect(calls.onOpenSession).toHaveBeenCalledTimes(2);
    // Beside the title: a new one without the list. Not while the one that is open is new already.
    click('host:session:plus');
    expect(calls.onOpenSession).toHaveBeenCalledTimes(3);
    expect(calls.onOpenSession).toHaveBeenLastCalledWith(null);
    model.setSessions({ items: [{ id: 's1', title: 'Red ball' }], current: null });
    expect(keys()).not.toContain('host:session:plus');
    // Putting one away, and bringing it back: the list stays up, and a press does that instead of opening it.
    model.setSessions({ items: [{ id: 's1', title: 'Red ball' }, { id: 's2', title: 'Blue' }], current: 's1', archived: [{ id: 's3', title: 'Old one' }] });
    click('host:sessions');
    expect(shown('Archived (1)…')).toBe(true);
    click('host:sessions:archive');
    expect(keys()).not.toContain('host:session:s2');
    click('host:archive:s2');
    expect(calls.onArchiveSession).toHaveBeenLastCalledWith('s2', true);
    expect(model.layout().modal).toBe(true);
    click('host:sessions:pick');
    click('host:sessions:restore');
    expect(shown('Old one')).toBe(true);
    click('host:restore:s3');
    expect(calls.onArchiveSession).toHaveBeenLastCalledWith('s3', false);
    // With none left to bring back it is the list to choose from again.
    model.setSessions({ items: [{ id: 's1', title: 'Red ball' }, { id: 's3', title: 'Old one' }], current: 's1', archived: [] });
    expect(keys()).toContain('host:session:s3');
    click('host:sessions:close');
    expect(calls.onOpenSession).toHaveBeenCalledTimes(3);
    // A bridge from before archiving would not answer: the list says what to do, and the button does nothing.
    model.setSessions({ items: [{ id: 's1', title: 'Red ball' }, { id: 's2', title: 'Blue' }], current: 's1', canArchive: false });
    click('host:sessions');
    expect(shown('To archive, restart the lobby bridge')).toBe(true);
    expect(shown('Archive a conversation…')).toBe(false);
    expect(keys()).not.toContain('host:sessions:archive');
    expect(keys()).toContain('host:session:s2');
    click('host:sessions:close');
    // While it works the player can go to another one, and sees what each is doing; a question takes the list's place.
    model.setAgent(readAgent({ name: 'A', status: 'working' }));
    model.setSessions({ items: [{ id: 's1', title: 'Red ball', mark: 'working' }, { id: 's2', title: 'Blue', mark: 'asks you' }], current: 's1' });
    click('host:sessions');
    expect(shown('● Red ball')).toBe(true);
    expect(shown('Blue · asks you')).toBe(true);
    expect(keys()).toContain('host:session:s2');
    model.setAgent(readAgent(PERMISSION_AGENT));
    expect(keys()).not.toContain('host:sessions');
    expect(keys()).toContain('host:permission:allow');
    model.setSessions(null);
    model.setAgent(readAgent({ name: 'A', status: 'idle' }));
    expect(model.layout().modal).toBe(false);
    expect(shown('A')).toBe(true);
  });

  it('switches auto-approve on only through the question, whose buttons are guarded, and off at once', () => {
    const { model, calls, click, clock, shown } = setup();
    model.setAgent(readAgent({ name: 'A', status: 'idle' }));
    clock.ms = 1000;
    click('host:auto-approve');
    expect(calls.onAutoApprove).toHaveBeenLastCalledWith({ on: true });
    expect(shown('auto-approve off')).toBe(true);
    model.setAgent(readAgent({ name: 'A', status: 'idle', confirm: { id: 'c1', kind: 'auto_approve' } }));
    click('host:confirm:on');
    expect(calls.onAutoApprove).toHaveBeenCalledTimes(1);
    clock.ms = 1500;
    click('host:confirm:on');
    click('host:confirm:cancel');
    expect(calls.onAutoApprove).toHaveBeenCalledTimes(2);
    expect(calls.onAutoApprove).toHaveBeenLastCalledWith({ on: true, id: 'c1' });
    model.setAgent(readAgent({ name: 'A', status: 'working', auto_approve: true }));
    expect(shown('auto-approve ON')).toBe(true);
    click('host:auto-approve');
    expect(calls.onAutoApprove).toHaveBeenLastCalledWith({ on: false });
    expect(calls.onInput).not.toHaveBeenCalled();
  });

  it('guards the buttons again when a question comes in under the one about auto-approve, or is left of it', () => {
    const { model, calls, click, clock } = setup();
    const confirm = { id: 'c1', kind: 'auto_approve' };
    model.setAgent(readAgent({ name: 'A', status: 'working', confirm }));
    clock.ms = 1000;
    model.setAgent(readAgent({ ...PERMISSION_AGENT, confirm }));
    click('host:confirm:on-waiting');
    expect(calls.onAutoApprove).not.toHaveBeenCalled();
    clock.ms = 2000;
    click('host:confirm:on-waiting');
    expect(calls.onAutoApprove).toHaveBeenLastCalledWith({ on: true, id: 'c1', permissionId: 'perm-1' });
    model.setAgent(readAgent(PERMISSION_AGENT));
    click('host:permission:allow');
    expect(calls.onPermission).not.toHaveBeenCalled();
  });

  it('answers a permission question once', () => {
    const { model, calls, click, uv, clock } = setup(TIMER_PANEL, TIMER_STATE);
    const below = uv('node:timer/start');
    model.setAgent(readAgent(PERMISSION_AGENT));
    clock.ms += 400;
    click('host:permission:always');
    click('host:permission:allow');
    click('host:cancel-permission');
    expect(calls.onPermission.mock.calls).toEqual([['perm-1', 'always']]);
    // The agent's own button under the question is dead.
    model.pointerDown(...below);
    model.pointerUp();
    expect(calls.onInput).not.toHaveBeenCalled();
    // The next question is a new one.
    model.setAgent(readAgent({ ...PERMISSION_AGENT, permission: { ...PERMISSION_AGENT.permission, id: 'perm-2' } }));
    clock.ms += 400;
    click('host:cancel-permission');
    expect(calls.onPermission.mock.calls[1]).toEqual(['perm-2', undefined]);
    model.setAgent(readAgent({ name: 'Claude Code', status: 'working' }));
    expect(model.layout().modal).toBe(false);
  });

  it('does not let a press that began before a question answer it', () => {
    const { model, calls, uv } = setup(TIMER_PANEL, TIMER_STATE);
    model.pointerDown(...uv('node:timer/start'));
    model.setAgent(readAgent(PERMISSION_AGENT));
    model.pointerUp();
    expect(calls.onInput).not.toHaveBeenCalled();
    expect(calls.onPermission).not.toHaveBeenCalled();
  });

  it('ignores a press on a question that has only just appeared, also when it ends later', () => {
    const { model, calls, click, uv, clock } = setup(TIMER_PANEL, TIMER_STATE);
    model.setAgent(readAgent(PERMISSION_AGENT));
    clock.ms = 399;
    model.pointerDown(...uv('host:permission:allow'));
    expect(model.busy).toBe(false);
    clock.ms = 5000;
    model.pointerUp();
    expect(calls.onPermission).not.toHaveBeenCalled();
    // More news about the same question does not start the wait again; another question does.
    model.setAgent(readAgent(PERMISSION_AGENT));
    model.pointerDown(...uv('host:permission:allow'));
    expect(model.busy).toBe(true);
    model.setAgent(readAgent({ ...PERMISSION_AGENT, permission: { ...PERMISSION_AGENT.permission, id: 'perm-2' } }));
    model.pointerUp();
    click('host:permission:allow');
    expect(calls.onPermission).not.toHaveBeenCalled();
    // Nor does one count that the player first sees when the panel opens.
    clock.ms += 1000;
    model.shown();
    click('host:permission:allow');
    expect(calls.onPermission).not.toHaveBeenCalled();
    clock.ms += 400;
    click('host:permission:allow');
    expect(calls.onPermission.mock.calls).toEqual([['perm-2', 'allow']]);
  });

  it('holds nothing else back after a question', () => {
    const { model, calls, click } = setup();
    model.setAgent(readAgent(PERMISSION_AGENT));
    model.setAgent(readAgent({ name: 'A', status: 'working' }));
    click('node:score/plus');
    expect(calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('keeps, undoes, stops and closes', () => {
    const { model, calls, click } = setup();
    model.setAgent(readAgent({ name: 'A', status: 'working' }));
    model.setChange(readChange(CHANGE));
    click('host:undo');
    click('host:keep');
    click('host:stop');
    click('host:close');
    expect(calls.onChangeAction.mock.calls).toEqual([['undo'], ['keep']]);
    expect(calls.onCancel).toHaveBeenCalledTimes(1);
    expect(calls.onClose).toHaveBeenCalledTimes(1);
    expect(calls.onInput).not.toHaveBeenCalled();
    model.setChange(null);
    expect(model.layout().hits.some((h) => h.key === 'host:keep')).toBe(false);
  });

  it('asks for a restart once, until the bridge has news of the agent', () => {
    const { model, calls, uv, click } = setup();
    model.setAgent(readAgent({ name: 'A', status: 'error' }));
    const at = uv('host:restart');
    for (let i = 0; i < 3; i++) {
      model.pointerDown(...at);
      model.pointerUp();
    }
    expect(calls.onRestart).toHaveBeenCalledTimes(1);
    model.setAgent(readAgent({ name: 'A', status: 'starting' }));
    expect(() => uv('host:restart')).toThrow();
    model.setAgent(readAgent({ name: 'A', status: 'stopped' }));
    click('host:restart');
    expect(calls.onRestart).toHaveBeenCalledTimes(2);
    // Pressed on the page instead.
    model.setAgent(readAgent({ name: 'A', status: 'error' }));
    model.restartSent();
    expect(() => uv('host:restart')).toThrow();
  });

  it('does not take a press on Stop for one on the Restart that took its place', () => {
    const { model, calls, uv } = setup();
    model.setAgent(readAgent({ name: 'A', status: 'working' }));
    model.pointerDown(...uv('host:stop'));
    model.setAgent(readAgent({ name: 'A', status: 'error' }));
    model.pointerUp();
    expect(calls.onRestart).not.toHaveBeenCalled();
    expect(calls.onCancel).not.toHaveBeenCalled();
  });

  it('does not let a widget pass for the host button of the same name', () => {
    const { calls, click } = setup(panelOf({ type: 'button', id: 'restart', label: 'Restart', action: { kind: 'agent.cancel' } }), {});
    click('node:w/restart');
    expect(calls.onRestart).not.toHaveBeenCalled();
    expect(calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('knows which answer can be read on it in full', () => {
    const { model } = setup();
    const reply = (text: string, done = true, turn = 1) => model.agentReply({ turn, text, done });
    expect(model.showsReply('')).toBe(false);
    reply('Done, the timer', false);
    expect(model.showsReply('Done, the timer')).toBe(false);
    reply('Done,\nthe timer runs. ');
    expect(model.showsReply('Done,\nthe timer runs.')).toBe(true);
    expect(model.showsReply('Something said before')).toBe(false);
    const long = 'It has a button for each of the three rounds. '.repeat(4);
    reply(long);
    expect(model.showsReply(long)).toBe(false);
  });

  it('keeps a slider in the hand when the panel is written anew around it, and only then', () => {
    const next = (change: (doc: typeof COUNTER_PANEL) => void) => {
      const doc = structuredClone(COUNTER_PANEL);
      doc.revision = 8;
      change(doc);
      return { revision: 8, panel: doc, state: COUNTER_STATE, errors: [] };
    };
    const held = () => {
      const s = setup();
      s.model.pointerDown(...s.uv('node:sound/volume', 0.5));
      expect(s.shown('50%')).toBe(true);
      return s;
    };
    const kept = held();
    kept.model.applyUi(next((doc) => void (doc.widgets[0].title = 'Points')));
    expect(kept.shown('Points')).toBe(true);
    expect(kept.model.sliding).toBe(true);
    expect(kept.shown('50%')).toBe(true);
    kept.model.pointerUp();
    expect(kept.calls.onInput).toHaveBeenCalledExactlyOnceWith({ revision: 8, widget: 'sound', node: 'volume', value: 0.5 });

    // Another range, or another place: what the hand holds would mean something else.
    for (const change of [
      (doc: typeof COUNTER_PANEL) => void Object.assign(findNode(doc, 'volume'), { max: 11 }),
      (doc: typeof COUNTER_PANEL) => void (doc.layout.rows = [['score'], ['sound']]),
      (doc: typeof COUNTER_PANEL) => void doc.widgets.pop(),
    ]) {
      const lost = held();
      lost.model.applyUi(next(change));
      expect(lost.model.sliding).toBe(false);
      expect(lost.shown('50%')).toBe(false);
      lost.model.pointerUp();
      expect(lost.calls.onInput).not.toHaveBeenCalled();
    }
  });

  it('scrolls within what there is, and moves the hover with the content', () => {
    const { model, uv, keyOf } = setup(LONG_PANEL, LONG_STATE);
    const max = model.layout().maxScrollY;
    expect(max).toBeGreaterThan(0);
    model.scroll(-100);
    expect(model.layout().scrollY).toBe(0);
    model.pointerMove(...uv('node:f/go'));
    expect(keyOf(model.hover)).toBe('node:f/go');
    const before = model.version;
    model.scroll(150);
    expect(model.layout().scrollY).toBe(150);
    expect(model.version).toBeGreaterThan(before);
    // The pointer did not move; the button did.
    expect(keyOf(model.hover)).not.toBe('node:f/go');
    model.scroll(1e9);
    expect(model.layout().scrollY).toBe(max);
    const at = model.version;
    model.scroll(10);
    expect(model.version).toBe(at);
    // A shorter panel: the scroll position comes back into range.
    model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
    expect(model.layout().scrollY).toBe(0);
  });

  it('raises the version only when something may look different', () => {
    const { model, uv } = setup();
    model.layout();
    const v0 = model.version;
    model.setState({ ...COUNTER_STATE });
    model.setErrors([]);
    model.setChange(null);
    model.pointerLeave();
    model.scroll(50);
    model.pointerUp();
    expect(model.version).toBe(v0);
    model.pointerMove(0.5, 0.5);
    model.pointerMove(0.51, 0.5);
    expect(model.version).toBe(v0);
    model.pointerMove(...uv('node:score/plus'));
    const v1 = model.version;
    expect(v1).toBeGreaterThan(v0);
    model.pointerMove(...uv('node:score/plus', 0.6));
    expect(model.version).toBe(v1);
    const same = model.layout();
    expect(model.layout()).toBe(same);
    model.setState({ ...COUNTER_STATE, 'score.count': 13 });
    expect(model.version).toBeGreaterThan(v1);
    expect(model.layout()).not.toBe(same);
  });

  it('shows the newest of what the agent says under its name', () => {
    const { model } = setup();
    const line = (): { text: string; dim: boolean } | undefined => {
      const l = model.layout();
      const marker = l.commands.find((c) => c.op === 'text' && c.text === 'only you see this') as { y: number };
      const found = l.commands.find((c) => c.op === 'text' && !c.clip && c.y === marker.y && c.align === 'left');
      return found && found.op === 'text' ? { text: found.text, dim: found.dim } : undefined;
    };
    expect(line()).toEqual({ text: 'game night', dim: false });
    model.setAgent(readAgent({ name: 'A', status: 'working', activity: 'Reading the recipe' }));
    expect(line()).toEqual({ text: 'Reading the recipe', dim: false });
    model.agentReply({ turn: 1, text: 'Hmm, a ', done: false, thought: true });
    model.agentReply({ turn: 1, text: 'timer.', done: false, thought: true });
    expect(line()).toEqual({ text: 'Hmm, a timer.', dim: true });
    model.agentReply({ turn: 1, text: 'I will\nadd ', done: false });
    model.agentReply({ turn: 1, text: 'one.', done: false });
    expect(line()).toEqual({ text: 'I will add one.', dim: false });
    model.setAgent(readAgent({ name: 'A', status: 'working', activity: 'Writing ui/widgets/timer.json' }));
    expect(line()).toEqual({ text: 'Writing ui/widgets/timer.json', dim: false });
    // The same activity again does not push the answer away.
    model.agentReply({ turn: 1, text: ' Done', done: false });
    model.setAgent(readAgent({ name: 'A', status: 'working', activity: 'Writing ui/widgets/timer.json' }));
    expect(line()).toEqual({ text: 'I will add one. Done', dim: false });
    model.agentReply({ turn: 1, text: 'Added a timer.', done: true });
    expect(line()).toEqual({ text: 'Added a timer.', dim: false });
    // A new turn starts from nothing; a long one keeps its end only.
    model.agentReply({ turn: 2, text: 'x'.repeat(5000), done: false });
    model.agentReply({ turn: 2, text: 'END', done: false });
    expect(line()!.text.startsWith('…')).toBe(true);
    expect(line()!.text.endsWith('END')).toBe(true);
    expect((model as unknown as { reply: string }).reply.length).toBe(REPLY_LINE_MAX);
    model.agentReply({ turn: 2, text: '', done: true });
    expect(line()).toEqual({ text: 'game night', dim: false });
    model.setAgent(null);
    expect(line()).toEqual({ text: 'game night', dim: false });
  });

  it('takes whatever a frame holds', () => {
    const { model } = setup();
    for (const frame of [{}, { panel: 5 }, { state: 'x' }, { revision: 'no', panel: { version: 1, widgets: [{}] }, errors: 3 }, { panel: undefined, state: null }]) {
      expect(() => model.applyUi(frame)).not.toThrow();
      expect(() => model.layout()).not.toThrow();
    }
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY]) {
      model.pointerMove(n, n);
      model.pointerDown(n, 0.5);
      model.pointerUp();
      model.scroll(n);
    }
    expect(model.layout().scrollY).toBe(0);
  });

  it('works without anyone listening', () => {
    const model = new PanelModel(measure);
    model.applyUi({ panel: COUNTER_PANEL, state: COUNTER_STATE });
    const l = model.layout();
    for (const hit of l.hits) {
      model.pointerDown((hit.rect.x + 5) / l.width, (hit.rect.y + 5) / l.height);
      model.pointerUp();
    }
    expect(model.busy).toBe(false);
  });

  it('has a close button only where there is something to close', () => {
    const model = new PanelModel((text, style) => text.length * style.size * 0.5);
    const closes = (): boolean => model.layout().hits.some((h) => h.key === 'host:close');
    expect(closes()).toBe(true);
    model.setClosable(false);
    expect(closes()).toBe(false);
    model.setClosable(true);
    expect(closes()).toBe(true);
  });

  it('opens a host-owned provider/model/effort picker and fires callbacks', () => {
    const selected: string[] = [];
    const configs: Array<[string, string]> = [];
    const model = new PanelModel(measure, {
      onSelectProvider: (id) => selected.push(id),
      onSetConfig: (kind, value) => configs.push([kind, value]),
    });
    model.setProviders({
      active: 'oc',
      providers: [
        { id: 'oc', name: 'OpenCode', transport: 'relay' },
        { id: 'pi', name: 'Pi', transport: 'relay' },
      ],
    });
    model.setAgent({
      name: 'OpenCode',
      status: 'idle',
      provider_id: 'oc',
      model: { current: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
      effort: { current: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    });
    const click = (key: string): void => {
      const l = model.layout();
      const hit = l.hits.find((h) => h.key === key)!;
      expect(hit).toBeTruthy();
      model.pointerDown((hit.rect.x + 10) / l.width, (hit.rect.y + 10) / l.height);
      model.pointerUp();
    };
    click('host:pick:provider');
    click('host:select:provider:pi');
    expect(selected).toEqual(['pi']);

    click('host:pick:model');
    click('host:select:model:m2');
    click('host:pick:effort');
    click('host:select:effort:high');
    expect(configs).toEqual([['model', 'm2'], ['effort', 'high']]);
  });
});
