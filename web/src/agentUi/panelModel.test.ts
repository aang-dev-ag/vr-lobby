import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelModel, REPLY_LINE_MAX } from './panelModel.ts';
import { CHANGE, COUNTER_PANEL, COUNTER_STATE, LONG_PANEL, LONG_STATE, PERMISSION_AGENT, TIMER_PANEL, TIMER_STATE } from './samples.ts';
import { harness, measure, panelOf } from './testHelpers.testhelper.ts';
import { readAgent, readChange } from './types.ts';

// The model and the window it fills, driven as a pointer drives them, and the model alone.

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

const clock = { ms: 0 };
beforeEach(() => {
  clock.ms = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock.ms);
});
afterEach(() => void vi.restoreAllMocks());

const setup = (panel: unknown = COUNTER_PANEL, state: unknown = COUNTER_STATE) => harness(panel, state);
type Setup = Awaited<ReturnType<typeof setup>>;

/** What the window holds: what is under the pointer and what is pressed. */
const pointer = (s: Setup) => s.window() as unknown as { over: string | number | null; pressed: string | number | null };
const op = <T>(s: Setup, name: string): T => s.inside().layout.ops.find((o) => o.op === name) as T;

describe('pressing the agent panel', () => {
  it('sends a button when it is let go where it was pressed', async () => {
    const s = await setup();
    s.move(...s.uv('node:score/plus'));
    expect(pointer(s).over).toBe(s.part('node:score/plus'));
    expect(pointer(s).pressed).toBeNull();
    s.ui.press();
    expect(pointer(s).pressed).toBe(s.part('node:score/plus'));
    expect(s.calls.onInput).not.toHaveBeenCalled();
    s.ui.release();
    expect(s.calls.onInput).toHaveBeenCalledExactlyOnceWith({ revision: 7, widget: 'score', node: 'plus' });
    expect(pointer(s).pressed).toBeNull();
    s.ui.release();
    expect(s.calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the pointer left the button before it was let go', async () => {
    const s = await setup();
    s.down('node:score/plus');
    s.move(...s.uv('node:score/minus'));
    s.ui.release();
    s.down('node:score/plus');
    s.ui.clearAim();
    s.ui.release();
    // Begun beside it.
    s.move(0.5, 0.01);
    s.ui.press();
    s.move(...s.uv('node:score/plus'));
    s.ui.release();
    expect(s.calls.onInput).not.toHaveBeenCalled();
    // Back on it, it counts again.
    s.down('node:score/plus');
    s.move(...s.uv('node:score/minus'));
    s.move(...s.uv('node:score/plus'));
    s.ui.release();
    expect(s.calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('sends the new value of a toggle and shows it until the bridge answers', async () => {
    const s = await setup();
    const on = (): boolean => op<{ on: boolean }>(s, 'switch').on;
    expect(on()).toBe(false);
    s.click('node:sound/mute');
    expect(s.calls.onInput).toHaveBeenLastCalledWith({ revision: 7, widget: 'sound', node: 'mute', value: true });
    expect(on()).toBe(true);
    // The bridge refused: its state says so.
    s.model.applyUi({ revision: 7, state: COUNTER_STATE });
    expect(on()).toBe(false);
    s.model.applyUi({ revision: 7, state: { ...COUNTER_STATE, 'sound.muted': true } });
    s.click('node:sound/mute');
    expect(s.calls.onInput).toHaveBeenLastCalledWith({ revision: 7, widget: 'sound', node: 'mute', value: false });
  });

  it('drags a slider and sends its value when it is let go', async () => {
    const s = await setup();
    s.down('node:sound/volume', 0.5);
    expect(s.shown('50%')).toBe(true);
    const [u, v] = s.uv('node:sound/volume');
    s.move(...s.uv('node:sound/volume', 0.25));
    const quarter = op<{ frac: number }>(s, 'slider').frac;
    expect(quarter).toBeGreaterThan(0.15);
    expect(quarter).toBeLessThan(0.3);
    // It follows the pointer off the track and off the panel, clamped.
    s.move(2, v - 0.3);
    expect(s.shown('100%')).toBe(true);
    s.move(-1, 5);
    expect(s.shown('0%')).toBe(true);
    s.move(u, v);
    // State that arrives meanwhile does not take the knob out of the hand.
    s.model.applyUi({ revision: 7, state: { ...COUNTER_STATE, 'score.count': 13 } });
    expect(s.shown('13')).toBe(true);
    expect(s.shown('50%')).toBe(true);
    expect(s.calls.onInput).not.toHaveBeenCalled();
    s.ui.release();
    expect(s.calls.onInput).toHaveBeenCalledExactlyOnceWith({ revision: 7, widget: 'sound', node: 'volume', value: 0.5 });
    // Shown until the bridge sends the state again.
    expect(s.shown('50%')).toBe(true);
    s.model.applyUi({ revision: 7, state: { ...COUNTER_STATE, 'sound.volume': 0.5 } });
    expect(s.shown('50%')).toBe(true);
    s.model.applyUi({ revision: 7, state: COUNTER_STATE });
    expect(s.shown('65%')).toBe(true);
  });

  it('sends slider values on a step', async () => {
    const s = await setup(LONG_PANEL, LONG_STATE);
    s.ui.scroll(1e9);
    for (const fx of [0, 0.13, 0.37, 0.5, 0.81, 0.999]) {
      s.down('node:g/pitch', fx);
      s.ui.release();
    }
    const values = s.calls.onInput.mock.calls.map((c) => c[0].value as number);
    expect(values).toHaveLength(6);
    expect(values.every((n) => Number.isInteger(n))).toBe(true);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    expect([values[0], values.at(-1)]).toEqual([-12, 12]);
  });

  it('drops a held button or toggle when the document changes under it', async () => {
    const s = await setup();
    s.down('node:score/plus');
    s.model.applyUi({ revision: 8, panel: { ...COUNTER_PANEL, revision: 8 }, state: COUNTER_STATE, errors: [] });
    s.ui.release();
    s.down('node:sound/mute');
    s.model.applyUi({ revision: 9, panel: { ...COUNTER_PANEL, revision: 9 }, state: COUNTER_STATE, errors: [] });
    s.ui.release();
    expect(s.calls.onInput).not.toHaveBeenCalled();
    // What is sent next carries the new revision.
    s.click('node:score/plus');
    expect(s.calls.onInput).toHaveBeenLastCalledWith({ revision: 9, widget: 'score', node: 'plus' });
    // The panel taken away: nothing left to press but the frame.
    s.model.applyUi({ revision: 10, panel: null, state: {}, errors: [] });
    expect(s.model.panel).toBeNull();
    expect(s.keys()).toEqual(['host:close']);
  });

  it('keeps a press through a change of state alone', async () => {
    const s = await setup();
    s.down('node:score/plus');
    s.model.applyUi({ revision: 7, state: { ...COUNTER_STATE, 'score.count': 99 } });
    s.ui.release();
    expect(s.calls.onInput).toHaveBeenCalledTimes(1);
  });

  it("lists the conversations under the agent's name, and opens the one that is pressed", async () => {
    const s = await setup();
    s.model.setAgent(readAgent({ name: 'A', status: 'idle' }));
    expect(s.keys()).not.toContain('host:sessions');
    s.model.setSessions({ items: [{ id: 's1', title: 'Red ball' }, { id: 's2', title: '' }], current: 's1' });
    expect(s.shown('Red ball ▾')).toBe(true);
    expect(s.modal()).toBe(false);
    s.click('host:sessions');
    expect(s.modal()).toBe(true);
    expect(s.shown('● Red ball')).toBe(true);
    expect(s.shown('Untitled conversation')).toBe(true);
    // The one that is open is not a button.
    expect(s.keys()).not.toContain('host:session:s1');
    s.click('host:session:s2');
    expect(s.calls.onOpenSession).toHaveBeenLastCalledWith('s2');
    expect(s.modal()).toBe(false);
    s.click('host:sessions');
    s.click('host:session:new');
    expect(s.calls.onOpenSession).toHaveBeenLastCalledWith(null);
    s.click('host:sessions');
    s.click('host:sessions:close');
    expect(s.modal()).toBe(false);
    expect(s.calls.onOpenSession).toHaveBeenCalledTimes(2);
    // Beside the title: a new one without the list. Not while the one that is open is new already.
    s.click('host:session:plus');
    expect(s.calls.onOpenSession).toHaveBeenCalledTimes(3);
    expect(s.calls.onOpenSession).toHaveBeenLastCalledWith(null);
    s.model.setSessions({ items: [{ id: 's1', title: 'Red ball' }], current: null });
    s.click('host:session:plus');
    expect(s.calls.onOpenSession).toHaveBeenCalledTimes(3);
    // Putting one away, and bringing it back: the list stays up, and a press does that instead of opening it.
    s.model.setSessions({ items: [{ id: 's1', title: 'Red ball' }, { id: 's2', title: 'Blue' }], current: 's1', archived: [{ id: 's3', title: 'Old one' }] });
    s.click('host:sessions');
    expect(s.shown('Archived (1)…')).toBe(true);
    s.click('host:sessions:archive');
    expect(s.keys()).not.toContain('host:session:s2');
    s.click('host:archive:s2');
    expect(s.calls.onArchiveSession).toHaveBeenLastCalledWith('s2', true);
    expect(s.modal()).toBe(true);
    s.click('host:sessions:pick');
    s.click('host:sessions:restore');
    expect(s.shown('Old one')).toBe(true);
    s.click('host:restore:s3');
    expect(s.calls.onArchiveSession).toHaveBeenLastCalledWith('s3', false);
    // With none left to bring back it is the list to choose from again.
    s.model.setSessions({ items: [{ id: 's1', title: 'Red ball' }, { id: 's3', title: 'Old one' }], current: 's1', archived: [] });
    expect(s.keys()).toContain('host:session:s3');
    s.click('host:sessions:close');
    expect(s.calls.onOpenSession).toHaveBeenCalledTimes(3);
    // A bridge from before archiving would not answer: the list says what to do, and the button does nothing.
    s.model.setSessions({ items: [{ id: 's1', title: 'Red ball' }, { id: 's2', title: 'Blue' }], current: 's1', canArchive: false });
    s.click('host:sessions');
    expect(s.shown('To archive, restart the lobby bridge')).toBe(true);
    expect(s.shown('Archive a conversation…')).toBe(false);
    expect(s.keys()).not.toContain('host:sessions:archive');
    expect(s.keys()).toContain('host:session:s2');
    s.click('host:sessions:close');
    // While it works the player can go to another one, and sees what each is doing; a question takes the list's place.
    s.model.setAgent(readAgent({ name: 'A', status: 'working' }));
    s.model.setSessions({ items: [{ id: 's1', title: 'Red ball', mark: 'working' }, { id: 's2', title: 'Blue', mark: 'asks you' }], current: 's1' });
    s.click('host:sessions');
    expect(s.shown('● Red ball')).toBe(true);
    expect(s.shown('Blue · asks you')).toBe(true);
    expect(s.keys()).toContain('host:session:s2');
    s.model.setAgent(readAgent(PERMISSION_AGENT));
    expect(s.keys()).not.toContain('host:session:s2');
    expect(s.keys()).toContain('host:permission:allow');
    s.model.setSessions(null);
    s.model.setAgent(readAgent({ name: 'A', status: 'idle' }));
    expect(s.modal()).toBe(false);
    expect(s.shown('A')).toBe(true);
  });

  it('switches auto-approve on only through the question, whose buttons are guarded, and off at once', async () => {
    const s = await setup();
    s.model.setAgent(readAgent({ name: 'A', status: 'idle' }));
    clock.ms = 1000;
    s.click('host:auto-approve');
    expect(s.calls.onAutoApprove).toHaveBeenLastCalledWith({ on: true });
    expect(s.shown('auto-approve off')).toBe(true);
    s.model.setAgent(readAgent({ name: 'A', status: 'idle', confirm: { id: 'c1', kind: 'auto_approve' } }));
    s.click('host:confirm:on');
    expect(s.calls.onAutoApprove).toHaveBeenCalledTimes(1);
    clock.ms = 1500;
    s.click('host:confirm:on');
    s.click('host:confirm:cancel');
    expect(s.calls.onAutoApprove).toHaveBeenCalledTimes(2);
    expect(s.calls.onAutoApprove).toHaveBeenLastCalledWith({ on: true, id: 'c1' });
    s.model.setAgent(readAgent({ name: 'A', status: 'working', auto_approve: true }));
    expect(s.shown('auto-approve ON')).toBe(true);
    s.click('host:auto-approve');
    expect(s.calls.onAutoApprove).toHaveBeenLastCalledWith({ on: false });
    expect(s.calls.onInput).not.toHaveBeenCalled();
  });

  it('guards the buttons again when a question comes in under the one about auto-approve, or is left of it', async () => {
    const s = await setup();
    const confirm = { id: 'c1', kind: 'auto_approve' };
    s.model.setAgent(readAgent({ name: 'A', status: 'working', confirm }));
    clock.ms = 1000;
    s.model.setAgent(readAgent({ ...PERMISSION_AGENT, confirm }));
    s.click('host:confirm:on-waiting');
    expect(s.calls.onAutoApprove).not.toHaveBeenCalled();
    clock.ms = 2000;
    s.click('host:confirm:on-waiting');
    expect(s.calls.onAutoApprove).toHaveBeenLastCalledWith({ on: true, id: 'c1', permissionId: 'perm-1' });
    s.model.setAgent(readAgent(PERMISSION_AGENT));
    s.click('host:permission:allow');
    expect(s.calls.onPermission).not.toHaveBeenCalled();
  });

  it('answers a permission question once', async () => {
    const s = await setup(TIMER_PANEL, TIMER_STATE);
    const below = s.uv('node:timer/start');
    s.model.setAgent(readAgent(PERMISSION_AGENT));
    clock.ms += 400;
    s.click('host:permission:always');
    s.click('host:permission:allow');
    s.click('host:cancel-permission');
    expect(s.calls.onPermission.mock.calls).toEqual([['perm-1', 'always']]);
    // The agent's own button under the question is dead.
    s.move(...below);
    s.ui.press();
    s.ui.release();
    expect(s.calls.onInput).not.toHaveBeenCalled();
    // The next question is a new one.
    s.model.setAgent(readAgent({ ...PERMISSION_AGENT, permission: { ...PERMISSION_AGENT.permission, id: 'perm-2' } }));
    clock.ms += 400;
    s.click('host:cancel-permission');
    expect(s.calls.onPermission.mock.calls[1]).toEqual(['perm-2', undefined]);
    s.model.setAgent(readAgent({ name: 'Claude Code', status: 'working' }));
    expect(s.modal()).toBe(false);
  });

  it('does not let a press that began before a question answer it', async () => {
    const s = await setup(TIMER_PANEL, TIMER_STATE);
    s.down('node:timer/start');
    s.model.setAgent(readAgent(PERMISSION_AGENT));
    s.ui.release();
    expect(s.calls.onInput).not.toHaveBeenCalled();
    expect(s.calls.onPermission).not.toHaveBeenCalled();
  });

  it('ignores a press on a question that has only just appeared, also when it ends later', async () => {
    const s = await setup(TIMER_PANEL, TIMER_STATE);
    s.model.setAgent(readAgent(PERMISSION_AGENT));
    clock.ms = 399;
    s.down('host:permission:allow');
    expect(pointer(s).pressed).toBeNull();
    clock.ms = 5000;
    s.ui.release();
    expect(s.calls.onPermission).not.toHaveBeenCalled();
    // More news about the same question does not start the wait again; another question does.
    s.model.setAgent(readAgent(PERMISSION_AGENT));
    s.down('host:permission:allow');
    expect(pointer(s).pressed).not.toBeNull();
    s.model.setAgent(readAgent({ ...PERMISSION_AGENT, permission: { ...PERMISSION_AGENT.permission, id: 'perm-2' } }));
    s.ui.release();
    s.click('host:permission:allow');
    expect(s.calls.onPermission).not.toHaveBeenCalled();
    // Nor does one count that the player first sees when the panel opens.
    clock.ms += 1000;
    s.model.shown();
    s.click('host:permission:allow');
    expect(s.calls.onPermission).not.toHaveBeenCalled();
    clock.ms += 400;
    s.click('host:permission:allow');
    expect(s.calls.onPermission.mock.calls).toEqual([['perm-2', 'allow']]);
  });

  it('holds nothing else back after a question', async () => {
    const s = await setup();
    s.model.setAgent(readAgent(PERMISSION_AGENT));
    s.model.setAgent(readAgent({ name: 'A', status: 'working' }));
    s.click('node:score/plus');
    expect(s.calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('keeps, undoes, stops and closes', async () => {
    const s = await setup();
    s.model.setAgent(readAgent({ name: 'A', status: 'working' }));
    s.model.setChange(readChange(CHANGE));
    s.click('host:undo');
    s.click('host:keep');
    s.click('host:stop');
    s.click('host:close');
    expect(s.calls.onChangeAction.mock.calls).toEqual([['undo'], ['keep']]);
    expect(s.calls.onCancel).toHaveBeenCalledTimes(1);
    expect(s.calls.onClose).toHaveBeenCalledTimes(1);
    expect(s.calls.onInput).not.toHaveBeenCalled();
    s.model.setChange(null);
    expect(s.keys()).not.toContain('host:keep');
    s.model.setAgent(readAgent({ name: 'A', status: 'idle', paused: true }));
    s.click('host:resume');
    expect(s.calls.onResume).toHaveBeenCalledTimes(1);
  });

  it('asks for a restart once, until the bridge has news of the agent', async () => {
    const s = await setup();
    s.model.setAgent(readAgent({ name: 'A', status: 'error' }));
    const at = s.uv('host:restart');
    for (let i = 0; i < 3; i++) {
      s.move(...at);
      s.ui.press();
      s.ui.release();
    }
    expect(s.calls.onRestart).toHaveBeenCalledTimes(1);
    s.model.setAgent(readAgent({ name: 'A', status: 'starting' }));
    expect(s.keys()).not.toContain('host:restart');
    s.model.setAgent(readAgent({ name: 'A', status: 'stopped' }));
    s.click('host:restart');
    expect(s.calls.onRestart).toHaveBeenCalledTimes(2);
    // Pressed on the page instead.
    s.model.setAgent(readAgent({ name: 'A', status: 'error' }));
    s.model.restartSent();
    s.move(...at);
    s.ui.press();
    s.ui.release();
    expect(s.calls.onRestart).toHaveBeenCalledTimes(2);
  });

  it('does not take a press on Stop for one on the Restart that took its place', async () => {
    const s = await setup();
    s.model.setAgent(readAgent({ name: 'A', status: 'working' }));
    s.down('host:stop');
    s.model.setAgent(readAgent({ name: 'A', status: 'error' }));
    s.ui.release();
    expect(s.calls.onRestart).not.toHaveBeenCalled();
    expect(s.calls.onCancel).not.toHaveBeenCalled();
  });

  it('does not let a widget pass for the host button of the same name', async () => {
    const s = await setup(panelOf({ type: 'button', id: 'restart', label: 'Restart', action: { kind: 'agent.cancel' } }), {});
    s.click('node:w/restart');
    expect(s.calls.onRestart).not.toHaveBeenCalled();
    expect(s.calls.onInput).toHaveBeenCalledTimes(1);
  });

  it('keeps a slider in the hand when the panel is written anew around it, and only then', async () => {
    const next = (change: (doc: typeof COUNTER_PANEL) => void) => {
      const doc = structuredClone(COUNTER_PANEL);
      doc.revision = 8;
      change(doc);
      return { revision: 8, panel: doc, state: COUNTER_STATE, errors: [] };
    };
    const held = async (): Promise<Setup> => {
      const s = await setup();
      s.down('node:sound/volume', 0.5);
      expect(s.shown('50%')).toBe(true);
      return s;
    };
    const kept = await held();
    kept.model.applyUi(next((doc) => void (doc.widgets[0]!.title = 'Points')));
    expect(kept.shown('Points')).toBe(true);
    expect(kept.shown('50%')).toBe(true);
    kept.ui.release();
    expect(kept.calls.onInput).toHaveBeenCalledExactlyOnceWith({ revision: 8, widget: 'sound', node: 'volume', value: 0.5 });

    // Another range, or another place: what the hand holds would mean something else.
    for (const change of [
      (doc: typeof COUNTER_PANEL) => void Object.assign(findNode(doc, 'volume'), { max: 11 }),
      (doc: typeof COUNTER_PANEL) => void (doc.layout.rows = [['score'], ['sound']]),
      (doc: typeof COUNTER_PANEL) => void doc.widgets.pop(),
    ]) {
      const lost = await held();
      lost.model.applyUi(next(change));
      expect(lost.shown('50%')).toBe(false);
      lost.ui.release();
      expect(lost.calls.onInput).not.toHaveBeenCalled();
    }
  });

  it('scrolls within what there is, and moves what is lit with the content', async () => {
    const s = await setup(LONG_PANEL, LONG_STATE);
    s.ui.scroll(0);
    const window = s.window();
    expect(window.canScroll).toBe(true);
    s.ui.scroll(-100);
    expect(window.scrollTop).toBe(0);
    s.move(...s.uv('node:f/go'));
    const go = s.part('node:f/go');
    expect(pointer(s).over).toBe(go);
    s.ui.scroll(400);
    expect(window.scrollTop).toBe(400);
    // The pointer did not move; the button did.
    expect(pointer(s).over).not.toBe(go);
    s.ui.scroll(1e9);
    expect(window.scrollTop).toBeGreaterThan(400);
    expect(window.scrollFromEnd).toBe(0);
    // A shorter panel: the scroll position comes back into range.
    s.model.applyUi({ revision: 3, panel: TIMER_PANEL, state: TIMER_STATE, errors: [] });
    s.ui.scroll(0);
    expect(window.scrollTop).toBe(0);
  });

  it('paints again only when something may look different', async () => {
    const s = await setup();
    s.ui.scroll(0);
    const content = s.model.content();
    const v0 = s.model.version;
    s.model.setState({ ...COUNTER_STATE });
    s.model.setErrors([]);
    s.model.setChange(null);
    expect(s.model.version).toBe(v0);
    expect(s.model.content()).toBe(content);
    s.model.setState({ ...COUNTER_STATE, 'score.count': 13 });
    expect(s.model.version).toBeGreaterThan(v0);
    expect(s.model.content()).not.toBe(content);
  });

  it('takes whatever a frame holds', async () => {
    const s = await setup();
    for (const frame of [{}, { panel: 5 }, { state: 'x' }, { revision: 'no', panel: { version: 1, widgets: [{}] }, errors: 3 }, { panel: undefined, state: null }]) {
      expect(() => s.model.applyUi(frame)).not.toThrow();
      expect(() => s.ui.scroll(0)).not.toThrow();
    }
    for (const n of [Number.NaN, Number.POSITIVE_INFINITY]) {
      s.move(n, n);
      s.ui.press();
      s.ui.release();
      s.ui.scroll(n);
    }
    expect(s.window().scrollTop).toBe(0);
    expect(s.calls.onInput).not.toHaveBeenCalled();
  });

  it('works without anyone listening', async () => {
    const s = await setup();
    const model = new PanelModel(measure);
    model.applyUi({ panel: COUNTER_PANEL, state: COUNTER_STATE });
    for (const child of model.content().children) expect(child).toBeDefined();
    expect(s.keys().length).toBeGreaterThan(1);
  });

  it('has a close button only where there is something to close', async () => {
    const s = await setup();
    expect(s.keys()).toContain('host:close');
    s.model.setClosable(false);
    expect(s.keys()).not.toContain('host:close');
    s.model.setClosable(true);
    expect(s.keys()).toContain('host:close');
  });

  it('opens a host-owned provider/model/effort picker and fires callbacks', async () => {
    const s = await setup();
    s.model.setProviders({
      active: 'oc',
      providers: [
        { id: 'oc', name: 'OpenCode', transport: 'relay' },
        { id: 'pi', name: 'Pi', transport: 'relay' },
      ],
    });
    s.model.setAgent(
      readAgent({
        name: 'OpenCode',
        status: 'idle',
        provider_id: 'oc',
        model: { current: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
        effort: { current: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      }),
    );
    s.click('host:pick:provider');
    s.click('host:select:provider:pi');
    expect(s.calls.onSelectProvider).toHaveBeenCalledExactlyOnceWith('pi');
    s.click('host:pick:model');
    s.click('host:select:model:m2');
    s.click('host:pick:effort');
    s.click('host:select:effort:high');
    expect(s.calls.onSetConfig.mock.calls).toEqual([['model', 'm2'], ['effort', 'high']]);
  });
});

describe('PanelModel', () => {
  it('knows which answer can be read on it in full', () => {
    const model = new PanelModel(measure);
    model.applyUi({ panel: COUNTER_PANEL, state: COUNTER_STATE });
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

  it('shows the newest of what the agent says under its name', () => {
    const model = new PanelModel(measure);
    model.applyUi({ panel: COUNTER_PANEL, state: COUNTER_STATE });
    const line = (): { text: string; dim: boolean } => {
      const head = model.content().header![0] as { text: string; tone?: string };
      return { text: head.text, dim: head.tone === 'muted' };
    };
    const title = { text: 'game night', dim: true };
    expect(line()).toEqual(title);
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
    expect(line().text.endsWith('END')).toBe(true);
    expect(line().text).toHaveLength(REPLY_LINE_MAX);
    model.agentReply({ turn: 2, text: '', done: true });
    expect(line()).toEqual(title);
    model.setAgent(null);
    expect(line()).toEqual(title);
  });
});
