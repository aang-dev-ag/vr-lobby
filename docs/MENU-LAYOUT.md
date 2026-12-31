# Each player's own menu arrangement

The two players do not have to have the same menu. How a player's menu is arranged is a small document kept in
**their own browser's store** ([STORAGE.md](STORAGE.md), with their other settings): it is not shared, not sent to
the friend, and not in any program that needs an update. Code: [menuLayout.ts](../web/src/settings/menuLayout.ts).

It only arranges. Every setting stays in the config map ([CONFIG.md](CONFIG.md)) under its key, so agents, scripts
and the search work the same whatever a player's menu looks like.

## Choosing one

*Menu arrangement* (key `menu.arrangement`) under **Room › Your menu**, or said to one's Assistant:

| Value | Name | What it is |
|---|---|---|
| `split` | Wrist and window | The wrist menu's Home page has the settings at hand; *All settings* opens the window with all of them. As the room starts out |
| `one` | One place | Every setting is in the window and none on the wrist. The wrist menu has no Home page: its first tab, *Settings*, opens the window, whose first tab, *Home*, has the settings at hand |
| `mine` | My own | The player's document, below. Offered once there is one |

## The document (version 1)

One JSON object, at most 20 000 characters:

```json
{
  "version": 1,
  "wrist": "button",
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
| `wrist` | `"settings"`: those at hand are on the wrist menu's Home page. `"button"`: all in the one window, as *One place* |
| `home` | Optional. The keys at hand, in their order. Without it: those the room marks (`quick`). The wrist shows switches, choices and actions only; the window shows any |
| `tabs` | Optional. The window's tabs (at most 12), each with groups (at most 12) of keys (at most 60). Without it: the room's own tabs |

- A key that ends in `*` takes every setting that begins so, as they come and go (screens, sounds, games).
- A key that names nothing now is skipped; a group with nothing in it is not shown.
- **Nothing is lost:** what the tabs leave out stands under a last tab, *More*, also a setting added by a later build.
- Not arranged by it: what is for agents only (`hidden`), and the services, whose pages are listed on Setup, or on
  the last tab where there is no Setup.
- A document that cannot be read is refused with the reason, and one that was kept and cannot be read any more
  (a later format) leaves the menu as the room has it.

## Writing one

Nobody types JSON in a headset: the player tells their agent how they want it, and the agent writes it with
`settings_set` to the key `menu.document` (for agents only; its help text has the format). Setting it arranges the
menu by it at once; setting it empty takes it away. `settings_get` has every key there is to arrange.

## Adding to the format

A new field is optional and has a meaning when absent, so that documents kept in browsers go on. What an older page
would misread gets `"version": 2`, and the page reads both.
