# World buttons

Buttons that build in the room for the player: spawn a thing, change it, remove it, say something,
start and stop a game. The player presses; no turn of yours is needed.

## The widget

The widget `build`, for `ui_put_widget`:

```json
{
  "title": "build",
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "label", "text": "room" },
      { "type": "row", "gap": 12, "children": [
        { "type": "button", "id": "ball", "label": "ball", "tone": "primary", "grow": 1,
          "action": { "kind": "world.invoke", "op": "spawn",
            "args": { "spec": { "id": "panel-ball", "pos": [0, 1.2, 1.1], "shape": { "kind": "sphere", "size": [0.08] },
              "material": { "color": "#ff4444" }, "body": { "type": "dynamic", "mass": 0.3 }, "grabbable": true } } } },
        { "type": "button", "id": "higher", "label": "put back", "grow": 1,
          "action": { "kind": "world.invoke", "op": "update",
            "args": { "id": "panel-ball", "patch": { "pos": [0, 1.4, 1.1] } } } },
        { "type": "button", "id": "gone", "label": "remove", "tone": "danger", "grow": 1,
          "action": { "kind": "world.invoke", "op": "remove", "args": { "id": "panel-ball" } } }
      ] },
      { "type": "divider" },
      { "type": "row", "gap": 12, "children": [
        { "type": "button", "id": "cheer", "label": "cheer", "grow": 1,
          "action": { "kind": "world.invoke", "op": "say", "args": { "text": "Well played!" } } },
        { "type": "button", "id": "stop-game", "label": "stop game", "grow": 1,
          "action": { "kind": "world.invoke", "op": "rules_unload", "args": { "name": "goal-game" } } }
      ] }
    ]
  }
}
```

## How it works

- Each `op` does what a room tool of yours does, with these `args`:

| `op` | `args` | Same as |
|---|---|---|
| `spawn` | `{ "spec": { … } }` | the arguments of `world_spawn`, inside `spec` |
| `update` | `{ "id": "…", "patch": { … } }` | `world_update` |
| `remove` | `{ "id": "…" }` | `world_remove` |
| `play_sound` | `{ "id": "…", "stop": true }` (`stop` optional) | `world_play_sound` |
| `say` | `{ "text": "…" }` | `lobby_say` |
| `rules_load` | `{ "name": "…", "rules": [ … ], "vars": { … } }` or with `"script"` | `rules_load` |
| `rules_unload` | `{ "name": "…" }` | `rules_unload` |

- What a button spawns to stay put and that belongs with other things gets their `g-<name>` tag in its spec, so that
  the players move them by one gizmo (`world_spawn` says more).
- Mind `spawn`: the arguments of `world_spawn` go inside `"spec"`. Take the details of a spec, a
  patch and a rule set from the descriptions of those tools, and try each call once yourself with
  the tool before you put it on a button.
- The page checks the call when the button is pressed. A second press on "ball" is refused because
  `panel-ball` exists already; that is fine, and it shows under `refused_actions` in `ui_get_panel`.
  Use fixed entity ids so that a button cannot fill the room.
- Not available from a button: clearing the room, physics settings, uploads and screenshots. For
  those, use a `prompt` button and do it yourself.
- `rules_load` takes a whole rule set in `args` (at most 8 KiB). For a larger one, load it yourself
  and give the panel only a `rules_unload` button, or a `prompt` button that asks you to load it.

## Limits

16 controls with an action on the whole panel; `args` at most 8 KiB as JSON; the whole panel at
most 64 KiB.

## Acceptance checks

- You called each op once with the same arguments through your own tools and it worked.
- `ui_get_panel` answers `"ok": true`; the widget has 10 nodes.
- `ui_screenshot` shows three buttons, a line, two buttons.
- After the player tried the buttons, `refused_actions` holds nothing you did not expect.
