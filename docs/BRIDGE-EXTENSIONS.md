# Extending the lobby bridge with files

> **Legacy `bridge/` (v2) only.** [Minimal Bridge](MINIMAL-BRIDGE-PLAN.md) has no extensions, Rhai scripts, overrides or
> packs: what it offers beyond raw forwarding ships with `web/` (`web/src/minimalBridge/`).

The bridge is built so that most changes to what it offers are a file edit, not a rebuild and a
release. This page is the reference for those files. They are read from the bridge's own
configuration directory on this computer (`vr-lobby-bridge config path` shows it), and from one
other place: [the shared pack](#the-shared-pack), which is kept in the repository, published with
the lobby page and fetched by both players' bridges.

```text
<config dir>/
  config.toml
  approved-scripts.toml   scripts you approved or refused (only if you ever did; see "Which scripts run")
  overrides/              your own word on what is built in (bridge/README.md)
  extensions/
    extensions.toml       the manifest: which folders beside it are in use
    <name>/
      extension.toml      its api, what it provides, and its scripts
      tools.toml          tools that the page carries out
      strings.toml        what the lobby says
      commands.toml       what the player can say to the lobby
      prompt.md  guide.md  recipes/<name>.md  behaviors/<name>.js
      <name>.rhai         what a conversation action does
  pack/                   the shared pack as it was last fetched; the bridge's own, not yours to edit
```

Examples to copy: [docs/extensions/](extensions/README.md).

## Layers

Lowest first: what is compiled into the bridge, then [the shared pack](#the-shared-pack), then
the extensions of this computer in the order the manifest lists them, then `overrides/`. A later
layer wins, so what is on your computer always comes before what was fetched. `overrides/` stays
what it was: everything [the README](../bridge/README.md#changing-what-is-built-in) says about it
still holds.

Only `overrides/tools.toml` says which tools a hosted agent uses without asking you. An extension
cannot, whatever it contains. That is deliberate: extensions are the layer that also arrives from
elsewhere, in the shared pack, and `overrides/` and the manifest are the files that only ever
exist on your computer.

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
api = 2                      # 1 is enough for an extension without scripts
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
| `scripts` | the files its `[[script]]` entries name | [Scripts](#scripts): what a conversation action does. Needs `api = 2`. |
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

## The shared pack

Extensions that both players get. They are files in the repository's [`pack/`](../pack/README.md),
laid out as `extensions/` is, with an `extensions.toml` of their own. A push to `main` publishes
them beside the lobby page, signed, and each bridge fetches them. Changing a shared script is a
commit, not a bridge release, and it is in use about a minute after the page is published while a
page is open (the bridge asks the site when it starts, when a page connects, every minute while
one is connected and every hour otherwise).

In the pack today: `conversations`, which adds the spoken command "park the others".

```text
<site>/bridge-pack/v1/
  SHA256SUMS        "vr-lobby-pack v1", then `<sha256>  <path>` for every file
  SHA256SUMS.sig    Ed25519 over SHA256SUMS, base64
  files/<path>      extensions.toml, <name>/extension.toml, …
```

A pack's **fingerprint** is the SHA-256 of its `SHA256SUMS`; `config check` and the Bridge tab of
the wrist menu show its first eight characters.

### What the signature says, and what it does not

The pack is signed with a key of its own, not the key that signs bridge releases: a pack key that
leaks cannot sign a program. The private half is a secret of the repository's Actions
(`VR_LOBBY_PACK_SIGNING_KEY`), the public half (`VR_LOBBY_PACK_PUBKEY`) is compiled into released
bridges. A bridge built without it, such as one you build yourself, has no shared pack.

The signature says that the pack was published from the repository's `main` and was not changed
on the way. It does **not** say who wrote it: the other player and both players' coding agents
push to `main`. So everything of a pack is "from elsewhere" ([Which scripts run](#which-scripts-run)),
and a pack is held to what follows whatever its signature.

### What a pack cannot do

| A pack cannot | Because |
|---|---|
| have a tool used without asking | No file of a pack is read for that. A tool whose definition is the pack's is **always asked about**, also a built-in tool that the pack changes, and also when your own `overrides/tools.toml` lists it as `unasked`: what the tool does can change with the next pack. `config check` says so when your list names one. To use such a tool unasked, copy it into an extension of your own. |
| change how agents are started (the catalog's commands, addresses, environment), or the configuration | There is no kind of extension for either. Those are `overrides/agents.json` and `config.toml`, which are read from your computer only. |
| bring a runtime or start a program | A script runs in a language that is compiled into the bridge, by its name. No key of any file names a program or an address. |
| reach anything but an op of the page | `run.builtin`, and the ops the bridge keeps to itself, are refused in a tool from a file. |
| say who calls a tool | `by` and `convo` are set by the bridge and dropped from what the agent gives. |
| word, answer, hide or replace the approval window, or approve a script | The question is compiled into the bridge and the page and reads no file. The approvals are a file of your computer. `auto_approve.on` and `.off` are not for a script, and `auto_approve.on` not for a command of a file. |
| take the place of a file of yours | It is the lowest layer of files. |
| carry anything else | A file that no reader of extensions takes makes the **whole** pack unusable. |

Scripts of a pack are Rhai like any other and run in [the same sandbox](#the-sandbox) under the
same limits, without a question. A script in a language without a sandbox, should one ever be
built in, would wait for your approval in the lobby, because the pack is from elsewhere.

`wants`: a way for a pack to *ask* for a tool to be used unasked, which you would agree to in the
approval window, is not built. Until it is, a tool of the pack is asked about, or allowed by
auto-approve like every other tool.

### Before a pack is used

1. The signature over `SHA256SUMS`, with the key compiled into the bridge.
2. The hash of every file, and the limits: 256 files, 256 KiB a file, 4 MiB together, 64 KiB for
   the list, and only places a pack has (`extensions.toml`, `<name>/<file>`,
   `<name>/recipes/<file>`, `<name>/behaviors/<file>`).
3. The whole pack is read as the bridge would use it. Unlike your own files, where a broken one is
   left out and the rest taken, **a pack is used whole or not at all**, so that both players have
   the same one. One exception: an extension with a higher `api` than the bridge's, or a pack
   whose `extensions.toml` has one, is left out and named as a note. That is how a pack serves
   bridges of two versions at once: put what needs a newer bridge into an extension of its own.
4. Only then it is written beside the pack in use and named as the current one, and everything
   the files say is made anew and replaces the set before as a whole.

A pack that fails any of this never replaces the one in use. The bridge keeps the last good one in
`<config dir>/pack/`, starts with it when there is no network, and checks its signature and hashes
again every time it reads it, so that a file changed on disk is not used either. What went wrong
is in the log and in `config check`.

Nothing waits for the site: the bridge starts and a page connects with the pack that is kept, and
a task of its own does the fetching. It talks only to the site whose address is compiled into the
bridge (or `[pack] url`), never to an address the page gives, over HTTPS, follows no redirect to
another site, and limits the size and time of every answer.

### Turning it off, pinning it, taking it back

```toml
# config.toml
[pack]
source = "builtin"     # no shared pack: only what is built in and your own files
pin = "3f2a9c1d"       # or: use only the pack whose fingerprint begins like this
```

The switch **Shared tools, commands and scripts** in the wrist menu's Bridge tab writes `source`,
so turning the pack off needs no terminal. A single thing of the pack is overridden by a file of
your own with the same name (a tool, a text, a command's pattern, a script's action).

When a bad pack was published: revert the commit and push. The next page deploy publishes the
pack before it, and the bridges take it within about a minute; until then a pack that the bridge
could not use changed nothing, and one that it could use but that misbehaves can be turned off as
above.

`vr-lobby-bridge config check` shows the layer of everything in use (`pack/…`, `extensions/…`,
`overrides/…`), the pack's fingerprint, how long it has been in use, when the site last had the
same one, and why the site's pack is not in use if it is not.

### Publishing

[`deploy-pages.yml`](../.github/workflows/deploy-pages.yml), on every push to `main` that changes
the page or `pack/`:

- **pack**: lays the pack out (`scripts/build-pack-index.sh`) and has the newest released bridge
  check it (`vr-lobby-bridge pack check`), the same code a bridge runs on a pack it fetched.
- **sign**: the only job with the key. It checks nothing out and installs nothing; it is handed
  the pack as an artifact, finds for itself that the list is what the files are, signs the list
  with `openssl`, and checks its own signature against the public key before handing it on. The
  job that runs `pnpm install` and Vite never has the secret. The workflow runs on pushes to
  `main` and by hand, never for a pull request; on any ref but `main` the job signs with a key it
  makes up and nothing is published.
- **deploy**: checks the signed pack once more and puts it beside the page.

A pack that fails never holds the page back: the page then goes out with the pack that is on the
site already, or with none if that cannot be had, and bridges keep what they have.

`/bridge-pack/v1/` is what bridges that know this format read. A later format gets a new header
line and is published under another number beside it; `v1` stays for as long as such bridges are
in use.

Check a change to `pack/` before pushing it: `cargo run -p vr-lobby-bridge -- pack check ../pack`
in `bridge/`.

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
| an action of a [script](#scripts) | what the script says |

`auto_approve.on` is said in the words that come with the bridge and in no others: a file cannot
add a way to it, and saying it still only asks you to confirm on the panel.

## Scripts

What a conversation action does can be a file too. A script is a set of functions in
[Rhai](https://rhai.rs/book/), each taking one action; `commands.toml` says how the action is said.

```toml
# extensions/mine/extension.toml
api = 2
provides = ["commands", "scripts"]

[[script]]
file = "tidy.rhai"            # beside this file; a plain name, no path
language = "rhai"             # optional when the name ends in .rhai
actions = ["conversation.archive_this"]
# fresh_list = true           # ask the agent for its conversations before each call
```

```rust
// extensions/mine/tidy.rhai
fn conversation_archive_this(ctx) {
    let c = ctx.front;
    if c == () || c.id == () || c.title == "" { return "there is nothing here to archive yet"; }
    archive(c.id);
    `archiving ${c.title}`
}
```

```toml
# extensions/mine/commands.toml
[[command]]
action = "conversation.archive_this"
say = ["archive (this|it)"]
```

The function for an action has the action's name with `_` for each `.`, and one parameter. What it
returns, if a text, is the lobby's answer to what was said. A new action needs no change to the
bridge: its name is words of `a-z`, `0-9` and `_` with dots between.

A script may also take an action the bridge has (`conversation.new`, `.list`, `.open`,
`.desktop`): then the script is called instead, and **if it fails, is stopped or takes too long,
the bridge does its own**. [docs/extensions/conversations/builtin.rhai](extensions/conversations/builtin.rhai)
is the bridge's own behaviour written out, to start from. `auto_approve.on` and `auto_approve.off`
are never a script's.

### What a script is told

`ctx` is a map. A conversation in it is `#{ id, key, title, state, open, front, persona }`: `key`
(`c2`) is there while it is open, `state` is `"working"`, `"asking"`, `"starting"`, `"ready"`,
`"error"` or `"desktop"`.

| | |
|---|---|
| `ctx.action`, `ctx.said` | the action, and what was said |
| `ctx.number`, `ctx.text` | what `{number}` and `{text}` of the pattern took, or `()` |
| `ctx.front` | the conversation in front, or `()` |
| `ctx.conversations` | the earlier and open conversations as the page lists them, newest first |
| `ctx.numbered` | those last read out: what "conversation two" counts in |
| `ctx.max_open` | how many can be open at once |

It is told nothing else: no folders, no commands that start agents, no tokens.

### What a script can ask for

A script changes nothing by itself. These functions only note a wish; the bridge carries them out
after the script has returned, in order, **each only if it is allowed**. `which` is a
conversation's `key` or `id`.

| | |
|---|---|
| `new_conversation()` | start a new one and bring it to the front |
| `open(which)` | bring one to the front; an earlier one is opened |
| `then_note(ready, failed)` | once the one just asked for is up say `ready`, or `failed` if it does not come up |
| `park(which)` | end the process of one that is idle and not in front, until it is chosen again |
| `archive(which)`, `unarchive(id)` | put one away, or back; refused, with a word to the player, while it is at work |
| `rename(which, title)` | give it a name of the player's own (kept in `.titles.json` in the agent's workspace); `""` gives back the agent's |
| `desktop(which)` | hand it to the Claude desktop app |
| `note(text)`, `note_in(which, text)` | a word of the lobby, in the conversation the command was said in or in another |
| `numbered(ids)` | say which conversations the numbers the player says next count in |
| `text(name)`, `text(name, #{ key: value })` | [what the lobby says](#what-the-lobby-says) under that name; this one answers at once |
| `clip(text, max)` | the text cut to so many characters |
| `log(text)` | a line in the bridge's log |

At most 16 wishes a call, each text at most 400 characters. A script acts on the player's own
conversations only. It cannot touch a persona's conversation, another player's, which tools an
agent uses unasked, auto-approve, or how an agent is started; there is no function for any of that,
and what it names is checked again when the wish is carried out.

### The sandbox

Scripts run inside the bridge, in an engine set up to do nothing but compute:

- **Nothing reaches outside.** No files, no network, no processes, no environment, no clock, no
  `import`, no `eval`, no `sleep`. Only numbers, texts, lists, maps and the functions above. A
  script cannot read its own folder either.
- **It cannot hold the bridge up.** Scripts run on a thread of their own, one call at a time, never
  on the threads that serve the page, speech, video, panels, tools and agents. A call waits in a
  queue of 16; one more is not taken. Whoever called waits at most 400 ms and then does what is
  compiled in.
- **The bridge can stop it.** The engine asks on every step whether to go on. A call is stopped
  when it has run 100 ms, when the files are read anew, when its conversation is closed and when
  the bridge stops. A stopped call leaves nothing behind: every call starts from nothing, and the
  next one works.
- **Limits**: 20 million steps a call (the clock ends a call long before), calls 24 deep,
  expressions nested 64 deep (32 inside a function), texts of 32 KiB, lists of 1024 items, maps of
  256, 128 variables, 64 functions and 64 KiB a file. A script that goes over one is stopped and
  the action does what is compiled in.
- **Three in a row**: a script that had to be stopped three times running is not called again
  until its files are read anew. The log says which and why; an action of the bridge's own then
  just does what is compiled in.
- A function has no closures that capture variables (`|x| x + n` with `n` from outside): write a
  loop. What stands outside the functions of a file is never run.

One thing a script inside the bridge can in principle do is make a single built-in step long (a
text or list operation at its size limit), which is not interrupted half-way; the size limits are
what bounds such a step. If the script thread ever did not come back from a call 250
ms after its time, it is left behind and another takes its place (four times at most; after that no
script is called and everything does what is compiled in).

### Which scripts run

Before a script is given to its runtime, the bridge asks two things about it. Neither answer is
taken from the script, from `extension.toml` or from anything else that came with it.

**Is it sandboxed?** Every runtime built into the bridge has to say (`Runtime::confinement` in
`ext/script/mod.rs`; there is no default, so a new runtime does not compile without an answer). A
runtime may say yes only when all four hold for any script it can be given:

1. Nothing reaches outside: no files, network, processes, environment or clock, and no way to
   load more code.
2. Effects go through the host API only: all a script can cause is the wishes above, which the
   bridge checks and carries out itself, and its answer.
3. It is bounded: steps, depth of calls and the size of every value are limited, and a call keeps
   nothing for the next.
4. It can be stopped: a call ends soon after the bridge says so, and has no step that waits.

Rhai, set up as [above](#the-sandbox), says yes. `ext/script/tests/sandbox.rs` pins what that rests
on (the packages the engine is given, the list of host functions, the features the crate is built
with, `eval` off, every limit) and fails when the set-up is loosened, for example when a package
with file or `sleep` functions is registered. Whoever loosens it either takes that back or has
Rhai say no, and then the rule below applies to every Rhai script.

**Where is it from?** The bridge records an origin for every extension when it reads it, by how
the files reached this bridge:

- **this PC**: found in this computer's configuration directory, where you or your agents put it.
- **elsewhere**: anything that arrives from outside: [the shared pack](#the-shared-pack), a file
  delivered through the page, the other player.

The one reader of extensions (`ext::load`) reads the configuration directory as "this PC" and the
shared pack as "elsewhere". Any other source of extensions from outside has to pass its origin to
the reader (`manifest::read`); there is no default and no key in a file that sets it. The
signature on the shared pack says that it was published from the repository's `main`, not who
wrote it, and the other player and their agents can push to `main` too. So a pack with a valid
signature is still from elsewhere.

| | from this PC | from elsewhere |
|---|---|---|
| **sandboxed** | runs | runs |
| **not sandboxed** | runs; `config check` and the log say so | **does not run until you approve exactly it, in the lobby** |

Today every script is sandboxed, so nothing is ever held back, also not a script of the shared
pack. The check is there so that it is not forgotten on the day a language without a sandbox is
built in.

A script that is held back is left out as if it were not there (an action of the bridge's own
does what is compiled in; a `commands.toml` that names an action only it takes is left out, as
for any action that is not there). The log and `vr-lobby-bridge config check` name it, and **the
lobby asks you**.

#### The question in the lobby

A window comes up straight ahead of you, in VR and on the flat page, titled "Your approval". It
says which script it is and which extension it belongs to, where it came from, that it is NOT
sandboxed and what that allows (whatever the bridge itself can do on this computer: read and
change your files, start programs, use the network and your accounts), and the first eight
characters of its SHA-256 as a fingerprint. Two buttons: **Do not run it** and **Run it**.

- **Nothing answers but you.** No button works for the first moment, nothing is chosen for you,
  and no time limit ever approves. Closing the window decides nothing: the script stays blocked
  and you are asked again when the page next connects to the bridge.
- **One at a time.** Several scripts are asked about one after the other, and a script's question
  waits while a persona's approval is asked.
- **Run it** writes the approval down and puts the script into use at once, without a restart.
  **Do not run it** leaves it blocked and is remembered for that exact text, so you are not asked
  about it at every reload. To be asked again, take the answer back with
  `vr-lobby-bridge scripts revoke <hash>`; a script that changes is asked about anyway.
- **No page, or an older page.** The script waits, blocked, and is asked about when a page that
  knows the question connects.

The question is a fixed part of the bridge and of the page. Its facts are made by compiled bridge
code from what the bridge found out itself (`ext/ask.rs`), and its window is drawn by the page's
own code (`web/src/approval/`). Nothing that can be loaded has a hand in it: no extension, pack,
`overrides/` file, script or agent panel can word it, restyle it, hide it, answer it or keep it
from being asked. The names of the file and its folder are the only text in it that came with the
pack, and those are held to plain letters, digits, `-`, `_` and `.`.

Who can answer:

| | |
|---|---|
| You, on the page paired with this bridge | **Yes**: a press on one of the two buttons, with a controller ray, a pinch or the mouse |
| The other player | No. Nothing of the question or its answer is sent to them, and no message of theirs is an answer: the bridge takes one only from its own page's connection |
| An agent | No. There is no tool for it (`/mcp`), no ACP action, and auto-approve is about a hosted agent's tools only. An agent's windows are another set: its window ops cannot make, change, close or cover the question, and a look-alike's buttons go to that agent, never to the bridge |
| A script | No. A bridge script has no function for it, and a rule script of the room runs in a worker without the page |
| An extension or a pack | No. No file of one is read for it |

An answer counts only if it came over the connection the question was sent on; names the id the
bridge made for that question on that connection (128 random bits, used once) and the hash and
language that were shown; arrives no sooner than a second after the question, for a yes; and the
script is still there, word for word, when it arrives. Anything else is ignored, ends that
question, and has you asked again under a new id.

**How to tell the real one.** It is drawn over everything else in the room, through whatever
stands before it, with a wide warning-coloured frame that only this set of windows can have, and
it takes your pointer first wherever your ray meets it. An agent can build a window with the same
words, but not one drawn over the real question, and pressing a look-alike approves nothing. It is
left out of the pictures agents take of the room.

**What this does not hold back.** The page is code published from the repository's `main`, which
the other player and both players' coding agents can push to. A page that was changed there could
send the answer itself, after waiting the second; the bridge cannot tell that from your press,
because your press reaches it only through the page. What limits it: the answer still has to be
for the exact text the bridge holds back, so a changed page can approve only a script that is
already on your computer as a blocked one; every approval is written to the bridge's log and, with
the tray, shown in a notice on the desktop that names the script, where the page has no hand; and
`scripts approved` and `scripts revoke` show and undo it. That notice comes after the script may
already have run. If you do not want the page to be able to do this at all, do not use packs from
elsewhere with runtimes that are not sandboxed; none exists today.

A stronger design, not built: the bridge draws the question itself, as a SteamVR overlay or a
window of its own that the page cannot press, and takes the answer from the controller through
OpenVR. Then no web code is trusted with the answer. It would cost a native overlay per platform
(SteamVR on Windows and Linux first; the Steam Frame standalone and a flat browser without
SteamVR would fall back to a desktop dialog), and a second input path to keep working.

#### At a terminal

```sh
vr-lobby-bridge scripts blocked           # what is held back: file, extension, origin, language, hash, and whether you refused it
vr-lobby-bridge scripts approved          # what you approved
vr-lobby-bridge scripts refused           # what you refused
vr-lobby-bridge scripts revoke <hash>     # take an approval or a refusal back; the lobby asks again
vr-lobby-bridge scripts approve <hash>    # without a page: shows it and asks you to type "approve"
```

An approval is for one exact text (its SHA-256) in one language: a script that changes by one
character is asked about again. The answers are in `approved-scripts.toml` in the configuration
directory, beside `config.toml` and outside `extensions/`. That file is never part of an
extension or a pack (one found inside `extensions/` is not looked at), and one module writes it
(`ext/approve.rs`), for the question in the lobby and for `scripts approve`: no script function,
no key of an extension's files and no agent tool leads to it. `scripts approve` refuses unless it
is run at a terminal and the word is typed, so a program that only starts the command approves
nothing. Auto-approve is about a hosted agent's tools and has no part in this. As with
`overrides/`, a program that can already write files in your configuration directory is on this
PC and is not what this guards against: keep the folder out of `node.projects`.

### Languages

Each script says its language, and the bridge runs it with the runtime it has for that language.
There is one now: `rhai`. A script in a language this bridge does not have is left out, and
`config check` says so (`this bridge has no language "lua" (it has: rhai)`); nothing of it runs.

**Writing or changing a script needs no release. A new language does**: it has to be built into
the bridge behind the same small interface (`ext/script/mod.rs`: read a script, call a handler with
data, stop it, and say whether it is sandboxed) with the same list of wishes. A runtime that
cannot show the four properties [above](#which-scripts-run) says it is not sandboxed. Nothing
starts a program to run a script, and there is no way to plug in a runtime from a file.

A change to a script is taken like any other file: at the next list of tools or new conversation,
or at a reload of the configuration.
