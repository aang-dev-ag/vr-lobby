# Examples

Small scenes and games for the [agent world](../../docs/AGENT-WORLD.md), as data. The
[guide](../../docs/AGENT-WORLD-GUIDE.md#worked-examples) explains each one.

| File | Shows |
|---|---|
| [`01-ball.json`](01-ball.json) | A ball on a stand, to throw |
| [`02-goal.json`](02-goal.json) | A goal made of a sensor, with a score board |
| [`03-tower.json`](03-tower.json) | Stacked blocks with the `rapier` engine |
| [`04-live-physics.json`](04-live-physics.json) | Zero gravity, slow motion and back, while a ring is moving |
| [`05-board.json`](05-board.json) | A noughts-and-crosses board without physics |
| [`06-assets.json`](06-assets.json) | A model, a texture and a sound from the files in [`assets/`](assets/generate.js) |
| [`07-goal-rules.json`](07-goal-rules.json) | A goal whose rules, loaded into the page, keep the score and put the ball back |
| [`08-orbit-script.json`](08-orbit-script.json) | A script that moves planets without a physics engine and reacts to a grab |
| [`09-oxo-puppets.json`](09-oxo-puppets.json) | Noughts and crosses with seats: a side can be a puppet, whose agent the script wakes when it is its turn |
| [`assets/generate.js`](assets/generate.js) | Makes `house.glb`, `planks.png` and `chime.wav` (they are committed, as 06 names them by hash) |

## Running one

With the [bridge](../../bridge/README.md) running and the lobby page connected:

```sh
vr-lobby-bridge run-example protocol/examples/01-ball.json protocol/examples/02-goal.json
```

It joins the bridge as an agent does, over `/mcp`; `--url` names another bridge's. A step that is
refused ends the run with the error. Running an example twice gives `exists`: clear the world first.
That does not end the rule sets of 07, 08 and 09; loading them again replaces them.

## Format

```json
{
  "title": "What it is",
  "steps": [
    { "op": "spawn", "args": { "spec": { "id": "sign", "pos": [0, 1.5, 0], "label": { "text": "Hello" } } } },
    { "op": "remove", "args": { "id": "sign" }, "wait_s": 5 }
  ]
}
```

| Field | Meaning |
|---|---|
| `title` | Printed when the example runs |
| `steps` | Carried out in order, each after the one before has succeeded |
| `op`, `args` | An op of the [page protocol](../bridge-v2.md) and its arguments, `rules_load` included |
| `args.file` | For `asset_put` only, in place of `data_b64`: a file next to the example |
| `wait_s` | Optional: seconds to wait before the step |

`web/src/world/examples.test.ts` runs every `.json` file here through the page's own validators and
store, one by one and one after another, and checks that the guide quotes them as they are. Over
MCP, `args.spec` and `args.physics` are the arguments of `world_spawn` and `world_set_physics`
themselves.
