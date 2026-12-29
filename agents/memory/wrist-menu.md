# The wrist menu

Reorganized 2026-12-29 at the player's request. Checked as canvas pictures in headless Chromium, not on a headset.

## Where a thing goes

The menu is sorted by what the player is trying to do, one page at a time:

| Page | Holds |
|---|---|
| Play | What the two of you do: game table, your games, the agent's saved games, things to try |
| Screens | What is shown on screens and whether your pointer drives it |
| Room | The shared place and the other person: seats, background, friend's volume, recentre |
| Agent | Everything about your own agent |
| Settings | Set once, only for you: moving, comfort, announcements |
| Status (top line) | Numbers and what is wrong |

Every page also has the mic and Talk (the two things needed at any moment). Add to a page; do not add another row
of buttons outside the pages, and do not bring back side drawers: that is what made the old menu a mess.

## Adding a button

1. A target name in `web/src/xr/menu/types.ts`.
2. A widget on its page in `web/src/xr/menu/pages.ts`. Drawing, pressing, hover and redraw all come from that list.
3. What it does: `MenuActions` in `menu/wiring.ts` and the `menuActions` table in `web/src/main.ts`.
4. New words from the app go through `MenuState`. `wristMenu.test.ts` checks every page for overlaps and overflow.

A target must be on one page only (tested). Text a widget shows must be in `widgetKey` (`menu/widgets.ts`), or a
change to it does not repaint.
