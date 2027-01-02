/** The microphone and the talk control: at the bottom of every page, and wherever a player puts them on a menu of their own. */
import { GAP, button } from './cells.ts';
import type { MenuState } from './types.ts';
import type { Rect, Widget } from './widgets.ts';

const SIDE_W = 130;
const SIDE_NARROW_W = 104;
/** Two buttons over each other need this much to be hit. */
const STACK_MIN_H = 104;
/** Less than this leaves no room for Undo and Clear side by side with the talk control. */
const TALK_MIN_W = 220;

export function micButton(rect: Rect, { mic }: MenuState): Widget {
  return button(rect, 'mic', mic.paused ? 'Voice paused' : mic.muted ? 'Mic muted' : 'Mic on', {
    status: mic.paused ? 'A game has your mic' : mic.muted ? 'Press to unmute' : 'Press to mute',
    tone: mic.paused || mic.muted ? 'off' : 'plain',
    center: true,
  });
}

/** Once something was dictated, with Undo and Clear at its right: one over the other where there is little room. */
export function talkButtons(rect: Rect, state: MenuState): Widget[] {
  const { dictation } = state;
  const stacked = rect.w < TALK_MIN_W + 2 * (SIDE_W + GAP);
  const beside = dictation !== undefined && dictation !== null && (!stacked || (rect.w >= 2 * SIDE_NARROW_W && rect.h >= STACK_MIN_H));
  const sides = stacked ? SIDE_NARROW_W + GAP : 2 * (SIDE_W + GAP);
  const w = rect.w - (beside ? sides : 0);
  const half = (rect.h - GAP) / 2;
  const side = (i: number): Rect => (stacked ? { x: rect.x + w + GAP, y: rect.y + i * (half + GAP), w: SIDE_NARROW_W, h: half } : { ...rect, x: rect.x + w + GAP + i * (SIDE_W + GAP), w: SIDE_W });
  return [
    button({ ...rect, w }, 'talk_to_agent', state.talkLabel, { status: state.talkStatus, tone: state.talking ? 'on' : state.agent.on ? 'main' : 'plain', dim: !state.agent.on, center: true }),
    ...(beside ? [button(side(0), 'dictation_undo', 'Undo', { dim: !dictation.canUndo, center: true, small: stacked }), button(side(1), 'dictation_clear', 'Clear', { center: true, small: stacked })] : []),
  ];
}
