import type { Tone } from './theme.ts';

/**
 * The one vocabulary for what somebody or something is doing: a drawn icon, a word and a tone. An
 * activity is a string, not a closed set: a newer program's activity that is not known here still shows,
 * in its own words and with a plain icon (docs/UI-COMPONENTS.md, "Rules of the library").
 */

export type StatusIcon = 'mic' | 'dots' | 'eye' | 'search' | 'pencil' | 'play' | 'down' | 'sound' | 'alert' | 'check' | 'cross' | 'link' | 'muted' | 'keys' | 'dot';

export interface StatusLook {
  word: string;
  tone: Tone;
  icon: StatusIcon;
}

const LOOKS: Readonly<Record<string, StatusLook>> = {
  listening: { word: 'Listening', tone: 'bad', icon: 'mic' },
  transcribing: { word: 'Writing it down', tone: 'accent', icon: 'dots' },
  typing: { word: 'Typing', tone: 'accent', icon: 'keys' },
  thinking: { word: 'Thinking', tone: 'accent', icon: 'dots' },
  reading: { word: 'Reading', tone: 'accent', icon: 'eye' },
  searching: { word: 'Searching', tone: 'accent', icon: 'search' },
  editing: { word: 'Editing', tone: 'accent', icon: 'pencil' },
  running: { word: 'Running', tone: 'accent', icon: 'play' },
  fetching: { word: 'Fetching', tone: 'accent', icon: 'down' },
  speaking: { word: 'Speaking', tone: 'good', icon: 'sound' },
  'needs-you': { word: 'Needs you', tone: 'warn', icon: 'alert' },
  done: { word: 'Done', tone: 'good', icon: 'check' },
  problem: { word: 'Problem', tone: 'bad', icon: 'cross' },
  connecting: { word: 'Connecting', tone: 'muted', icon: 'link' },
  muted: { word: 'Muted', tone: 'muted', icon: 'muted' },
};

export const STATUS_ACTIVITIES: readonly string[] = Object.keys(LOOKS);

export function statusLook(activity: string): StatusLook {
  const key = activity.trim().toLowerCase().replace(/[ _]+/g, '-');
  return Object.hasOwn(LOOKS, key) ? LOOKS[key]! : { word: activity, tone: 'muted', icon: 'dot' };
}
