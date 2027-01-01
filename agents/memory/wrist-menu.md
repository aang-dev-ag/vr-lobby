# The wrist menus

Since 2026-12-30 (player's request): the **lobby menu is on the left wrist only**; the **right wrist has quick keys**
(`xr/quickMenu.ts`), for what is hard to say: keyboard keys and keyboard-like actions only. Shared shell:
`xr/wrist.ts`; `xr/wristMenus.ts` is what the pointers see. Checked in headless Chromium, not on a headset.

- Where they go is decided in `quick/quickKeys.ts`: the input used last (room window field, friend's panel field,
  shared screen) and the menu names it. A new kind of text input gives a `Keys` (`audio/dictation.ts`) and is added there.
- A new key is page-only: `KEY_NAMES` and its virtual-key code in `protocol/keys.ts`. The helper, the bridge
  and the sidecar take any code going down and up and release what is held; keep them that way (the player's
  decision, 2026-12-30: no lists of keys or actions in programs that need their own update).
- Keys on screens need helper 10 or the bridge (Backspace and "Delete
  sentence" work everywhere). A screen cannot be read, so "Delete sentence" there erases only what was dictated
  there since the last click.

Reorganized 2026-12-29 at the player's request. Checked as canvas pictures in headless Chromium, not on a headset.

## Where a thing goes

Since 2026-12-30 (player's request: the menu was too cramped): the wrist holds **quick things only**; everything
else is in one large config window. Both are made from the config map, [docs/CONFIG.md](../../docs/CONFIG.md)
(`web/src/settings/`). A new setting goes into the map, not into a page of the wrist menu.

| Where | Holds |
|---|---|
| Home (page id `quick`) | *All settings*, *Find a setting*, and the settings marked `quick` (at most 6 switches fit) |
| Personas | Those in the room, and the personas they are made from |
| Clipboard | Dictated text and pictures sent to agents |
| Status (top pill) | Numbers and what is wrong. The pill shows frame rate and round trip, or the first problem, live: keep that line, the player uses it |
| All settings | Every setting, by tab, and a search over all of them |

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

## The names and the search (2026-12-31, player's request)

The first page is called **Home**; its id stays `quick`, so pulled-off panels and stored views need no migration.
"Quick" clashed with the right wrist's *Quick keys*. The tabs, groups, labels and the one word per thing are in
[docs/CONFIG.md](../../docs/CONFIG.md#how-it-is-arranged): keep to them in every text a player reads, also in
captions and notes that send the player to a setting.

*Find a setting* (`config_search`) opens the config menu with its search field typed into, then starts Talk, so one
press and saying it finds a setting. A field of the config menu is dictated into because `roomField` in `main.ts`
asks the settings first (`settings.typing()`); before, only a persona window's field was, and what was said into a
settings field went to a persona as a request. A new window with a field of its own has to be added there, and
to `blurRoomField`.

Unverified on a headset: all of it. Checked by tests (`settings/search.test.ts` runs what a player may say against
the real map) and by typecheck, lint, build and the performance gate.

## The config menu reflows (2026-12-31, the friend's request, approved by the player)

Its window is `resizable: 'reflow'` (`settings/configWindow.ts`, 960 to 2400 canvas pixels wide): the corner gives
it room, not larger letters. Nothing in `configContent.ts` knows the width: a row and the list of cards are `Flex`
rows with `wrap`, so the layout does it at every width, also while the corner is pulled. Two things to know:

- A child with `sizing.width` and `grow` used to be measured at the width it asked for and drawn at the width it
  got, which left a gap under a card. `heightIn` in `ui/flex.ts` measures it at the width it has.
- A choice's buttons are still a fixed number to a row (`choices`), which is why the narrowest window is 960: below
  it the words on them are cut.

Unverified on a headset: pulling the corner in VR, and whether painting the largest canvas (about twice the one it
opens with) on a changed setting costs a frame. Checked by tests and by pictures of the window at four widths.

## Each player arranges their own menu (2026-12-31, player's request)

The player does not want settings on the wrist and then other settings in a window that pops up beside it: "it
should just be one menu that has all the settings… it doesn't need to be a second window that's separate"; sub-pages
within the wrist menu are fine. The friend may want it otherwise. So the arrangement is a document per player in the
browser's store ([docs/MENU-LAYOUT.md](../../docs/MENU-LAYOUT.md), `settings/menuLayout.ts`), chosen with
`menu.arrangement`: `split` (Home page plus the window; still the default, see below), `one` (every setting inside
the wrist menu, `wrist: 'all'`), or `mine` (their document, written by an agent to `menu.document`).

- With `one`, `MenuState.settings` is set and the first page is *Settings* (`menu/settingsPage.ts`): search, tabs as
  pages of the same menu (`cfg:tab:<id>`, `cfg:back`), paged with `cfg_page:*`. The data is `settings/wristSettings.ts`,
  kept by the door (`configDoor.ts` `wrist`), which also holds the search and the field being typed into, so
  dictation reaches them as it does the window's (`settings.typing()`).
- *Find a setting* is the same target, `config_search`: `settings.search()` starts the wrist's search for such a
  player and opens the window for the other.
- A new setting needs nothing: it is in the room's tabs, under *More* in a player's own, and a row on the wrist.
- The window's tabs are `arrange()`, not `SECTIONS`; `ConfigModel.section` is a tab id (`settings/menuModel.ts`).
- I first read "one place" as the window opened from the wrist; that was wrong and was on `main` for a short time.
- The default is still `split` because none of this is tried on a headset. The player who asked has to choose
  *One place* (Layout, Look), or tell their Assistant. Ask before making `one` the default for both.
- `main.ts` is two code lines under its limit (3279): the wrist's settings cost one line there.

Unverified on a headset: all of it. Checked by tests (every Settings page for overlap and overflow) and by pictures
of the wrist menu's canvas in headless Chromium.

## The menu builder (2026-12-31)

The owner asked for the menu to be rebuilt around a menu builder, after a picture of another app's layout editor
(looks, a current panel as ordered lists with move and remove, a palette ticked where placed). It is the **Layout**
tab, last in every arrangement, made of ordinary settings (`settings/sections/layout.ts`, steps in
`settings/layoutEdit.ts`), so it cost the entry chunk only the short buttons at the right of a read-only row
(`xr/menu/settingsPage.ts`). It edits the same per-player document; details in `docs/MENU-LAYOUT.md`. The lines of
its lists are `listed`: in the menu, not in the search. Left out: sub-tabs of one's own, dragging, and renaming groups.
