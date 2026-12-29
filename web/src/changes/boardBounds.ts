/** Where the two boards stand and how much room they take: plain, so that `roomArranger.ts` needs no more. */
import { BOARD_M } from '../ui/theme.ts';

/** For moving one: it stands on its group's origin. */
const bounds = (position: Readonly<[number, number, number]>): Readonly<{ width: number; height: number; depth: number }> => ({
  width: BOARD_M.width,
  height: position[1] + BOARD_M.height / 2,
  depth: 0.12,
});

/** What's new: left of the desk and clear of the screens, turned towards the seats. */
export const BOARD_POSITION: Readonly<[number, number, number]> = [-2.6, 1.45, 1.15];
export const BOARD_YAW_RAD = Math.atan2(2.6, 0.8);
export const BOARD_BOUNDS = bounds(BOARD_POSITION);

/** The features summary, beside it. */
export const SUMMARY_BOARD_POSITION: Readonly<[number, number, number]> = [-2.55, 1.45, 2.3];
export const SUMMARY_BOARD_YAW_RAD = Math.atan2(2.55, 1.95 - 2.3);
export const SUMMARY_BOARD_BOUNDS = bounds(SUMMARY_BOARD_POSITION);
export const SUMMARY_PLACEMENT_KEY = 'summary-board';
