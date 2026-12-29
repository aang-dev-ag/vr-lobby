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

| `provides` | File | Since api |
|---|---|---|
| `tools` | `tools.toml` | 1 |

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
