# Each player's own menu arrangement

The two players do not have to have the same menu. How a player's menu is arranged is a small document kept in
**their own browser's store** ([STORAGE.md](STORAGE.md), with their other settings): it is not shared, not sent to
the friend, and not in any program that needs an update. Code: [menuLayout.ts](../web/src/settings/menuLayout.ts).

It only arranges. Every setting stays in the config map ([CONFIG.md](CONFIG.md)) under its key, so agents, scripts
and the search work the same whatever a player's menu looks like.

## Choosing one

*Menu look* (key `menu.arrangement`) on the **Layout** tab, sub-tab **Look**, or said to one's Assistant:

| Value | Name | What it is |
|---|---|---|
| `split` | Wrist and window | The wrist menu's Home page has the settings at hand; *All settings* opens the window with all of them. As the room starts out |
| `one` | One place | Every setting is in the wrist menu itself, and it opens no other window. Its first page is *Settings*: *Find a setting*, the tabs, and the settings at hand. A tab is a page of the same menu, with *‹ All settings* back, and one longer than the menu goes on with *Next*. What a search finds shows there too. Pulled off the wrist by its title, the page stands in the room |
| `short` | Short | Every setting in the wrist menu; what is reached for daily on two pages (*Everyday*, *Things*), the rest under *More*. A document like a player's own |
| `mine` | Custom | The player's document, below: built in the menu builder, or written by their agent. Chosen before there is one, it starts as a copy of the look on show |

## The menu builder

The **Layout** tab is where a player arranges their own menu, in the menu itself
([sections/layout.ts](../web/src/settings/sections/layout.ts), the steps in
[layoutEdit.ts](../web/src/settings/layoutEdit.ts)). It is made of settings, so the wrist menu and the window show it
with the parts they have, and an agent can press it with `settings_set`. It has three sub-tabs:

- **Look**: the looks above, whether all settings are in the wrist menu or in a window, and *Start over*, which takes
  the player's arrangement away and leaves the menu as the room has it.
- **Pages**: *Page to build* picks *At hand* (the first page of the wrist menu) or a page. Under it is what is on that
  page, in order, each with ▲ ▼ and × (take off). Then the page's name, its place among the pages (◀ ▶), *Remove this
  page* and *Add a page*.
- **Add**: everything there is to put on the page being built, from one tab of the room's menu at a time: its groups,
  its single settings, and whole tabs. A thing is marked + and goes to the bottom of the page when pressed; one that is
  on the page is marked ✓ and is taken off when pressed.

A thing on a page is a whole tab of the room's menu (`@sound/*`), one of its groups (`@sound/Your voice`), or a single
setting. The first step makes the look the player's own: the document is written from the look on show with the step
made, kept in their browser, and the menu is arranged by it at once. The friend has their own.

**Nobody can lock themselves out.** The Layout tab is the last tab of every arrangement and cannot be put on a page
or taken off. A setting that is on no page is under *More*. The bar with the microphone and Talk is not part of the
arrangement. *Start over* is always on Layout › Look.

## The document (version 1)

One JSON object, at most 20 000 characters:

```json
{
  "version": 1,
  "wrist": "all",
  "home": ["sound.microphone", "screens.show.*", "comfort.recentre"],
  "tabs": [
    { "label": "Often", "groups": [
      { "label": "Hear", "keys": ["sound.friend_volume", "sound.thing.*"] },
      { "label": "Move", "keys": ["comfort.turning", "comfort.walking"] }
    ] },
    { "label": "Screens", "groups": [{ "label": "Show", "keys": ["screens.*"] }] }
  ]
}
```

| Field | Means |
|---|---|
| `version` | `1` |
| `wrist` | `"all"`: every setting in the wrist menu itself, as *One place*. `"quick"`: those at hand on the wrist menu's Home page, and all of them in a window, as *Wrist and window*. (`"button"` and `"settings"`, the words of the format's first day, are read as these) |
| `home` | Optional. The keys at hand, in their order. Without it: those the room marks (`quick`). With `"quick"` the wrist's Home page shows switches, choices and actions only |
| `tabs` | Optional. The tabs (at most 12), each with groups (at most 12) of keys (at most 60). Without it: the room's own tabs |

- A key that ends in `*` takes every setting that begins so, as they come and go (screens, sounds, games).
- `@sound/Your voice` takes a group of the room's own menu as it is then, and `@sound/*` a whole tab of it. A group
  whose only key is such a whole tab stands as that tab's own groups under their names, with its sub-tabs.
- A key that names nothing now is skipped; a group with nothing in it is not shown.
- **Nothing is lost:** what the tabs leave out stands under a last tab, *More*, also a setting added by a later build.
- Not arranged by it: what is for agents only (`hidden`), and the services, whose pages are listed on Setup, or on
  the last tab where there is no Setup.
- A document that cannot be read is refused with the reason, and one that was kept and cannot be read any more
  (a later format) leaves the menu as the room has it.

## Writing one

The player builds it on the Layout tab. Or they tell their agent how they want it, and the agent writes it with
`settings_set` to the key `menu.document` (for agents only; its help text has the format). Setting it arranges the
menu by it at once; setting it empty takes it away. `settings_get` has every key there is to arrange.

## Adding to the format

A new field is optional and has a meaning when absent, so that documents kept in browsers go on. What an older page
would misread gets `"version": 2`, and the page reads both.

## How the wrist shows every setting

For `"wrist": "all"` the settings give the wrist menu plain data ([wristSettings.ts](../web/src/settings/wristSettings.ts)):
the tabs, and the rows of the page on show, one for each setting. The wrist menu lays them out with its own parts
([settingsPage.ts](../web/src/xr/menu/settingsPage.ts)): a switch, a row of options, − and + for a number, a row
that is typed or dictated into for a text, a button for an action. A setting added to the config map is there
without anything more. The window is still what the page's *Settings* button opens on a flat screen.
