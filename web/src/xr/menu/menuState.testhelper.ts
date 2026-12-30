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
    savedGames: [],
    clipboard: { target: null, note: 'Click a text field or open a controllable screen', items: [] },
    screen: { status: '', sources: [], mouse: true, mouseStatus: '' },
    diagnostics: EMPTY_VIEW,
    settings: DEFAULT_COMFORT,
    ...more,
  };
}

/** Everything at once: every button the menu can have is there. */
export function fullMenuState(): MenuState {
  return menuState({
    friend: { connected: true, name: 'A friend with quite a long name indeed' },
    dictation: { canUndo: true },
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
    roster: {
      instances: [
        ...Array.from({ length: 4 }, (_, i) => ({ id: `c${i + 1}`, name: `Scout ${i + 1}`, persona: 'Scout', state: 'room' as const, talk: `c${i + 1}`, talking: i === 0, status: 'Working' })),
        ...Array.from({ length: 3 }, (_, i) => ({ id: `c${i + 5}`, name: `Scout ${i + 5}`, persona: 'Scout', state: 'away' as const, about: 'Lamp colours' })),
      ],
      personas: [{ id: 'scout', name: 'Scout', about: '4 in the room', shared: false, add: true, fixed: false }],
      friend: 'Alex',
      keeps: true,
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
