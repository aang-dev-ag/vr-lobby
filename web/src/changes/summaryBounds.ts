/** Plain placement constants for the summary board so `roomArranger.ts` stays free of `marked`. */
export const SUMMARY_BOARD_WIDTH_M = 0.96;
export const SUMMARY_BOARD_HEIGHT_M = 1.08;
/** Beside the What's new board on the left side of the room, turned towards the seats. */
export const SUMMARY_BOARD_POSITION: Readonly<[number, number, number]> = [-2.55, 1.45, 2.3];
export const SUMMARY_BOARD_YAW_RAD = Math.atan2(2.55, 1.95 - 2.3);
/** For moving it: it stands on its group's origin. */
export const SUMMARY_BOARD_BOUNDS: Readonly<{ width: number; height: number; depth: number }> = {
  width: SUMMARY_BOARD_WIDTH_M,
  height: SUMMARY_BOARD_POSITION[1] + SUMMARY_BOARD_HEIGHT_M / 2,
  depth: 0.12,
};
export const SUMMARY_PLACEMENT_KEY = 'summary-board';
