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
- **Scripts (Rhai, `ext/script/`) never run on a tokio thread and never hold `Hosted`'s lock.** `Scripts::call` hands
  the call to the one `scripts` thread through a bounded queue and waits at most `WAIT_LIMIT`; the caller in
  `hosted/scripted.rs` builds the input under the lock, lets go, awaits, then locks again to carry out what was asked.
  Keep that order. Nothing that runs per audio chunk, frame or panel tick may call a script.
- **A host function of a script only pushes an `Asked`** (or reads a string). Never add one that waits, locks
  something of the bridge's, reads a file or returns live state: the script thread must stay stoppable, and what a
  script may do is decided in `Hosted::carry_out`, not in the function.
- **Rhai's own `LanguageCorePackage` is left out on purpose**: it has `sleep`, which blocks where `on_progress`
  cannot reach. The crate is built with `no_closure` because captured variables are shared values behind locks with
  retry sleeps. Never enable `unchecked`. A test (`ext/script/tests`) lists what must not be callable; add to it when
  adding a package.
- **Rhai names `smartstring` (MPL-2.0) as a dependency whatever its features.** With `compact_str` it does not use
  it, so `bridge/patches/smartstring` is an empty crate patched in over it and `deny.toml` is unchanged. On a Rhai
  upgrade the build fails there if that stops being true; do not answer that by allowing MPL.
- **Extension `api` is 2 since scripts.** An older bridge says "update the bridge" for `api = 2`; scripts with
  `api = 1` are refused so that this stays true.
- Another script language means a new `Runtime` in `ext/script/` and a bridge release; there is deliberately no
  out-of-process runtime. Example scripts live in `docs/extensions/` (outside `bridge/`, so editing them publishes
  nothing) and are run by `tests/scripts.rs`.
- **The shared pack (2026-12-29, `ext/pack/`, `pack/` in the repository)** is a layer of extensions below the local
  ones, fetched from `<site>/bridge-pack/v1/`. Keep these: everything of it is `Origin::Elsewhere` whatever its
  signature (`pack::origin()`); `ToolSet::build` never puts a tool whose definition is the pack's among the unasked,
  not even from the owner's list; `pack::validate` refuses the whole pack on any fault and on any file no reader
  takes (so adding a kind of file to extensions means the pack reader sees it through `Seen`); `pack::in_use`
  re-checks signature and hashes on every load. The pack key is not the release key. `ext/pack/tests/limits.rs` has
  one test per thing a pack may not do: add to it when adding a kind or a key.
- **`pack/` must stay outside the paths of `release-bridge.yml`**, and holds only files of extensions plus
  `README.md` (not published). `deploy-pages.yml` publishes it; its `pack` job runs the newest *released* bridge's
  `pack check`, so a pack that needs a bridge feature of the same push is checked by the bridge before it: put such
  things into an extension with a higher `api`.
- A new key in an extension's files needs a higher `API` (`ext/manifest.rs`): an older bridge then leaves that
  extension out of the pack and takes the rest, instead of refusing the whole pack for an unknown field.
- `tests/hosted.rs` is near the 1000-line limit: tests of scripted actions go in `tests/scripts.rs`, which has a
  small rig of its own.
