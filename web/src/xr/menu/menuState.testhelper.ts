import { EMPTY_VIEW } from '../../diag/diagnostics.ts';
import { DEFAULT_COMFORT } from '../comfort.ts';
import type { MenuState } from './types.ts';

/** A lobby as the menu is told of it, with little going on; tests change what they are about. */
export function menuState(more: Partial<MenuState> = {}): MenuState {
  return {
    mic: { muted: false, paused: false },
    friend: { connected: false, name: 'Alex' },
    layout: 'co-watch',
    gameTable: false,
    gamesLabel: 'Load games',
    gamesStatus: '',
    helperLabel: 'Helper',
    helperStatus: '',
    bridge: { note: 'Turn your agent on', config: null },
    talkLabel: 'Talk',
    talkStatus: '',
    talking: false,
    pictureLabel: 'Picture',
    pictureStatus: '',
    pictures: [],
    agent: { on: true, paired: true, link: 'connected', count: 1 },
    voices: false,
    agentTarget: 'Agent',
    callLabel: 'Call agent',
    newLabel: null,
    savedGames: [],
    agentConfig: { providers: [{ id: 'p1', name: 'One', active: true }], busy: false },
    clipboard: { target: null, note: 'Click a text field or open a controllable screen', items: [] },
    screen: { status: '', sources: [], mouse: true, mouseStatus: '' },
    diagnostics: EMPTY_VIEW,
    settings: DEFAULT_COMFORT,
    ...more,
  };
}

/** Everything at once: every button the menu can have is there. */
export function fullMenuState(): MenuState {
  const options = (name: string) => Array.from({ length: 9 }, (_, i) => ({ value: `${name}${i}`, name: `${name} ${i}` }));
  return menuState({
    friend: { connected: true, name: 'A friend with quite a long name indeed' },
    dictation: { canUndo: true },
    newLabel: 'New agent',
    bridge: {
      note: '',
      assistant: { running: true },
      config: {
        problem: 'config.toml was not taken',
        facts: Array.from({ length: 14 }, (_, i) => ({ label: `Fact ${i}`, value: 'value' })),
        settings: Array.from({ length: 9 }, (_, i) => ({
          key: `k${i}`,
          label: `Setting ${i}`,
          value: 'v0',
          options: Array.from({ length: 9 }, (_, j) => ({ value: `v${j}`, name: `Value ${j}` })),
        })),
      },
    },
    savedGames: Array.from({ length: 6 }, (_, i) => ({ title: `Game ${i}`, running: i === 1 })),
    agentConfig: {
      providers: [{ id: 'p1', name: 'One', active: true }, { id: 'p2', name: 'Two', active: false }],
      model: { current: 'm7', currentLabel: 'm 7', options: options('m') },
      effort: { current: 'e0', currentLabel: 'e 0', options: options('e') },
      busy: false,
    },
    clipboard: {
      target: 'Work PC',
      note: '',
      items: [
        {
          id: 'h0',
          text: 'Please review the longer dictated message carefully so we can verify that word wrapping across multiple lines stays cleanly inside the detail view without clipping buttons or overflowing the wrist panel canvas.',
          where: 'Work PC',
          at: '10:42',
        },
        ...Array.from({ length: 6 }, (_, i) => ({
          id: `h${i + 1}`,
          text: `Dictated entry ${i + 1}`,
          where: 'Agent',
          at: `10:3${i}`,
        })),
      ],
    },
    pictures: Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, at: `10:4${i}`, attached: i === 0 })),
    screen: { status: 'Choose a screen', sources: Array.from({ length: 7 }, (_, i) => ({ id: `s${i}`, label: `Screen ${i}`, state: 'off' as const })), mouse: true, mouseStatus: 'On' },
  });
}
