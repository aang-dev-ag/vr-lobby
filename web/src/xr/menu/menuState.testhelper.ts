import { EMPTY_VIEW } from '../../diag/diagnostics.ts';
import type { MenuState, SettingRow, SettingsMenu } from './types.ts';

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
      { key: 'sound.friend_volume', label: 'Your friend’s voice', kind: 'choice', value: '100', options: ['50', '100', '150'].map((v) => ({ value: v, name: `${v}%` })) },
      ...Array.from({ length: 9 }, (_, i) => ({ key: `screens.show.s${i}`, label: `Screen ${i}`, kind: 'toggle' as const, on: i === 1 })),
      { key: 'comfort.recentre', label: 'Recentre', kind: 'action' },
    ],
    roster: {
      instances: [
        ...Array.from({ length: 4 }, (_, i) => ({ id: `c${i + 1}`, name: `Scout ${i + 1}`, persona: 'Scout', of: 'scout', state: 'room' as const, talk: `c${i + 1}`, talking: i === 0, status: 'Working' })),
        ...Array.from({ length: 3 }, (_, i) => ({ id: `c${i + 5}`, name: `Scout ${i + 5}`, persona: 'Scout', of: 'scout', state: 'away' as const, about: 'Lamp colours' })),
      ],
      personas: [{ id: 'scout', name: 'Scout', shared: false, add: true, fixed: false, set: { voice: 'af_heart', character: 'Dry, brief', brain: 'Claude Code, usual model', allowed: 'Asks you first', tools: 'Room, 2 others', room: '4 here, 3 away' } }],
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

const TABS = ['Sound', 'Screens', 'Personas', 'Games', 'Moving', 'Graphics', 'Room', 'Setup', 'Network'].map((label) => ({ id: label.toLowerCase(), label }));

/** One of every kind of setting, and enough of them for several pages. */
const ROWS: readonly SettingRow[] = [
  { kind: 'heading', text: 'Your voice' },
  { kind: 'toggle', key: 'sound.microphone', label: 'Your microphone', on: true, says: 'They hear you' },
  { kind: 'choice', key: 'speech.stt.language', label: 'Language you speak', value: 'en', options: ['English', 'Deutsch', 'Français', 'Español', 'Italiano', 'Nederlands'].map((name) => ({ value: name.slice(0, 2).toLowerCase(), name })) },
  { kind: 'heading', text: 'What you hear' },
  { kind: 'choice', key: 'sound.friend_volume', label: 'Your friend’s volume', value: '100', options: ['50', '100', '150'].map((v) => ({ value: v, name: `${v}%` })) },
  { kind: 'number', key: 'comfort.height_cm', label: 'Your height', shown: '170 cm', down: '169', up: null, range: { value: 170, min: 100, max: 170, step: 1 } },
  { kind: 'text', key: 'profile.name', label: 'Your name', value: 'Alex', typing: false },
  { kind: 'text', key: 'pc.helper_address', label: 'Helper address', value: 'ws://localhost:1', typing: true },
  { kind: 'action', key: 'sound.restart', label: 'Restart sound', button: 'Restart' },
  { kind: 'action', key: 'room.leave_vr', label: 'Leave VR', button: 'Leave', twice: true },
  { kind: 'info', label: 'Bridge status', value: 'Connected' },
  { kind: 'heading', text: 'Voices' },
  { kind: 'choice', key: 'speech.tts.voice', label: 'Voice', value: 'v3', options: Array.from({ length: 23 }, (_, i) => ({ value: `v${i}`, name: `A voice with a long name ${i}` })) },
  ...Array.from({ length: 9 }, (_, i): SettingRow => ({ kind: 'toggle', key: `screens.show.s${i}`, label: `Show screen ${i}`, on: i === 1 })),
  { kind: 'heading', text: 'Last' },
];

/** The settings as the wrist menu has them for a player who keeps them all there: `where` says which of its pages. */
export function settingsMenu(where: 'first' | 'tab' | 'found' | 'searching' | 'nothing'): SettingsMenu {
  const base = { tabs: TABS, tab: null, query: '', searching: false, rows: ROWS, problem: '' };
  if (where === 'first') return { ...base, problem: 'Not changed: it is a number from 100 to 220' };
  if (where === 'tab') return { ...base, tab: TABS[1]! };
  if (where === 'found') return { ...base, query: 'my friend is too quiet', rows: ROWS.filter((r) => r.kind !== 'heading').map((r) => (r.kind === 'info' ? r : { ...r, note: 'Sound › What you hear' })) };
  if (where === 'searching') return { ...base, searching: true, rows: [] };
  return { ...base, query: 'xyzzy', rows: [] };
}
