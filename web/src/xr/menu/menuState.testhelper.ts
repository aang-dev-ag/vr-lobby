import { EMPTY_VIEW } from '../../diag/diagnostics.ts';
import type { MenuState } from './types.ts';

/** A lobby as the menu is told of it, with little going on; tests change what they are about. */
export function menuState(more: Partial<MenuState> = {}): MenuState {
  return {
    mic: { muted: false, paused: false },
    friend: { connected: false, name: 'Alex' },
    quick: [],
    talkLabel: 'Talk',
    talkStatus: '',
    talking: false,
    pictureLabel: 'Picture',
    pictureStatus: '',
    pictures: [],
    agent: { on: true, paired: true, link: 'connected', count: 1 },
    clipboard: { target: null, note: 'Click a text field or open a controllable screen', items: [] },
    diagnostics: EMPTY_VIEW,
    ...more,
  };
}

/** Everything at once: every button the menu can have is there. */
export function fullMenuState(): MenuState {
  return menuState({
    friend: { connected: true, name: 'A friend with quite a long name indeed' },
    dictation: { canUndo: true },
    quick: [
      { key: 'room.seats', label: 'Where you sit', kind: 'choice', value: 'co-watch', options: [{ value: 'co-watch', name: 'Side by side' }, { value: 'conversational', name: 'Face to face' }] },
      { key: 'sound.friend_volume', label: 'Your friend’s voice', kind: 'choice', value: '100', options: ['50', '100', '150'].map((v) => ({ value: v, name: `${v}%` })) },
      ...Array.from({ length: 9 }, (_, i) => ({ key: `screens.show.s${i}`, label: `Screen ${i}`, kind: 'toggle' as const, on: i === 1 })),
      { key: 'comfort.recentre', label: 'Recentre', kind: 'action' },
    ],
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
  });
}
