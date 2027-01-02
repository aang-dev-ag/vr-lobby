/**
 * The one look of everything drawn in the room: colours named by what they mean, the type scale and
 * the spacing. Lengths are logical pixels on a canvas `WINDOW_PX` across, which is `WINDOW_M` wide
 * in the room, seen from about 1.15 m: body text is then 24 mm per metre of distance, and nothing is
 * under 20 (docs/UI-COMPONENTS.md, "Look and place").
 */

export const FONT_FAMILY = '-apple-system, "Segoe UI", Roboto, sans-serif';
export const MONO_FONT_FAMILY = 'ui-monospace, Menlo, "Cascadia Mono", Consolas, "Roboto Mono", monospace';

export const WINDOW_PX = 1024;
export const WINDOW_M = 0.75;
/** A board that stands on the floor (standingBoard.ts). */
export const BOARD_M = { width: 0.96, height: 1.08 } as const;

export const PALETTE = {
  ink: '#eaf3fc',
  muted: 'rgba(186, 212, 238, 0.85)',
  accent: '#7dd3fc',
  good: '#34d399',
  warn: '#fbbf24',
  bad: '#f87171',
  panel: 'rgba(10, 18, 30, 0.96)',
  card: '#152438',
  button: '#22384f',
  primary: '#0c5d8a',
  dangerFill: '#8f2424',
  hover: '#2f5273',
  pressed: '#3d6f9a',
  line: 'rgba(186, 212, 238, 0.25)',
  track: '#475569',
  outline: '#ffffff',
  scrim: 'rgba(5, 10, 18, 0.86)',
  modal: '#101d30',
  /** Behind a label or a sign on a thing in the room: a little of what is behind it shows. */
  tag: 'rgba(11, 22, 38, 0.78)',
  /** The line round such a face when it has nothing to say. */
  edge: 'rgba(125, 211, 252, 0.5)',
  /** Whose something is: this player's, or the friend's. */
  own: '#9fe3ff',
  friend: '#d6c8ff',
  /** Over a control that has no face of its own: pointed at, and held. */
  tint: 'rgba(125, 211, 252, 0.12)',
  tintStrong: 'rgba(125, 211, 252, 0.24)',
  /** Selected text inside a `Field`. */
  selection: 'rgba(56, 189, 248, 0.42)',
  /** The face of a control while what it stands for goes on. */
  on: '#14532d',
  /** What stands on the floor is solid: nothing shows through it. */
  board: '#0a121e',
  post: '#1e3a56',
  /** In a conversation: who speaks, and what an agent thought. */
  agentName: '#5eead4',
  userName: '#93c5fd',
  thought: 'rgba(196, 181, 253, 0.85)',
  /** What is another player's. */
  other: '#c4b5fd',
} as const;

/** How something is coloured, by what it says. */
export type Tone = 'plain' | 'muted' | 'accent' | 'good' | 'warn' | 'bad';

export const TONES: readonly Tone[] = ['plain', 'muted', 'accent', 'good', 'warn', 'bad'];

export const toneColor = (tone: Tone): string => (tone === 'plain' ? PALETTE.ink : PALETTE[tone]);

export interface Font {
  size: number;
  weight: number;
  line: number;
}

export const TYPE = {
  /** The smallest there is. */
  small: { size: 32, weight: 500, line: 42 },
  label: { size: 34, weight: 600, line: 44 },
  body: { size: 38, weight: 500, line: 50 },
  button: { size: 38, weight: 600, line: 50 },
  title: { size: 46, weight: 600, line: 58 },
  value: { size: 88, weight: 600, line: 98 },
  /** A number that is what a card is about, and one that is its headline. */
  display: { size: 112, weight: 600, line: 122 },
  figure: { size: 64, weight: 600, line: 76 },
} as const satisfies Record<string, Font>;

/**
 * The type of a dense panel held close, such as the wrist menu (960 px across 0.3 m, read from half a
 * metre): its letters are smaller on the canvas than a window's and as large to the eye.
 */
export const DENSE_TYPE = {
  heading: { size: 22, weight: 700, line: 28 },
  /** Advice and the names of graphs. */
  tiny: { size: 24, weight: 500, line: 30 },
  /** What is going on, under a label; a note. */
  small: { size: 26, weight: 500, line: 32 },
  /** A value, the name of a tab or a tile. */
  strong: { size: 26, weight: 600, line: 40 },
  choice: { size: 28, weight: 600, line: 34 },
  label: { size: 32, weight: 600, line: 36 },
  title: { size: 34, weight: 600, line: 42 },
} as const satisfies Record<string, Font>;

export const SPACE = { pad: 36, gap: 18, cardPad: 26, radius: 22, panelRadius: 36, button: 92, row: 76 } as const;
