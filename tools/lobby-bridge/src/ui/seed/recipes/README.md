# Recipes

Worked examples for the panel. Each is a complete, valid widget file with the checks it must pass.
The rules, every node and every action are in `../AGENTS.md`; read that first.

| Recipe | Shows | Uses |
|---|---|---|
| [countdown.md](countdown.md) | A timer with start, pause and reset | `timer.*`, `value`, `progress`, `status` |
| [counter.md](counter.md) | A number with plus and minus, a step slider, a toggle | `state.add`, `state.set`, `slider`, `toggle` |
| [scoreboard.md](scoreboard.md) | Two scores side by side and a button that asks you | `state.add`, `prompt`, `row` layout |
| [soundboard.md](soundboard.md) | Buttons that play sounds in the room | `world.invoke` `play_sound` |
| [world-buttons.md](world-buttons.md) | Buttons that spawn, change and remove things, and start a game | `world.invoke` `spawn`, `update`, `remove`, `rules_load` |

## How to use one

1. Copy the example to `ui/widgets/<id>.json` with an id of your own.
2. Rename its state keys so that they start with that id. All widgets share one state.
3. Change the words and the numbers. Keep it small: a widget is read in a headset.
4. Run `ui_check` until it answers `"ok": true`, then `ui_screenshot`, then go through the recipe's
   acceptance checks.

## Arranging several widgets

Without `ui/layout.json` every widget gets a row of its own, in the order of the ids. To put two
side by side:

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
