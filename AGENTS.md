# Working on vr-lobby

Shared memory for coding agents lives in [`agents/memory/`](agents/memory/README.md). Read its index
before starting, open the notes that bear on your task, and update them when you learn something
the code and git history do not show.

- What to build and the guardrails: [REQUIREMENTS.md](REQUIREMENTS.md)
- Platform traps and dated history: [NOTES.md](NOTES.md)
- Design and milestones: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

Before pushing changes to `web/`: `pnpm test && pnpm typecheck && pnpm build` (run in `web/`).
