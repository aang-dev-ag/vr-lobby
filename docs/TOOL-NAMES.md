# The agents' tools: names, and how to move to the new ones

On 2027-01-01 the tools that agents use in the room got one scheme of names, and their texts got about 70% shorter.
This page is for a player, or an agent of theirs, who has saved something that names a tool.

## Nothing breaks today

- A call by an old name is carried out as the tool that took its place.
- Persona instructions, your own instructions for agents, an agent's notes and the descriptions of saved behaviors are
  **told** to agents with the new names in them. What you stored stays as you wrote it.
- **Scripts do not change.** `world.spawn`, `world.puppet.move`, `world.say` and the rest of the script language, the
  tables of rule sets, `game.json` and the actions of panel buttons are as they were.

The old names go away with the next change of names, so bring saved things over when it suits you.

## Old and new

| Old | New |
|---|---|
| `lobby_say` | `chat_say` |
| `lobby_next_request` | `chat_next` |
| `lobby_voice`, `puppet_volume` | `voice_set`, with `voice`, `volume` or both |
| `lobby_set_name` | `agent_set_name` |
| `lobby_task` | `agent_set_task` |
| `lobby_lead` | `agent_set_lead` |
| `lobby_screenshot` | `picture_take` |
| `lobby_get_picture` | `picture_get` |
| `photo_frame` | `picture_frame` |
| `photo_send` | `picture_send` |
| `lobby_debug` | `debug_get` |
| `world_clear` | `world_remove` with `all: true` |
| `world_events` | `world_get_events` |
| `world_upload_asset` | `asset_upload` |
| `world_assets` | `asset_list` |
| `window_help` | `help_read` with `topic: "windows"` |
| `world_build` without `code` | `help_read` with `topic: "build"` |
| the manual in the description of `rules_load` | `help_read` with `topic: "rules"`, `"scripts"`, `"puppet_scripts"`, `"shared_scripts"` or `"saving"` |
| `ui_get`, `ui_state_get` | `panel_get`, which has the state in it |
| `ui_set`, `ui_patch`, `ui_clear` | `panel_set`, `panel_patch`, `panel_clear` |
| `ui_state_set` | `panel_set_state` |
| `ui_recipes` | `panel_help` |
| `ui_screenshot` | `panel_take_picture` |
| `memory_delete` | `memory_remove` |
| `thread_watches` | `thread_list` |
| `persona_say` (2027-01-02) | `conversation_start`, then `conversation_say` |

Every other tool kept its name.

## For an agent asked to bring its player's saved things over

Say to your agent: "Read docs/TOOL-NAMES.md in the lobby's repository and bring my saved things over." Then, agent:

1. **Behaviors.** `behavior_list`, and for each that is not `built_in`, has no `game` and is not marked `friend`,
   `behavior_list` with its `name`. If a comment or a text in its script names an old tool, change only that and
   `behavior_save` it under the same name with the same `about` and `vars`. Leave calls on `world.` alone.
2. **Your notes**, if you have `memory_list`: `memory_read` each, and `memory_save` those that name an old tool.
   `memory_read` already shows you the new names, so saving what it gave is enough.
3. **The games folder and other files**, if you can write files on your player's computer: look for the old names in
   `games/*/`, in your project's `AGENTS.md` or `CLAUDE.md`, and in permission lists that name tools one by one, such
   as `mcp__vr-lobby__lobby_say`. In a permission list the new name has to be **added**, or the tool is asked about.
4. **Personas.** You cannot change these. Tell your player which of theirs name an old tool, and the new words: they
   change them in the persona editor, and allow the persona again where it asks.
5. Say in a sentence or two what you changed and what is left for your player.

## For who changes the tools

- A name is the thing and then what is done with it: `world_spawn`, `picture_take`, `agent_set_name`. Look for the tool
  that does it already before you add one.
- A description says what an agent has to know **before** it calls. Every conversation pays for it, so the manual goes
  into `help_read` ([help.ts](../web/src/agents/host/mcp/help.ts)) and the size is held by
  [tool-budgets.json](../web/tool-budgets.json).
- A schema holds the types, choices and ranges that help to write the call. The page checks the rest.
- A new name needs a line in [oldNames.ts](../web/src/agents/host/mcp/oldNames.ts) and in the table above. Take out
  those that are there from the change before.
