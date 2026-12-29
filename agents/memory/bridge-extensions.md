# Bridge extensions (2026-12-29)

Reference: [docs/BRIDGE-EXTENSIONS.md](../../docs/BRIDGE-EXTENSIONS.md). This note holds what the code does not say.
Read from the code and its tests unless it says otherwise; nothing here was tried in a headset.

- **A new room tool that the page can carry out is not a bridge change.** Add the op to the page, and the tool as an
  extension file. Add it to `assets/tools.json` (with a `run` entry) only when it should be there for everyone without
  a file; that is a bridge release.
- **Every tool in `assets/tools.json` needs `run`**, and the golden test in `mcp/defs/tests.rs` lists what each one
  sends the page. A new built-in tool fails that test until it is added to the list, on purpose.
- **Who may skip the question is decided in one place**: `ToolSet::build` (`mcp/defs.rs`). Built-in names in
  `UNASKED_ROOM_TOOLS`, minus every tool a file defines or changes, plus `overrides/tools.toml` `unasked`, minus its
  `ask`. Do not add another way in, and never let an extension file carry such a list: extensions are the layer meant
  to arrive from elsewhere later.
- **`Extensions::current()` reads nothing; `fresh()` looks at file dates** and reloads on a change. `fresh()` is for
  tool listings and conversation starts only. Do not call it from anything that runs per audio chunk, per frame or per
  panel tick.
- `release-bridge.yml` runs on `bridge/**` (not `*.md`). Example extension files that should change without a release
  must live outside `bridge/`.
- `tests/node.rs` writes a file and lists the tools at once, so a throttle on `fresh()` would break it.
- **A new note of the lobby goes into `assets/strings.toml`**, and the code asks for it by name (`self.text("note.…")` in
  `hosted/`). A test reads `hosted/*.rs` for such names and fails on one without a text. What an agent is told is not
  a string: it stays in the code.
- **A new spoken command is a `[[command]]` in `assets/commands.toml` plus an action in `host_commands.rs`.** The
  matcher (`ext/phrases.rs`) takes the whole utterance or nothing; do not add a way to match part of one. The tests in
  `host_commands.rs` are the fixture: they list what is and is not a command, and were kept unchanged when the
  hand-written matcher became data (2026-12-29).
- `auto_approve.on` can only be said in the built-in words (`host_commands::NOT_FOR_FILES`).
