# Recipes

Worked examples for the panel. Each is a complete, valid widget with the checks it must pass.
The rules, every node and every action are in the guide (`ui_get_guide`); read that first.
Read a recipe with `ui_get_recipe`, by the name in the table without `.md`.

| Recipe | Shows | Uses |
|---|---|---|
| [countdown.md](countdown.md) | A timer with start, pause and reset | `timer.*`, `value`, `progress`, `status` |
| [counter.md](counter.md) | A number with plus and minus, a step slider, a toggle | `state.add`, `state.set`, `slider`, `toggle` |
| [scoreboard.md](scoreboard.md) | Two scores side by side and a button that asks you | `state.add`, `prompt`, `row` layout |
| [soundboard.md](soundboard.md) | Buttons that play sounds in the room | `world.invoke` `play_sound` |
| [world-buttons.md](world-buttons.md) | Buttons that spawn, change and remove things, and start a game | `world.invoke` `spawn`, `update`, `remove`, `rules_load` |

## How to use one

1. Write the example with `ui_put_widget`, under an id of your own.
2. Rename its state keys so that they start with that id. All widgets share one state.
3. Change the words and the numbers. Keep it small: a widget is read in a headset.
4. Call `ui_get_panel` until it answers `"ok": true`, then `ui_screenshot`, then go through the recipe's
   acceptance checks.

## Arranging several widgets

Without a layout every widget gets a row of its own, in the order of the ids. To put two
side by side, give `ui_put_layout`:

```json
{ "title": "game night", "rows": [["countdown", "counter"], ["scoreboard"]] }
```

## When something is refused

- `unknown property`: the name is not in the node table. There is no styling beyond `tone`, `style`,
  `align` and the sizes.
- `belongs to a timer`: `<key>.running`, `.remaining`, `.total` and `.done` change only through
  `timer.start`, `timer.pause` and `timer.reset`.
- `left out: the panel would have more than 16 actions`: merge controls or drop a widget.
- A value shows `—`: the key has no value yet. Give it a default.
