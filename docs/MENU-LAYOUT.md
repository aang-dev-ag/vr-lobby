# Each player's own menus

What is on the wrist is each player's own choice: **Default**, the room's own menu, or one of the menus they made.
Their menus are kept in **their own browser's store** ([STORAGE.md](STORAGE.md), with their other settings): not shared,
not sent to the friend, and not in any program that needs an update.

A menu only arranges. Every setting stays in the config map ([CONFIG.md](CONFIG.md)) under its key and under
*All settings*, so agents, scripts and the search work the same whatever a player's menu looks like.

## Choosing one

Pull the wrist menu off and press its gizmo. Its menu has

- **Default**, which a player cannot change, so that there is always a menu that works. It is a document like theirs
  (`menuDocument.ts`) and drawn by the same code;
- the player's menus under it (one to begin with, *My menu 1*, a copy of Default), each with a **pencil** to edit it;
- **+ New menu**: *Start new*, or a copy of Default or of one they have. The new one opens in the editor.

The same choice is the setting `menu.profile` (Room, *Your menu*), beside *Edit your menu* (`menu.edit`) and *Where all
settings open* (`layout.wrist`): in the wrist menu itself (`all`), or in a window (`quick`, as the room starts out).
Code: [menuProfiles.ts](../web/src/settings/menuProfiles.ts), [menuGizmo.ts](../web/src/settings/menuGizmo.ts),
[yourMenu.ts](../web/src/settings/sections/yourMenu.ts).

## The editor

A panel in front of the player, or beside or before what stands there, such as the menu it was opened from. The menu being edited is the one on the wrist, and changes there as it is edited.

| Where | What |
|---|---|
| Left | The menu, drawn by the code that draws it on the wrist, with a handle (dots) on each tab, sub tab and thing. A tab that is pressed is gone into; pressed again, or its handle pressed, it is chosen itself. *+ Tab* adds a tab, *+ Sub tab* one inside the open tab |
| Right | What there is to put on it: every setting by tab, whole groups, lists, and the parts of the menu itself, with a search. Pressed, a thing goes to the end of the open tab; by its handle it is dragged to its place. While something is chosen, its name, width, order, tab and *Take it off* are here instead |
| Bottom right | The menus: pressed, one is on the wrist and edited (pressed again: renamed); × deletes it, once asked; + makes a new one |
| Top | Undo and Redo (kept until the editor is closed), and *Done* |

What is held goes where the green line is when it is let go: before or after another thing, into the bar at the
bottom, or onto a tab. Let go over the right half it is taken off. Held on ◀ or ▶ it turns the page. Everything a drag
does can also be done with presses. Names and the search are typed, or dictated with Talk.

### Sub tabs

A tab can have up to 6 sub tabs, in a line under the tabs; they have none of their own. The first *+ Sub tab* in a tab
with things on it makes two: *Sub 1* with those things, and an empty one. A sub tab is named, moved and taken off as a
tab is. Dragged onto another tab it goes in there. While a tab or sub tab is chosen, it can also be put into another
tab, and a sub tab can be made a tab of its own. Taking off the last sub tab leaves what was on it on the tab itself. On the
wrist each tab is come back to on the sub tab it was left on.

Code: [menuEditor.ts](../web/src/settings/menuEditor.ts) (what it does, a chunk of its own),
[profileEdit.ts](../web/src/settings/profileEdit.ts) (the steps), [editorPage.ts](../web/src/xr/menu/editorPage.ts)
(where everything is), [ownPage.ts](../web/src/xr/menu/ownPage.ts) (the menu itself, on the wrist too).

**Nobody can lock themselves out.** The gizmo's menu and Default are always there, and the line at the top with the
grip is on every menu.

## The document

One JSON object, at most 40 000 characters:

```json
{
  "name": "Movie night",
  "tabs": [
    { "name": "Often", "items": [
      { "use": "part:settings", "width": "half" },
      { "use": "part:find", "width": "half" },
      { "use": "sound.friend_volume", "name": "Friend" },
      "screens.show.*"
    ] },
    { "name": "Sound", "tabs": [
      { "name": "Hear", "items": ["@sound/What you hear"] },
      { "name": "Voice", "items": ["@sound/Your voice"] }
    ] }
  ],
  "dock": [{ "use": "part:mic", "width": "half" }, "part:talk"]
}
```

| Field | Means |
|---|---|
| `name` | What the menu is called, at most 28 characters |
| `tabs` | 1 to 10, each with a `name` and at most 60 `items`, or with sub tabs |
| `tabs` of a tab | Optional. Its 1 to 6 sub tabs, each with a `name` and at most 60 `items`; one level deep. The tab's own `items` are then empty or left out. They are kept as an empty list, for a page one version back, which shows such a tab empty and drops its sub tabs if the menu is edited there |
| `dock` | Optional. The bar at the bottom of every tab, at most 4 items, no lists. Without it: Mic and Talk |
| `use` | The key of a setting; `screens.show.*` for all that begin so, as they come and go; `@sound/Your voice` for a group of the room's settings or `@sound/*` for a whole tab; or a part of the menu: `part:heading`, `space`, `mic`, `talk`, `settings`, `find`, `agent`, `clipboard`, `status`, `setup`, and `open_sound`, `open_screens`, `open_personas`, `open_games`, `open_moving`, `open_graphics`, `open_room`, `open_network`, which open that tab of the settings |
| `width` | `full` (without it), `half` or `third` of a line. A list always takes the whole line |
| `tall` of an item | `true`: twice as high, for what is pressed often (*Taller* in the editor). An older page drops it |
| `name` of an item | What it is called on this menu, in place of its own name |
| `id` | The editor's, on the menu, its tabs and items; made where it is missing |

- A setting that is not there now is not shown on the wrist; the editor shows it dimmed.
- A page of the menu (Personas, Clipboard, Connection & performance) that is alone on a tab is shown whole there.
  Beside other things it is a button that opens it.
- A number has a slider, which is held and follows the pointer, with − and + beside it.
- A document that cannot be read is refused with the reason.

## Written by an agent

An agent writes the document with `settings_set` to `menu.document` (its help text has the format). It changes the menu
that is on the wrist, or makes a new one and puts it there where that is Default. The player goes on with it in the editor.

## What came before

Until 2027-01-01 there was one arrangement for each player, built on a *Layout* tab of the settings. What was kept of
it is read once into *My menu 1* and into `layout.wrist` ([legacyLayout.ts](../web/src/settings/legacyLayout.ts)).

## How the wrist shows every setting

For `layout.wrist` = `all` the settings give the wrist menu plain data ([wristSettings.ts](../web/src/settings/wristSettings.ts)):
the tabs, and the rows of the page on show, one for each setting. The wrist menu lays them out with its own parts
([settingsPage.ts](../web/src/xr/menu/settingsPage.ts)), which a player's own menu uses too. A setting added to the
config map is there, and in the editor's list, without anything more. The window is still what the page's *Settings*
button opens on a flat screen.
