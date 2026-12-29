# Countdown

A timer the player starts, pauses and resets. The host counts; you do not. It keeps running while
the player looks elsewhere, while no page is connected and across a restart of the bridge.

## The widget

The widget `countdown`, for `ui_put_widget`:

```json
{
  "title": "countdown",
  "defaults": { "countdown.total": 300, "countdown.remaining": 300 },
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "row", "justify": "between", "children": [
        { "type": "label", "text": "countdown" },
        { "type": "status", "bind": "countdown.running", "on_text": "running", "off_text": "stopped" }
      ] },
      { "type": "value", "bind": "countdown.remaining", "format": "duration", "align": "center" },
      { "type": "progress", "bind": "countdown.remaining", "max": { "bind": "countdown.total" }, "tone": "live" },
      { "type": "row", "gap": 12, "justify": "center", "children": [
        { "type": "button", "id": "start", "label": "start", "tone": "primary",
          "action": { "kind": "timer.start", "key": "countdown", "seconds": 300 } },
        { "type": "button", "id": "pause", "label": "pause",
          "action": { "kind": "timer.pause", "key": "countdown" } },
        { "type": "button", "id": "reset", "label": "reset",
          "action": { "kind": "timer.reset", "key": "countdown" } }
      ] },
      { "type": "status", "bind": "countdown.done", "on": "warn", "on_text": "time is up", "off_text": "" }
    ]
  }
}
```

## How it works

- The timer key is `countdown`. The host owns `countdown.running`, `countdown.remaining`,
  `countdown.total` and `countdown.done`; bind to them, never write them with `state.*`.
- The defaults give the timer its length before the first press, so the value reads `5:00` and not `—`.
- `timer.start` resumes a paused timer. Its `"seconds": 300` is used only when the timer is at zero
  or was never set: that makes "start" after the end begin another five minutes.
- `timer.reset` puts `remaining` back to `total`. With `"seconds"` it also changes the length:
  a second reset button with `"seconds": 60` makes a one-minute preset.
- `progress` shows remaining ÷ total, so the bar empties.

## Changing the length

Edit the three numbers (both defaults and `seconds`). Defaults do not overwrite a value that is
already there: to change a timer that exists, the player presses a reset button that carries the
new `"seconds"`. A preset button:

```json
{ "type": "button", "id": "one-minute", "label": "1 min",
  "action": { "kind": "timer.reset", "key": "countdown", "seconds": 60 } }
```

## Limits

At most 8 timers, each at most 86 400 seconds (a day). `remaining` is in whole seconds.

## Acceptance checks

- `ui_get_panel` answers `"ok": true` and lists the widget with 11 nodes.
- `ui_screenshot` shows `5:00`, a full bar, `stopped`, and three buttons in one row.
- After the player presses start, a second screenshot shows a smaller time and `running`.
- No warning says that a key "belongs to a timer".
