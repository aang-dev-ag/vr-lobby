# Working on vr-lobby

Shared memory for coding agents lives in [`agents/memory/`](agents/memory/README.md). Read its index
before starting, open the notes that bear on your task, and update them when you learn something
the code and git history do not show.

## Current Focus (2026-12-28)

- **Stabilize the web client (`web/`) first.** The native Rust Steam Frame client (`frame/`) is on the back burner until `web/` is solid.
- Do **not** proactively port features to `frame/`, enforce `frame/` parity, or block `web/` changes on `frame/` unless explicitly asked.

- What to build and the guardrails: [REQUIREMENTS.md](REQUIREMENTS.md)
- Platform traps and dated history: [NOTES.md](NOTES.md)
- Design and milestones: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Ideas backlog (candidates to probe, plan, and potentially execute): [docs/IDEAS.md](docs/IDEAS.md)
- Agent world (players' AI agents building in the room; assets, rule sets, speech, screenshots): design [docs/AGENT-WORLD.md](docs/AGENT-WORLD.md),
  use and examples [docs/AGENT-WORLD-GUIDE.md](docs/AGENT-WORLD-GUIDE.md), engines
  [docs/WORLD-PHYSICS.md](docs/WORLD-PHYSICS.md), wire format [protocol/world.md](protocol/world.md), bridge
  [bridge/README.md](bridge/README.md) and its protocol with the page [protocol/bridge-v2.md](protocol/bridge-v2.md)
  (the older Node bridge in `tools/lobby-bridge/` is no longer spoken to by the page)
- Hosted agent and its panel (the bridge runs an agent over ACP; the agent writes its own VR panel as JSON): design and
  status [docs/ACP-AGENT-UI.md](docs/ACP-AGENT-UI.md), contract [protocol/agent-ui.md](protocol/agent-ui.md)

Before pushing changes to `web/`: `pnpm test && pnpm typecheck && pnpm build` (run in `web/`).
Before pushing changes to `bridge/`: `cargo clippy --all-targets -- -D warnings && cargo test && cargo deny check` (run
there; format as [its README](bridge/README.md#build-and-test) says), and `pnpm test` in `web/` if you touched its
protocol types, its limits, the examples or the guide, which are tested from there.
Before pushing changes to `tools/lobby-bridge/`: `npm test && npm run typecheck` (run there).
After changing the script sandbox (`web/src/world/rules/`): `node scripts/check-rules-sandbox.mjs` in `web/` (needs Playwright), which is not part
of `pnpm test`.
