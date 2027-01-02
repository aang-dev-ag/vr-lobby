import { asGuest } from '../../ui/guest.ts';
import { describe, expect, it, vi } from 'vitest';
import { button, fakeStorage, harness, widget } from './fakes.testhelper.ts';
import { MAX_INPUTS_PER_SECOND, MAX_INVOKES_IN_FLIGHT } from './state.ts';

const timer = widget(
  button('start', { kind: 'timer.start', key: 't', seconds: 10 }),
  button('pause', { kind: 'timer.pause', key: 't' }),
  button('reset', { kind: 'timer.reset', key: 't', seconds: 5 }),
  button('add', { kind: 'state.add', key: 't.total', value: 1 }),
);

describe('timers', () => {
  it('counts, pauses, resets and ends by the clock', async () => {
    const h = await harness();
    await h.ok('panel_set', { id: 'w', doc: timer });
    h.press('start');
    expect(h.state()).toMatchObject({ 't.remaining': 10, 't.running': true });
    h.clock.advance(2500);
    expect(h.state()['t.remaining']).toBe(8);
    h.press('pause');
    h.clock.advance(5000);
    expect(h.state()).toMatchObject({ 't.remaining': 8, 't.running': false });
    expect(h.clock.pending).toBe(0);
    h.press('start');
    h.clock.advance(8000);
    expect(h.state()).toMatchObject({ 't.remaining': 0, 't.running': false, 't.done': true });
    h.press('reset');
    expect(h.state()).toMatchObject({ 't.remaining': 5, 't.total': 5, 't.done': false });
    h.press('add');
    expect((await h.ok('panel_get')).refused_actions.at(-1)).toMatchObject({ kind: 'state.add', node: 'add' });
    expect(h.errors).toEqual([]);
  });

  it('goes on from its deadline after a reload', async () => {
    const storage = fakeStorage();
    const first = await harness({ storage });
    await first.ok('panel_set', { id: 'w', doc: timer });
    first.press('start');
    await first.host.flushed();
    first.host.dispose();
    expect(first.clock.pending).toBe(0);

    const second = await harness({ storage });
    // The fake clock starts over at the same time, so nothing has passed yet.
    expect(second.state()['t.remaining']).toBe(10);
    second.clock.advance(4000);
    expect(second.state()['t.remaining']).toBe(6);
    second.host.dispose();

    const stored = storage.panels.get('c1')!.panel as { timers: Record<string, number> };
    stored.timers.t = 0;
    const late = await harness({ storage });
    expect(late.state()).toMatchObject({ 't.done': true, 't.remaining': 0, 't.running': false });
  });

  it('keeps legacy number timers plain and fires optional wake text once across reloads', async () => {
    const storage = fakeStorage();
    const onTimerWake = vi.fn();
    const first = await harness({ storage, onTimerWake });
    await first.ok('panel_set', {
      id: 'w',
      doc: widget(
        button('plain', { kind: 'timer.start', key: 'p', seconds: 5 }),
        button('wake', { kind: 'timer.start', key: 't', seconds: 5, wake: 'Tea is ready' }),
        button('nowake', { kind: 'timer.start', key: 't', seconds: 5 }),
        button('pause', { kind: 'timer.pause', key: 't' }),
        button('reset', { kind: 'timer.reset', key: 't', seconds: 5 }),
      ),
    });

    // Without wake, timerRecord stays plain number | null.
    first.press('plain');
    await first.host.flushed();
    const plainTimers = (storage.panels.get('c1')!.panel as { timers: Record<string, unknown> }).timers;
    expect(typeof plainTimers.p).toBe('number');

    // Start with wake, pause, resume with wake, finish -> fires once.
    first.press('wake');
    first.clock.advance(2000);
    first.press('pause');
    first.clock.advance(5000);
    expect(onTimerWake).not.toHaveBeenCalled();
    first.press('wake');
    first.clock.advance(3000);
    expect(onTimerWake).toHaveBeenCalledExactlyOnceWith('c1', { key: 't', text: 'Tea is ready', player: 'mine' });

    // Starting with wake then resetting clears wake.
    first.press('wake');
    first.press('reset');
    first.press('nowake');
    first.clock.advance(5000);
    expect(onTimerWake).toHaveBeenCalledTimes(1);

    // Replacing a paused wake timer with timer.start without wake clears wake.
    first.press('wake');
    first.press('pause');
    first.press('nowake');
    first.clock.advance(5000);
    expect(onTimerWake).toHaveBeenCalledTimes(1);

    // Persists wake across reload while running, and fires once if expired while closed.
    first.press('wake');
    await first.host.flushed();
    const saved = storage.panels.get('c1')!.panel as { timers: Record<string, unknown> };
    expect(saved.timers.t).toMatchObject({ wake: 'Tea is ready' });
    first.host.dispose();

    // first.clock is at 1_020_000 when wake is set (deadline 1_025_000), while midReload starts at 1_000_000.
    const midReload = await harness({ storage, onTimerWake });
    midReload.clock.advance(24_999);
    expect(onTimerWake).toHaveBeenCalledTimes(1);
    midReload.clock.advance(1);
    expect(onTimerWake).toHaveBeenCalledTimes(2);
    midReload.host.dispose();

    // Expired while closed: fires once on load and clears from storage.
    const expired = storage.panels.get('c1')!.panel as { timers: Record<string, unknown> };
    expired.timers.t = { deadline: 0, wake: 'Steeped!' };
    const afterExpiry = await harness({ storage, onTimerWake });
    await afterExpiry.host.flushed();
    expect(onTimerWake).toHaveBeenLastCalledWith('c1', { key: 't', text: 'Steeped!', player: 'mine' });
    expect(onTimerWake).toHaveBeenCalledTimes(3);
    expect((storage.panels.get('c1')!.panel as { timers: Record<string, unknown> }).timers.t).toBeNull();
    afterExpiry.host.dispose();

    const again = await harness({ storage, onTimerWake });
    expect(onTimerWake).toHaveBeenCalledTimes(3);
    again.host.dispose();

    // What the friend started is still theirs after a reload.
    const friends = await harness({ storage, onTimerWake });
    asGuest(() => friends.press('wake'));
    await friends.host.flushed();
    friends.host.dispose();
    const later = await harness({ storage, onTimerWake });
    later.clock.advance(60_000);
    expect(onTimerWake).toHaveBeenLastCalledWith('c1', { key: 't', text: 'Tea is ready', player: 'friend' });
    later.host.dispose();
  });
});

describe('sendUiInput', () => {
  it('sets what a toggle and a slider are bound to, checked and stepped', async () => {
    const h = await harness();
    await h.ok('panel_set', {
      id: 'w',
      doc: widget({ type: 'toggle', id: 'mute', bind: 'm' }, { type: 'slider', id: 'volume', bind: 'v', min: 0, max: 1, step: 0.1 }),
    });
    h.press('mute', true);
    h.press('volume', 0.3000001);
    expect(h.state()).toMatchObject({ m: true, v: 0.3 });
    h.press('volume', 7);
    expect(h.state().v).toBe(1);
    h.press('mute', 1);
    expect(h.state().m).toBe(true);
    h.press('nothing');
    expect((await h.ok('panel_get')).refused_actions).toHaveLength(2);
    await h.host.flushed();
    expect(h.storage.panels.get('c1')!.state).toEqual({ m: true, v: 1 });
  });

  it('sends the panel again for a stale revision and does nothing', async () => {
    const h = await harness();
    await h.ok('panel_set', { id: 'w', doc: widget(button('up', { kind: 'state.add', key: 'n', value: 1 })) });
    const count = h.frames.length;
    expect(h.host.sendUiInput({ revision: 0, widget: 'w', node: 'up' })).toBe(true);
    expect(h.frames).toHaveLength(count + 1);
    expect(h.frames.at(-1)).toHaveProperty('panel');
    expect(h.state().n).toBeUndefined();
  });

  it('is false with no panel there', async () => {
    const h = await harness();
    h.host.front(null);
    expect(h.host.sendUiInput({ revision: 0, widget: 'w', node: 'up' })).toBe(false);
    expect(h.frames.at(-1)).toMatchObject({ panel: null, state: {} });
  });

  it('refuses a flood', async () => {
    const h = await harness();
    await h.ok('panel_set', { id: 'w', doc: widget(button('up', { kind: 'state.add', key: 'n', value: 1 })) });
    for (let i = 0; i < MAX_INPUTS_PER_SECOND + 5; i++) h.press('up');
    expect(h.state().n).toBe(MAX_INPUTS_PER_SECOND);
    h.clock.advance(1000);
    h.press('up');
    expect(h.state().n).toBe(MAX_INPUTS_PER_SECOND + 1);
  });

  it('asks for a turn at most every 2 seconds, and stops it', async () => {
    const prompt = vi.fn(() => true);
    const cancel = vi.fn();
    const h = await harness({ prompt, cancel });
    await h.ok('panel_set', { id: 'w', doc: widget(button('ask', { kind: 'prompt', text: 'hi' }), button('stop', { kind: 'agent.cancel' })) });
    h.press('ask');
    h.press('ask');
    expect(prompt).toHaveBeenCalledExactlyOnceWith('hi', { convo: 'c1' });
    h.clock.advance(2000);
    h.press('ask');
    expect(prompt).toHaveBeenCalledTimes(2);
    h.press('stop');
    expect(cancel).toHaveBeenCalledExactlyOnceWith('c1');
  });

  it('sends only allowed page ops, bounds those in flight, and notes failures', async () => {
    let fail: (error: Error) => void = () => {};
    const invoke = vi.fn(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const h = await harness({ invoke });
    const clear = widget(button('go', { kind: 'world.invoke', op: 'clear', args: {} }));
    expect(await h.refusal('panel_set', { id: 'w', doc: clear })).toContain('op: must be one of');
    await h.ok('panel_set', { id: 'w', doc: widget(button('go', { kind: 'world.invoke', op: 'spawn', args: { spec: {} } })) });
    for (let i = 0; i < MAX_INVOKES_IN_FLIGHT + 1; i++) h.press('go');
    expect(invoke).toHaveBeenCalledTimes(MAX_INVOKES_IN_FLIGHT);
    expect(invoke).toHaveBeenCalledWith('spawn', { spec: {} }, { convo: 'c1' });
    fail(new Error('no room'));
    await new Promise((done) => setTimeout(done, 0));
    expect((await h.ok('panel_get')).refused_actions.at(-1)).toMatchObject({ message: 'spawn failed: no room' });
    h.press('go');
    expect(invoke).toHaveBeenCalledTimes(MAX_INVOKES_IN_FLIGHT + 1);
  });
});

describe('keep and undo', () => {
  const label = (words: string) => widget({ type: 'label', text: words });

  it('offers what a turn changed, keeps it over a reload, and undoes it', async () => {
    const storage = fakeStorage();
    const first = await harness({ storage });
    await first.ok('panel_set', { id: 'w', doc: label('before') });
    first.host.beginTurn('c1');
    await first.ok('panel_set', { id: 'w', doc: label('after') });
    await first.ok('panel_set', { id: 'x', doc: label('new') });
    first.host.endTurn('c1');
    expect(first.changes.at(-1)).toMatchObject({ label: 'Added the x widget, updated the w widget' });
    await first.host.flushed();
    expect(storage.panels.get('c1')!.before).toMatchObject({ panel: { files: { 'widgets/w.json': label('before') } } });

    const second = await harness({ storage });
    expect(second.host.agentChange).toEqual(first.changes.at(-1));
    expect(second.host.resolveChange('undo')).toBe(true);
    expect(second.changes.at(-1)).toBeNull();
    expect((await second.ok('panel_get')).documents).toEqual({ 'widgets/w.json': label('before') });
    expect(second.host.resolveChange('undo')).toBe(false);
    await second.host.flushed();
    expect(storage.panels.get('c1')!.before).toBeUndefined();
  });

  it('keeps, and offers nothing for a turn that changed nothing', async () => {
    const h = await harness();
    h.host.beginTurn('c1');
    h.host.endTurn('c1');
    expect(h.host.agentChange).toBeNull();
    expect(h.changes.filter(Boolean)).toEqual([]);
    h.host.beginTurn('c1');
    await h.ok('panel_set', { id: 'w', doc: label('x') });
    h.host.endTurn('c1');
    expect(h.host.resolveChange('keep')).toBe(true);
    expect(h.host.agentChange).toBeNull();
    expect((await h.ok('panel_get')).widgets).toHaveLength(1);
  });

  it('counts a turn the reload cut off', async () => {
    const storage = fakeStorage();
    const first = await harness({ storage });
    first.host.beginTurn('c1');
    await first.ok('panel_set', { id: 'w', doc: label('x') });
    await first.host.flushed();
    const second = await harness({ storage });
    expect(second.host.agentChange).toMatchObject({ label: 'Added the w widget' });
  });

  it('takes a turn that starts before the panel is read in order', async () => {
    const h = await harness();
    h.host.beginTurn('c2');
    await h.call('panel_set', { id: 'w', doc: label('x') }, { id: 's3', bridge: '', tag: 'c2' });
    h.host.endTurn('c2');
    h.host.front('c2');
    await h.host.flushed();
    expect(h.host.agentChange).toMatchObject({ label: 'Added the w widget' });
  });
});

describe('conversations', () => {
  it('shows only the one in front, and never takes a press of another', async () => {
    const h = await harness();
    await h.ok('panel_set', { id: 'w', doc: widget(button('up', { kind: 'state.add', key: 'n', value: 1 })) });
    const stale = h.frames.at(-1)!.revision;
    const other = { id: 's3', bridge: '', tag: 'c2' };
    const count = h.frames.length;
    await h.call('panel_set', { id: 'w', doc: widget(button('up', { kind: 'state.add', key: 'm', value: 1 })) }, other);
    expect(h.frames).toHaveLength(count);
    h.host.front('c2');
    expect(h.frames.at(-1)!.revision).not.toBe(stale);
    h.host.sendUiInput({ revision: stale, widget: 'w', node: 'up' });
    expect(h.state()).toEqual({});
  });

  it('does not overwrite a panel it could not read', async () => {
    const storage = fakeStorage();
    const put = vi.spyOn(storage, 'put');
    vi.spyOn(storage, 'get').mockRejectedValue(new Error('blocked'));
    const h = await harness({ storage });
    expect(await h.refusal('panel_get')).toContain('could not be read');
    expect(put).not.toHaveBeenCalled();
    expect(h.errors.length).toBeGreaterThan(0);
  });
});
