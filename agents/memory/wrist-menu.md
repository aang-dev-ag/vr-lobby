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

This is Default; a player's own menu holds what they put on it (below).

| Where | Holds |
|---|---|
| Home | Sharing the screen and the sound, PC mouse, hearing personas, volumes, *Find a setting* |
| Room | Your saved games, the game table, fireworks, the background |
| Personas | One line for each persona with a switch; pressed, a page of its own |
| Settings | *Setup* with what needs the player, and a button for each tab of the settings |
| Clipboard | Dictated text and pictures sent to agents; no tab on Default since 2027-01-02, a button on Personas opens it |
| Status (top pill) | Numbers and what is wrong. The pill shows frame rate and round trip, or the first problem, live: keep that line, the player uses it |
| All settings | Every setting, by tab, and a search over all of them |

Every page also has the mic and Talk. Do not add rows of buttons outside the pages, or side drawers.
The settings code is a lazy chunk (`settings/lazy.ts`): the entry bundle has almost no room left. So are the pages of
the wrist menu (`xr/menu/book.ts`) since 2027-01-02: `wristMenu.ts` must not import `pages.ts`, only `menuUi.ts`, and a
test that paints a menu awaits `fetchBook()` first.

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

## Each player's own menus and the menu editor (2027-01-01, player's request)

A player said the menu was slow for getting exactly what they want, and asked for an editor in VR: pull the menu off,
press its gizmo, pick a menu or press its pencil. Their decisions: Default cannot be edited; one menu of their own to
begin with; a plus for more, from a copy or empty; an × on each in the editor. It replaced the Layout tab, the menu
builder made of settings (2026-12-31). What there is and the format: [docs/MENU-LAYOUT.md](../../docs/MENU-LAYOUT.md).

- `MenuState.own` is the player's menu (`settings/profileView.ts`); Default is a document too
  (`DEFAULT_MENU` in `settings/menuDocument.ts`) since 2027-01-02. Both share `menu/voiceButtons.ts` and the rows of `menu/settingsPage.ts`.
- `menu/ownPage.ts` draws it on the wrist and in the editor. The editor passes `handle`, so the two cannot drift apart.
- The editor is a pinned panel (`menu_editor`), so it is moved, tilted and shared as a screen is. It is not put back
  after a reload: its chunk is loaded when it is opened.
- Sub tabs (2027-01-01, player's request): one level, optional `tabs` of a tab in the document. A tab has things or sub
  tabs, never both, so that there is one place for everything; `placesIn` (`menuDocument.ts`) gives those places. Their
  line is where a page of the room's menu has its title, so such a page fits whole on a sub tab.
- `saveProfile` refuses a menu longer than `PROFILE_LIMITS.chars`: it could not be read again and would be lost.
- While something is dragged nothing is repainted but the mark, and that only when it moves. What follows the pointer
  is the light of the GPU (`lit`).
- A press inside a pinned panel does not blur a field (`screen/screenLink.ts` returns before), so the editor may keep
  one; `settings.typing()` and `settings.blur()` cover it.
- *Where all settings open* (`layout.wrist`) stands apart from the menus. The player wants one menu and no second
  window; the friend may not. It stays `quick` until somebody has tried `all` on a headset: ask before changing it.
- `main.ts` is at its limit: a new wire costs a line elsewhere. `settings.menu()` and `settings.change()` take the
  place of several.

Tried on 2027-01-01 in the emulated headset (`fake-webxr.js`), with controllers and with pinches: pulling the menu off, the
pencil, dragging by the handles, taking off and undo. A handle is 1.5 by 2.6 degrees at 1 m. In that stub the grip needs
`squeezestart` and `squeezeend` events on the session; its gamepad button does nothing.

Unverified on a headset: all of it, above all how well small handles (about 2.5 cm wide at 1 m) are hit, and whether
the editor is at a good distance. Checked by tests, and with a mouse in the real page in headless Chromium: gizmo,
pencil, dragging, adding a menu, switching.
