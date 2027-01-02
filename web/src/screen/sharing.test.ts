import { describe, expect, it } from 'vitest';
import type { LocalScreen } from './localScreens.ts';
import { bridgeScreenId } from './localScreens.ts';
import { createSharing } from './sharing.ts';
import { soundSwitch } from './soundSwitch.ts';

/** A PC whose bridge has `sources`, and in whose room `captured` windows stand. */
function pc({ sources = ['d1', 'd2'], captured = [] as string[], last = '', vr = true, bridge = 'off' as string | null } = {}) {
  const log: string[] = [];
  const shared = new Map<string, boolean>();
  const wanted = new Set<string>();
  let windows = captured.map((id) => ({ id, label: id }) as LocalScreen);
  let kept = last;
  const now = { bridge, captured: false, waits: false, away: [] as string[], picking: null as string | null };
  const isShared = (id: string): boolean => shared.get(id) ?? true;
  const flip = (id: string): void => {
    shared.set(id, !isShared(id));
  };
  const sharing = createSharing({
    screens: {
      get all() {
        return [...windows, ...[...wanted].map((id) => ({ id: bridgeScreenId(id), label: `Desktop ${id}`, forwarded: true, sourceId: id }) as LocalScreen)];
      },
      isHere: (id) => !now.away.includes(id),
      prefs: (id) => ({ shared: isShared(id) }) as never,
      toggleShared: flip,
    },
    sources: () => sources.map((id) => ({ id, label: `Desktop ${id}`, state: wanted.has(id) ? 'shown' : 'off' })),
    toggleSource: (id) => {
      if (!wanted.delete(id)) wanted.add(id);
    },
    toggleShared: flip,
    last: { read: () => kept, write: (ids) => (kept = ids) },
    sound: {
      captured: () => now.captured,
      stop: () => (now.captured = false),
      start: () => (vr ? null : () => (now.captured = true)),
      pick: () => log.push('pick'),
      pickLine: () => now.picking,
      bridge: () => now.bridge,
      setBridge: (value) => (now.bridge = value),
      waits: () => now.waits,
      take: () => ((now.waits = false), log.push('take')),
    },
    setUp: () => log.push('setup'),
  });
  return { sharing, log, shared, wanted, now, close: () => (windows = []) };
}

describe('the switch that shares the screen', () => {
  it('shows the first screen the first time, and those shared last from then on', () => {
    const { sharing, wanted } = pc();
    expect(sharing.screen.on()).toBe(false);
    sharing.screen.set(true);
    expect([...wanted]).toEqual(['d1']);
    expect(sharing.screen.line()).toBe('They see Desktop d1');
    wanted.clear();
    wanted.add('d2');
    sharing.screen.set(false);
    expect([...wanted]).toEqual([]);
    expect(sharing.screen.line()).toBe('Nobody sees it');
    sharing.screen.set(true);
    expect([...wanted]).toEqual(['d2']);
  });

  it('shares a screen that was made private, and says so while only its player sees it', () => {
    const { sharing, shared, wanted } = pc();
    shared.set(bridgeScreenId('d1'), false);
    wanted.add('d1');
    expect(sharing.screen.on()).toBe(false);
    expect(sharing.screen.line()).toBe('Only you see it');
    sharing.screen.set(true);
    expect(sharing.screen.on()).toBe(true);
    expect([...wanted]).toEqual(['d1']);
  });

  it('is off while the screen stands in another room, and says how to bring it', () => {
    const { sharing, now } = pc({ sources: [], captured: ['c1'] });
    now.away = ['c1'];
    expect(sharing.screen.on()).toBe(false);
    expect(sharing.screen.line()).toBe('It is in another room: press to bring it');
  });

  it('keeps a window the browser captures in the room, since VR has no picker to get it back', () => {
    const { sharing, shared } = pc({ sources: [], captured: ['c1'] });
    sharing.screen.set(false);
    expect(shared.get('c1')).toBe(false);
    sharing.screen.set(true);
    expect(shared.get('c1')).toBe(true);
  });

  it('opens the setup where there is nothing to share', () => {
    const { sharing, log } = pc({ sources: [] });
    expect(sharing.screen.line()).toBe('Press to set it up');
    sharing.screen.set(true);
    expect(log).toEqual(['setup']);
  });
});

describe('the switch that shares the sound', () => {
  it('uses the bridge in VR and the browser’s own capture outside it', () => {
    const vr = pc();
    vr.sharing.sound.set(true);
    expect(vr.now.bridge).toBe('on');
    expect(vr.log).toEqual(['take']);
    expect(vr.sharing.sound.line()).toBe('Heard once you share a screen');
    vr.sharing.screen.set(true);
    expect(vr.sharing.sound.line()).toBe('They hear your PC');
    const flat = pc({ vr: false });
    flat.sharing.sound.set(true);
    expect(flat.now).toMatchObject({ captured: true, bridge: 'off' });
    flat.sharing.sound.set(false);
    expect(flat.sharing.sound.on()).toBe(false);
  });

  it('comes back to another PC’s sound where that was the one', () => {
    const { sharing, now } = pc({ bridge: 'here' });
    sharing.sound.set(false);
    expect(now.bridge).toBe('off');
    sharing.sound.set(true);
    expect(now.bridge).toBe('here');
  });

  it('is off while the friend’s PC is the one heard, and then takes it over', () => {
    const { sharing, now, log } = pc({ bridge: 'on' });
    now.waits = true;
    expect(sharing.sound.on()).toBe(false);
    expect(sharing.sound.line()).toBe('Their PC is heard now');
    sharing.sound.set(true);
    expect(sharing.sound.on()).toBe(true);
    expect(log).toEqual(['take']);
  });

  it('opens the setup without a bridge', () => {
    const { sharing, log } = pc({ bridge: null });
    sharing.sound.set(true);
    expect(log).toEqual(['setup']);
  });
});

describe('the sound in the gizmo of a screen', () => {
  const press = (sharing: ReturnType<typeof pc>['sharing'], to: boolean): void => {
    const toggle = soundSwitch(sharing.sound)[0]!;
    if (toggle.kind === 'toggle') toggle.set?.(to);
  };

  it.each([true, false])('always opens the browser’s list, whatever the bridge sends (in VR: %s)', (vr) => {
    for (const bridge of [null, 'off', 'on']) {
      const { sharing, log, now } = pc({ bridge, vr });
      expect(soundSwitch(sharing.sound)[0]).toMatchObject({ value: false });
      press(sharing, true);
      expect(log).toEqual(['pick']);
      expect(now.bridge).toBe(bridge);
    }
  });

  it('has the list one press away while something is shared, and is silent once off', () => {
    const { sharing, log, now } = pc({ bridge: 'on' });
    now.captured = true;
    const button = soundSwitch(sharing.sound).at(-1)!;
    if (button.kind === 'button') button.press?.();
    expect(log).toEqual(['pick']);
    press(sharing, false);
    expect(now).toMatchObject({ captured: false, bridge: 'off' });
  });

  it('stops what was picked, and says how picking goes', () => {
    const { sharing, now } = pc({ bridge: null });
    now.captured = true;
    expect(soundSwitch(sharing.sound)[0]).toMatchObject({ label: 'Share sound', value: true });
    press(sharing, false);
    expect(now.captured).toBe(false);
    now.picking = 'Pick it in the list';
    expect(soundSwitch(sharing.sound)[1]).toMatchObject({ kind: 'note', label: 'Pick it in the list' });
  });
});
