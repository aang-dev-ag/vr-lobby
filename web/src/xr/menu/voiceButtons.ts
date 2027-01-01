/** The microphone and the talk control: at the bottom of every page, and wherever a player puts them on a menu of their own. */
import { GAP, button } from './cells.ts';
import type { MenuState } from './types.ts';
import type { Rect, Widget } from './widgets.ts';

const SIDE_W = 130;
/** Less than this leaves no room for Undo and Clear beside the talk control. */
const TALK_MIN_W = 220;

export function micButton(rect: Rect, { mic }: MenuState): Widget {
  return button(rect, 'mic', mic.paused ? 'Voice paused' : mic.muted ? 'Mic muted' : 'Mic on', {
    status: mic.paused ? 'A game has your mic' : mic.muted ? 'Press to unmute' : 'Press to mute',
    tone: mic.paused || mic.muted ? 'off' : 'plain',
    center: true,
  });
}

/** Once something was dictated, with Undo and Clear at its right. */
export function talkButtons(rect: Rect, state: MenuState): Widget[] {
  const { dictation } = state;
  const beside = dictation !== undefined && dictation !== null && rect.w >= TALK_MIN_W + 2 * (SIDE_W + GAP);
  const w = rect.w - (beside ? 2 * (SIDE_W + GAP) : 0);
  const side = (i: number): Rect => ({ ...rect, x: rect.x + w + GAP + i * (SIDE_W + GAP), w: SIDE_W });
  return [
    button({ ...rect, w }, 'talk_to_agent', state.talkLabel, { status: state.talkStatus, tone: state.talking ? 'on' : state.agent.on ? 'main' : 'plain', dim: !state.agent.on, center: true }),
    ...(beside ? [button(side(0), 'dictation_undo', 'Undo', { dim: !dictation.canUndo, center: true }), button(side(1), 'dictation_clear', 'Clear', { center: true })] : []),
  ];
}
