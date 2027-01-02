# Agent memory

One fact or topic per file, short, in plain Markdown. This is for what an agent would otherwise have
to rediscover; it does not replace [NOTES.md](../../NOTES.md) (project history) or `docs/`.

| Note | Read it when |
|---|---|
| [project-state.md](project-state.md) | Starting any task: what exists, what does not, what is unverified |
| [full-room.md](full-room.md) | Touching what runs per entity (per frame, per change, on joining), or the limit of entities in a room |
| [steam-frame-visuals.md](steam-frame-visuals.md) | Touching rendering in `web/`, or wanting what was measured on a Steam Frame |
| [performance-gate.md](performance-gate.md) | Adding or changing `web/` rendering, VR loops, canvases, shaders, or checking `>72 FPS` budgets |
| [screen-share-cost.md](screen-share-cost.md) | A shared screen slows the viewer down, or touching video quality |
| [agent-world.md](agent-world.md) | Touching `web/src/world/`, the lobby bridge, their docs, or anything named "agent" in `main.ts` |
| [embodied-agents.md](embodied-agents.md) | Touching `web/src/world/puppets/puppets.ts`, `puppetView.ts`, the `puppet_*` tools, `world.puppet` in scripts, or anything about puppets and agents' bodies |
| [testing-web-rendering.md](testing-web-rendering.md) | Checking a visual or WebXR change without a headset |
| [fluidvoice-local-api.md](fluidvoice-local-api.md) | Speech to text with a FluidVoice app, or `openai-batch` STT |
| [common-ui.md](common-ui.md) | Touching `web/src/ui/`, windows, `world_build`, or adding a UI element |
| [minimal-bridge.md](minimal-bridge.md) | Touching `minimal-bridge/` or `web/src/minimalBridge/` |
| [wrist-menu.md](wrist-menu.md) | Adding, moving or removing anything on the VR wrist menu |
| [storage-sync.md](storage-sync.md) | Keeping anything in the browser, sharing it with the friend, or touching `web/src/store/`, `web/src/sync/` |
| [sharing-the-peer-connection.md](sharing-the-peer-connection.md) | Sending anything large from one page to the other |
| [avatar-v2.md](avatar-v2.md) | Touching `web/src/avatar/`, the face model, the realistic head, or wanting what they cost |
| [screen-sound.md](screen-sound.md) | Touching the sound of shared screens, or a player says they hear an echo or not the other's PC |
| [rooms.md](rooms.md) | Touching `web/src/world/rooms/`, portals, `savedRoom.ts`, or anything that clears or refills the world; windows, panels or screens that belong to a room |
| [plugins.md](plugins.md) | Touching `web/src/plugins/`, `LobbyScene.surroundings`, or what stands in a plugin's room |
| [smooth-motion.md](smooth-motion.md) | Something in the room stutters or lags, or touching `worldRuntime.ts`, `playback.ts`, `easing.ts`, `drivePath.ts` |
| [communicator.md](communicator.md) | Touching `communicator/`, or the Rust crates it takes from `crates/` |
| [fireworks.md](fireworks.md) | Touching the fireworks show (`web/src/scene/fireworks/`), or adding another show in the sky |

## Rules

- Add a line to the table for every new note. Correct a note that turns out wrong; do not add a second one.
- Say how a fact is known: measured on the headset, seen in an emulator, or taken from research. Never
  let an emulator result read like a headset result.
- Use absolute dates.
- This repository may be public: no keys, invite links, IP addresses, hostnames, or personal details.
- [TURN relay](turn-relay.md): not implemented, not needed; change nothing about it until the player asks.
