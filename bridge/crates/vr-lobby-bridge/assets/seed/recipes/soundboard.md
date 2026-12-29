# Soundboard

Buttons that play sounds in the room. Both players hear them. The sounds belong to entities that
exist in the room, so make those first.

## Before the widget

1. Upload each sound with `world_upload_asset` and note its hash.
2. Spawn one entity per sound that carries it (`world_spawn` with a `sound`; it needs no shape),
   with ids you choose, for example `sfx-bell` and `sfx-horn`, and tag them all `g-soundboard`, so that the
   players have one gizmo for them and not one for each.
3. Check with `world_play_sound` that each one plays.

## The widget

The widget `sounds`, for `ui_put_widget`:

```json
{
  "title": "sounds",
  "root": {
    "type": "column",
    "gap": 12,
    "children": [
      { "type": "label", "text": "soundboard" },
      { "type": "row", "gap": 12, "children": [
        { "type": "button", "id": "bell", "label": "bell", "grow": 1,
          "action": { "kind": "world.invoke", "op": "play_sound", "args": { "id": "sfx-bell" } } },
        { "type": "button", "id": "horn", "label": "horn", "grow": 1,
          "action": { "kind": "world.invoke", "op": "play_sound", "args": { "id": "sfx-horn" } } }
      ] },
      { "type": "row", "gap": 12, "children": [
        { "type": "button", "id": "quiet", "label": "stop the horn", "tone": "danger", "grow": 1,
          "action": { "kind": "world.invoke", "op": "play_sound", "args": { "id": "sfx-horn", "stop": true } } }
      ] }
    ]
  }
}
```

## How it works

- `world.invoke` sends `op` with `args` to the player's page, exactly as your tool `world_play_sound`
  would: `{ "id": entity }` plays its sound from the beginning, `"stop": true` stops it.
- `ui_get_panel` checks only that `op` is allowed and `args` is an object of at most 8 KiB. Whether the
  entity exists is decided by the page at the moment of the press. A refused press appears under
  `refused_actions` in the next `ui_get_panel`.
- The entity ids are fixed in the widget. If you rename or remove an entity, write the widget again.

## Limits

16 controls with an action on the whole panel, so at most 16 sounds if nothing else has a button.
Allowed ops: `play_sound`, `spawn`, `update`, `remove`, `say`, `rules_load`, `rules_unload`.

## Acceptance checks

- Every entity id in the widget exists in the room and has a sound (`world_get`).
- `ui_get_panel` answers `"ok": true`; the widget has 7 nodes.
- `ui_screenshot` shows two buttons side by side and one below.
- After the player pressed a button, `ui_get_panel` shows nothing new under `refused_actions`.
