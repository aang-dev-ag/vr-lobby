# The wrist menus

Since 2026-12-30 (player's request): the **lobby menu is on the left wrist only**; the **right wrist has quick keys**
(`xr/quickMenu.ts`), for what is hard to say: keyboard keys and keyboard-like actions only. Shared shell:
`xr/wrist.ts`; `xr/wristMenus.ts` is what the pointers see. Checked in headless Chromium, not on a headset.

- Where they go is decided in `quick/quickKeys.ts`: the input used last (room window field, friend's panel field,
  shared screen) and the menu names it. A new kind of text input gives a `Keys` (`audio/dictation.ts`) and is added there.
- A new key is page-only: `KEY_NAMES` and its virtual-key code in `protocol/keys.ts`. The helper, the bridge
  and the sidecar take any code going down and up and release what is held; keep them that way (the player's
  decision, 2026-12-30: no lists of keys or actions in programs that need their own update).
- Keys on screens need helper 10 or bridge protocol 3; the legacy bridge presses none (Backspace and "Delete
  sentence" work everywhere). A screen cannot be read, so "Delete sentence" there erases only what was dictated
  there since the last click.

Reorganized 2026-12-29 at the player's request. Checked as canvas pictures in headless Chromium, not on a headset.

## Where a thing goes

Since 2026-12-30 (player's request: the menu was too cramped): the wrist holds **quick things only**; everything
else is in one large config window. Both are made from the config map, [docs/CONFIG.md](../../docs/CONFIG.md)
(`web/src/settings/`). A new setting goes into the map, not into a page of the wrist menu.

| Where | Holds |
|---|---|
| Quick | *All settings*, and the settings marked `quick` (at most 6 switches fit) |
| Personas | Instances and personas |
| Clipboard | Dictated text and pictures sent to agents |
| Status (top pill) | Numbers and what is wrong. The pill shows frame rate and round trip, or the first problem, live: keep that line, the player uses it |
| All settings | Every setting, by section |

Every page also has the mic and Talk. Do not add rows of buttons outside the pages, or side drawers.
The settings code is a lazy chunk (`settings/lazy.ts`): the entry bundle has almost no room left.

Since 2026-12-29 it is a `FlatPanel` painted by the controls of `ui/` (`menu/widgets.ts` says which): it presses on
release over what was pressed, except `pull:*`, which pulls on the trigger going down so that the same hold carries the
panel. A new kind of thing to draw goes into `ui/` first. Checked with IWER-style fake WebXR in headless Chromium, not
on a headset (whether pinches still land well on release is unverified).

## Adding a button

1. A target name in `web/src/xr/menu/types.ts`.
2. A widget on its page in `web/src/xr/menu/pages.ts`. Drawing, pressing, hover and redraw all come from that list.
3. What it does: `MenuActions` in `menu/wiring.ts` and the `menuActions` table in `web/src/main.ts`.
4. New words from the app go through `MenuState`. `wristMenu.test.ts` checks every page for overlaps and overflow.

A target must be on one page only (tested). Text a widget shows must be in `widgetKey` (`menu/widgets.ts`), or a
change to it does not repaint.
