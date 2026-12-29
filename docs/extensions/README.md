# Example extensions for the lobby bridge

Folders to copy into the bridge's configuration directory, under `extensions/`, and to change
there. Nothing here is built into the bridge: it reads them as files
([docs/BRIDGE-EXTENSIONS.md](../BRIDGE-EXTENSIONS.md)).

- [`conversations/`](conversations/): the spoken commands for conversations, written as scripts.
  `builtin.rhai` does what the bridge does by itself for "new conversation", "list conversations",
  "conversation two" and "open this in the desktop app", as something to start from.
  `more.rhai` adds three that the bridge does not have: "archive this", "park the others" and
  "call this boats".

To use one, copy its folder and name it in `extensions/extensions.toml`:

```toml
use = ["conversations"]
```

Then run `vr-lobby-bridge config check`, which says what was taken and what was left out and why.
