# Persona instructions reference files and tools personas do not have

**Priority: High**

Found by auditing the files that set instructions for personas.

## Where persona instructions are set

- `web/src/minimalBridge/assistant/template.ts` — `ASSISTANT_INSTRUCTIONS` for the default Assistant persona.
- `web/src/persona/guppiTemplate.ts` — GUPPI character and task instructions.
- `docs/personas/guppi.md` — the copy-pasteable copy of GUPPI's instructions.
- `web/src/persona/character.ts` — character presets merged into every persona's instructions.
- `web/src/minimalBridge/mcp/instructions.ts` and `web/src/minimalBridge/acp/prompts.ts` — the shared room manual and introduction injected into every persona's prompt.

## What is wrong

1. **The shared room manual references lobby source files personas cannot reach.**
   `web/src/minimalBridge/mcp/instructions.ts:53` tells every agent, personas included, to use
   `docs/UI-COMPONENTS.md`, `web/src/ui/`, `web/src/world/prototypes/`, and `AGENTS.md`. Persona
   agents run in their own sandboxed workspace and do not have the lobby repository; only the
   `AGENTS.md` clause is conditional ("If you have the lobby's code as a project folder…").
   `web/src/minimalBridge/acp/prompts.ts:17-32` also says "This directory is your workspace" and
   injects that manual into `personaPrompt`.

2. **The shared prompt advertises tools a persona may not be granted.**
   The persona introduction and `HOSTED_INSTRUCTIONS` list `world_*`, `window_*`, `rules_*`,
   `puppet_*`, `picture_*`, and the `panel_*` tools generically, but tools are filtered per persona
   by `room_tools` in `web/src/minimalBridge/hosts.ts:239-243` and
   `web/src/minimalBridge/personas.ts:63-84`. A persona without a group is still told it has those
   tool families; for example, `PANEL` (`web/src/minimalBridge/mcp/instructions.ts:39-40`) says it
   can use `panel_*` even for personas whose `room_tools` omits `panel`.

3. **Assistant instructions assume optional T3 Code tools and computer/file access.**
   `web/src/minimalBridge/assistant/template.ts:24-44` says "You have the T3 Code tools", to call
   `t3_thread_launch` / `t3_thread_read` / `t3_thread_send`, to have a thread edit `config.toml` and
   run `vr-lobby-minimal-bridge config check`, and to "find such things out on the computer". Those
   T3 tools only exist when the player optionally adds and signs the agent in to the `t3-code` MCP
   server; the page itself only exposes `thread_watch` / `thread_unwatch` / `thread_list`, and the
   agent itself is sandboxed. Lines 35-36 have a fallback ("If you have no T3 Code tools…"), so this
   is a conditional assumption rather than a hard dead end.

4. **GUPPI is fine with its defaults, but its instructions assume its default room-tool groups.**
   With the default room tools (`panel`, `windows`, `rules`, `puppets`, `screenshot`, `world`), the
   tools named in GUPPI's instructions are available, and `history_read` is explicitly guarded with
   "If `history_read` is present". It has no file-access instructions beyond the boundary not to
   touch the owner's files/keys. If a user removes GUPPI's default room-tool groups, its `panel_*` /
   `rules_load` / `puppet_catch` instructions still point at tools it no longer has.
   `docs/personas/guppi.md` is setup documentation for the player, not the prompt itself.
