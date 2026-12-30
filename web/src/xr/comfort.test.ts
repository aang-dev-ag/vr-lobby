import { describe, expect, it } from 'vitest';
import { teleportArc } from '../scene/comfortFx.ts';
import { DEFAULT_COMFORT, HEIGHT_MAX_CM, changeComfort, parseComfort } from './comfort.ts';
import { EMPTY_VIEW } from '../diag/diagnostics.ts';
import { INITIAL_UI, layoutMenu, type MenuUi } from './menu/pages.ts';
import { menuState } from './menu/menuState.testhelper.ts';
import type { MenuTarget } from './menu/types.ts';

describe('comfort settings', () => {
  it('start as the defaults, whatever nonsense is stored', () => {
    for (const stored of ['', 'x', 'null', '7', '{"turn":"spin","heightCm":"9"}']) expect(parseComfort(stored)).toEqual(DEFAULT_COMFORT);
    expect(parseComfort('{"turn":"smooth","later":true,"heightCm":900}')).toEqual({ ...DEFAULT_COMFORT, turn: 'smooth', heightCm: HEIGHT_MAX_CM });
  });

  it('change by the menu, and ignore what there is no choice for', () => {
    const smooth = changeComfort(DEFAULT_COMFORT, 'turn', 'smooth');
    expect(smooth.turn).toBe('smooth');
    expect(changeComfort(smooth, 'turn', 'spin')).toEqual(smooth);
    expect(changeComfort(smooth, 'toString', 'x')).toEqual(smooth);
    const reversed = changeComfort(DEFAULT_COMFORT, 'wristTurn', 'reversed');
    expect(reversed.wristTurn).toBe('reversed');
    expect(parseComfort(JSON.stringify(reversed))).toEqual(reversed);
    expect(changeComfort(reversed, 'wristTurn', 'sideways')).toEqual(reversed);
    const up = changeComfort(changeComfort(DEFAULT_COMFORT, 'height', 'up'), 'height', 'up');
    expect(up.heightCm).toBe(10);
    expect(changeComfort(up, 'height', 'down').heightCm).toBe(5);
    expect(changeComfort(up, 'height', 'zero').heightCm).toBe(0);
    expect(parseComfort(JSON.stringify(up))).toEqual(up);
  });
});

describe('teleport arc', () => {
  it('ends on the floor, ahead of the hand', () => {
    const points = teleportArc([1, 1.2, 0], [0, 0, -1])!;
    const [x, y, z] = points[points.length - 1];
    expect([x, y]).toEqual([1, 0]);
    expect(z).toBeLessThan(-1);
    expect(z).toBeGreaterThan(-6);
  });

  it('is none when it starts under the floor', () => {
    expect(teleportArc([0, -0.1, 0], [0, 0, -1])).toBeNull();
  });
});

describe('wrist menu settings page', () => {
  const targets = (tab: MenuUi['settingsTab'], settings = DEFAULT_COMFORT): MenuTarget[] =>
    layoutMenu('settings', { ...INITIAL_UI, settingsTab: tab }, { ...menuState(), settings, diagnostics: EMPTY_VIEW }, 'synthwave', { worn: true, diagReady: true }).flatMap((w) => (w.target ? [w.target] : []));

  it('has every choice of each tab where it can be pressed', () => {
    const tabs: Record<MenuUi['settingsTab'], MenuTarget[]> = {
      moving: ['settings_tab:comfort', 'setting:turn:smooth', 'setting:snapDeg:90', 'setting:move:teleport', 'setting:moveSpeed:fast', 'setting:direction:hand', 'setting:sticks:right', 'setting:wristTurn:normal', 'setting:wristTurn:reversed'],
      comfort: ['settings_tab:moving', 'setting:vignette:strong', 'setting:blink:on', 'setting:height:up', 'setting:space:on', 'comfort_reset'],
      sound: ['settings_tab:moving', 'setting:announce:off', 'setting:announceVolume:25', 'setting:announceVolume:150'],
    };
    for (const tab of ['moving', 'comfort', 'sound'] as const) {
      for (const target of tabs[tab]) expect(targets(tab)).toContain(target);
    }
  });

  it('offers a turning speed instead of an angle while turning is smooth', () => {
    const smooth = changeComfort(DEFAULT_COMFORT, 'turn', 'smooth');
    expect(targets('moving')).not.toContain('setting:turnSpeed:fast');
    expect(targets('moving', smooth)).toContain('setting:turnSpeed:fast');
    expect(targets('moving', smooth)).not.toContain('setting:snapDeg:30');
  });
});
