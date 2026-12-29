# Counter

A number the player raises and lowers, with a slider for the step and a toggle. Everything is host
state: no turn of yours is needed for a press.

## The widget

The widget `counter`, for `ui_put_widget`:

```json
{
  "title": "counter",
  "defaults": { "counter.count": 0, "counter.goal": 10, "counter.loud": false },
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "label", "text": "laps" },
      { "type": "value", "bind": "counter.count", "format": "integer", "align": "center" },
      { "type": "progress", "bind": "counter.count", "max": { "bind": "counter.goal" } },
      { "type": "row", "gap": 12, "justify": "center", "children": [
        { "type": "button", "id": "minus", "label": "−1",
          "action": { "kind": "state.add", "key": "counter.count", "value": -1, "min": 0 } },
        { "type": "button", "id": "plus", "label": "+1", "tone": "primary",
          "action": { "kind": "state.add", "key": "counter.count", "value": 1, "max": 999 } },
        { "type": "button", "id": "zero", "label": "reset", "tone": "danger",
          "action": { "kind": "state.set", "key": "counter.count", "value": 0 } }
      ] },
      { "type": "slider", "id": "goal", "bind": "counter.goal", "min": 5, "max": 50, "step": 5,
        "label": "goal", "format": "integer" },
      { "type": "toggle", "id": "loud", "bind": "counter.loud", "label": "announce each lap" }
    ]
  }
}
```

## How it works

- `state.add` adds `value` and then keeps the result within `min` and `max`. A key without a
  number counts as 0.
- `state.set` writes a fixed value: a number, a text or true/false.
- The slider writes `counter.goal` when the player lets go, on a multiple of `step` from `min`.
  The progress bar reads the same key as its `max`.
- The toggle writes true or false to `counter.loud`. Nothing reads it here; a `status` node could
  show it, and you can read the state with `ui_get_panel` when a prompt arrives.
- A toggle or slider may also carry an `action`, which runs after the value is written:

```json
{ "type": "toggle", "id": "tell", "bind": "counter.loud", "label": "announce each lap",
  "action": { "kind": "prompt", "text": "The player changed 'announce each lap'. Read the state with ui_get_panel and act on counter.loud." } }
```

## Limits

There is no arithmetic besides `state.add`, and no condition: a widget cannot say "at 10, do
this". For that, use a `prompt` button, or a rule set in the room.

## Acceptance checks

- `ui_get_panel` answers `"ok": true`; the widget has 10 nodes.
- `ui_screenshot` shows `0`, an empty bar, three buttons, a slider at 10 and a switch that is off.
- No value shows `—`: every bound key has a default.
