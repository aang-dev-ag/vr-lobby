# Extending the lobby bridge with files

The bridge is built so that most changes to what it offers are a file edit, not a rebuild and a
release. This page is the reference for those files. They are read from the bridge's own
configuration directory on this computer (`vr-lobby-bridge config path` shows it), and from nowhere
else.

```text
<config dir>/
  config.toml
  overrides/              your own word on what is built in (bridge/README.md)
  extensions/
    extensions.toml       the manifest: which folders beside it are in use
    <name>/
      extension.toml      its api and what it provides
      tools.toml          tools that the page carries out
      strings.toml        what the lobby says
      commands.toml       what the player can say to the lobby
      prompt.md  guide.md  recipes/<name>.md  behaviors/<name>.js
```

## Layers

Lowest first: what is compiled into the bridge, then the extensions in the order the manifest lists
them, then `overrides/`. A later layer wins. `overrides/` stays what it was: everything
[the README](../bridge/README.md#changing-what-is-built-in) says about it still holds.

Only `overrides/tools.toml` says which tools a hosted agent uses without asking you. An extension
cannot, whatever it contains. That is deliberate: extensions are the layer that may one day arrive
from elsewhere (a signed pack published with the page, not built yet), and `overrides/` and the
manifest are the files that only ever exist on your computer.

## The manifest

`extensions/extensions.toml`:

```toml
api = 1                      # optional
use = ["weather", "mine"]    # folders beside this file, lowest layer first
```

A folder's name is of `a-z`, `0-9`, `-` and `_`. A folder that is not listed is not read. A key
this bridge does not know makes the manifest unusable, and then no extension is used.

## An extension

`extensions/<name>/extension.toml`:

```toml
api = 1
about = "Fog and rain."      # optional, for whoever reads the file
provides = ["tools"]
```

`provides` names what the folder has; only what is named is read. An `api` higher than the
bridge's, a kind it does not know or any other key it does not know leaves that one extension out,
whole, with the reason in the log and in `config check`. So an older bridge ignores what it cannot
run instead of running part of it.

| `provides` | File | What it is |
|---|---|---|
| `tools` | `tools.toml` | [Tools](#tools) that the page carries out |
| `strings` | `strings.toml` | [What the lobby says](#what-the-lobby-says) |
| `commands` | `commands.toml` | [Spoken commands](#spoken-commands) |
| `prompt` | `prompt.md` | What a hosted agent is told first, as `overrides/prompt.md` |
| `guide` | `guide.md` | The panel guide, as `overrides/guide.md` |
| `recipes` | `recipes/<name>.md` | Panel recipes, as `overrides/recipes/` |
| `behaviors` | `behaviors/<name>.js` | Rule scripts kept by name. One an agent saved (`behaviors/` in the config directory) comes before one of an extension, and that before a built-in one. |

A file that is named and missing, or that cannot be used, is left out by itself and named in
`config check`; the rest of the extension is still taken.

## Tools

Every room tool has a `run` entry that says how it is carried out. The built-in ones are in
[`assets/tools.json`](../bridge/crates/vr-lobby-bridge/assets/tools.json); most of them only pass
the call on to the page. A file adds tools of that kind, or changes one:

```toml
# extensions/weather/tools.toml
[[tool]]
name = "world_fog"
title = "Fog"                          # optional
description = "Sets the fog of the room. density 0 clears it."
run = { page = "set_fog", under = "fog", caller = "agent" }

[tool.schema]                          # JSON Schema of the arguments; without it the tool takes none
type = "object"
properties = { density = { type = "number", minimum = 0, maximum = 1 } }
required = ["density"]
additionalProperties = false
```

### `run`

| Key | Values | Meaning |
|---|---|---|
| `page` | an op of the page | The page carries the tool out, and its answer is the tool's answer. |
| `args` | `"as_is"` (default), `"none"` | Send the call's arguments, or none. |
| `under` | a key | Send the arguments as the value of this key: `{ "<key>": { … } }`. |
| `caller` | `"none"` (default), `"agent"`, `"body"` | `agent` adds `by`, the calling agent's id. `body` adds `by` and, for a hosted agent, `convo`, its conversation: for ops that mean the caller's own puppet. |
| `timeout` | `"op"` (default, 5 s), `"move"` (15 s) | How long the page has. |
| `one_of` | argument names | Exactly one of them has to be given. |
| `builtin` | a name | The bridge does the work itself. Only in the compiled table, never in a file. |

`by` and `convo` are always set by the bridge. In a tool from a file, whatever the agent gives under
those names is dropped first, so an agent cannot say it is someone else.

A file cannot: take the place of a tool whose work the bridge does itself (`lobby_say`,
`lobby_screenshot`, `world_upload_asset`, `rules_load`, the `behavior_*` and `ui_*` tools, …); name
a tool `ui_…`; or reach the ops the bridge keeps for itself (`room_caption`, `say`, `speak`,
`screenshot`, `ui_screenshot`, `asset_put`). At most 64 tools in a file, 256 KiB a file.

The page has to know the op. A new op is a change to the page (`web/`), which ships by itself;
the tool for it then needs no bridge release.

### Asking first

A tool that a file defines **or changes** is asked about before a hosted agent uses it, also when
the built-in tool of that name was not. To have it used without asking, say so yourself:

```toml
# overrides/tools.toml
unasked = ["world_fog"]
```

### When a change takes effect

The files are read when the bridge starts, when the configuration is reloaded, and whenever one of
them has changed by the time an agent lists the tools or a conversation starts. Nothing is read
again while they stay as they are. Agents keep the list of tools they were given, so a new tool is
there in the next conversation.

All of it is read into one set, which replaces the one before as a whole. A file that cannot be
used is left out, with everything else still taken, and named in the log and by
`vr-lobby-bridge config check`. One exception, as before: with a broken `overrides/tools.toml` the
hosted agent asks before every room tool, as the file may have said to ask about one.

## What the lobby says

Every caption and conversation line of the lobby itself has a name and a text. The texts that come
with the bridge are in [`assets/strings.toml`](../bridge/crates/vr-lobby-bridge/assets/strings.toml);
a file replaces the ones it names:

```toml
# extensions/mine/strings.toml
[note]
new_started = "Fresh page."
now_in = "Back in {title}."
```

`[ack]` is what the conversation shows the lobby made of a spoken command, `[note]` what it says
as a caption, `[title]` and `[mark]` how it names a conversation and what it is doing. A text may
leave a `{placeholder}` out and may not use one the built-in text does not have: it would be read
out as it stands. 1 to 400 characters each. A file may also give texts under names of its own.

What an agent is told (the prompt, the notes the bridge puts around the player's words) is not
among these.

## Spoken commands

What the player can say to the lobby itself, instead of to their agent. The commands that come
with the bridge are in [`assets/commands.toml`](../bridge/crates/vr-lobby-bridge/assets/commands.toml);
a file adds ways to say one:

```toml
# extensions/mine/commands.toml
[words]
pile = ["pile", "stack"]

[[command]]
action = "conversation.new"
say = ["clean slate", "fresh {pile}"]
# replace = true    # instead of the ways the layers below have, not beside them
```

A pattern is held against the words of what was said, in lower case and without punctuation:

| In a pattern | Takes |
|---|---|
| `word` | that word |
| `(a\|b c)` | one of several ways |
| `[a\|b c]` | the same, or nothing |
| `{name}` | one word of the list `name` under `[words]`; `session` and `sessions` come with the bridge |
| `{number}` | `one` to `nine`, or `1` to `9` |
| `{text}` | whatever else was said, 1 to 12 words; only as the last of a pattern |

**The whole of what was said has to fit.** Speech can be misheard, and a sentence that only
mentions a command is for the agent: with `say = ["clean slate"]`, "clean slate" is the command and
"give me a clean slate" is not. This rule is in the matcher and no file changes it. Only speech is
looked at, never typed text, and at most 200 characters. A higher layer's commands are tried first,
then in the order they are written.

| `action` | Does |
|---|---|
| `conversation.new` | starts a new conversation |
| `conversation.list` | reads the conversations out |
| `conversation.open` | goes to the one of that number; its patterns need `{number}` |
| `conversation.desktop` | hands the one in front to the Claude desktop app |
| `auto_approve.off` | turns auto-approve off |

`auto_approve.on` is said in the words that come with the bridge and in no others: a file cannot
add a way to it, and saying it still only asks you to confirm on the panel.
