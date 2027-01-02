# Files the two players share

What one page offers the other, and how it gets there. Built 2027-01-02 in
[`web/src/fileShare/`](../web/src/fileShare/host.ts). For players: **Share a file** on the wrist menu's Home, **Share
Files** in the page's dock, or files dropped on the page. The friend is asked; what they accept goes into their browser's
downloads. Plugins are offered the same way, as a kind of their own.

## The channel

One more data channel, `files`, ordered and reliable, next to those of [README.md](README.md). Nothing else depends on it.

- A page that takes it says `files: true` in `peer_info`. The **host** then makes the channel, unless there is an open one.
  Not before: a build without it would drop the channel, and would be without one after updating itself in place.
- It has a version of its own, `hello.v` (now `1`). Both use the lower of the two. A kind of message that is not known is
  ignored.

## Messages

Text messages are JSON, described once in [`messages.ts`](../web/src/fileShare/messages.ts)
([file-messages.schema.json](file-messages.schema.json), generated). Binary ones are parts of files.

| `t` | Fields | What it says |
|---|---|---|
| `hello` | `v`, `answer?` | First on a new channel, and from a build that took over an open one. It is answered with `answer: true`. After it each side says `have` and its `offer`s, and the receiver asks on for what it was fetching |
| `have` | `ids` | All offers of the sender that are not settled. What the receiver has besides them was taken back while it was away |
| `offer` | `id`, `kind`, `key`, `name`, `about?`, `files: [{ path, hash, size }]` | `hash`: SHA-256, in hex. `kind`: what the files are for (`file`, `plugin`). A later offer with the same `kind` and `key` takes the place of an earlier one. An `id` that is known is not asked about again: the receiver says how it ended |
| `withdraw` | `id` | Taken back |
| `answer` | `id`, `yes` | The player's answer; `yes: false` also stops a download |
| `need` | `n`, `id`, `hash`, `offset` | Send this file from `offset` on. It takes the place of an earlier `need`. `n` is new each time |
| `ack` | `n`, `offset`, `got` | Everything before `offset` is here; `got` bytes of the whole offer |
| `none` | `n` | The file cannot be sent |
| `done` | `id` | All of it arrived and was taken in |
| `failed` | `id`, `problem` | It did not work there; that player may try again |

A part of a file, little-endian: `0xF1`, 3 bytes of 0, `n` as uint32, `offset` as float64, then 1 to 16,384 bytes.

Limits, against full storage and endless messages: 500 files an offer, 500 MB (MiB) a file, 50 open offers each way, paths of 200
characters without `..`, `\` or `:`, and 200,000 bytes for an offer's message.

## Why it is this way

- **The receiver asks.** It alone knows what it has, so after a drop, a reload or a live update of either side it asks on
  from there. It keeps whole pieces of 1 MiB in the browser (`parts.ts`); only the last one comes again.
- **Files go by their hash**, in the store they share with plugins ([`files/store.ts`](../web/src/files/store.ts)). One
  that is there already does not come again, and one that arrives damaged is noticed.
- **No set speed.** All channels share one connection with the voices, and a sender that fills it holds up poses. The
  sender measures how long parts take and lets out less as soon as they queue (`flow.ts`).
