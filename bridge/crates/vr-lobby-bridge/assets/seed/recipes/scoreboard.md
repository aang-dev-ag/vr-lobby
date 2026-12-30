# Scoreboard

Two scores side by side, buttons for each, and a button that asks you to announce the result.

## The widget

The widget `scoreboard`, for `ui_put_widget`:

```json
{
  "title": "scoreboard",
  "defaults": { "score.red": 0, "score.blue": 0, "score.note": "first to five" },
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "row", "justify": "between", "children": [
        { "type": "label", "text": "score" },
        { "type": "badge", "bind": "score.note", "tone": "muted" }
      ] },
      { "type": "row", "gap": 24, "children": [
        { "type": "column", "grow": 1, "align": "center", "children": [
          { "type": "text", "text": "red", "style": "label", "tone": "danger" },
          { "type": "value", "bind": "score.red", "format": "integer" },
          { "type": "button", "id": "red-plus", "label": "+1",
            "action": { "kind": "state.add", "key": "score.red", "value": 1, "max": 99 } }
        ] },
        { "type": "column", "grow": 1, "align": "center", "children": [
          { "type": "text", "text": "blue", "style": "label", "tone": "live" },
          { "type": "value", "bind": "score.blue", "format": "integer" },
          { "type": "button", "id": "blue-plus", "label": "+1",
            "action": { "kind": "state.add", "key": "score.blue", "value": 1, "max": 99 } }
        ] }
      ] },
      { "type": "divider" },
      { "type": "row", "gap": 12, "justify": "end", "children": [
        { "type": "button", "id": "announce", "label": "announce", "tone": "primary",
          "action": { "kind": "prompt", "text": "Read the state with ui_get_panel and tell both players the score (score.red, score.blue) with lobby_say." } },
        { "type": "button", "id": "new-game", "label": "new game", "tone": "danger",
          "action": { "kind": "prompt", "text": "Start a new game: tell the players, then ask me to press the two reset buttons or rewrite the scoreboard." } }
      ] }
    ]
  }
}
```

## How it works

- The two `column`s have `"grow": 1`, so they share the row equally.
- The `+1` buttons change host state at once; you are not involved.
- `prompt` starts a turn of yours with the given text, as if the player had said it. Write the text
  as an instruction to yourself and say where the numbers are: you see the state by reading
  the `state` that `ui_get_panel` answers, not in the prompt.
- A `prompt` is refused while you are working and within 2 seconds of the last one, so do not use
  it for anything the player presses rapidly.
- To set both scores to zero from one press you need two buttons (`state.set` each): an action
  changes one key. Or handle "new game" yourself as above.

A reset button for one side:

```json
{ "type": "button", "id": "red-zero", "label": "red 0",
  "action": { "kind": "state.set", "key": "score.red", "value": 0 } }
```

## Showing the score in the room as well

The panel is a window the friend sees too, unless your player switches that off. For a score that stands in the room, spawn an entity
with a label in the room (`world_spawn`) and keep it current with a rule set, or update it yourself
when "announce" prompts you.

## Acceptance checks

- `ui_get_panel` answers `"ok": true`; the widget has 17 nodes and the panel 4 actions more than before.
- `ui_screenshot` shows `0` and `0` side by side and the note `first to five`.
- Pressing "announce" starts a turn of yours with the text above.
