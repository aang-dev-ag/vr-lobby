# Minimal Bridge protocol `minimal/v1`

What the lobby page and `vr-lobby-minimal-bridge` (`minimal-bridge/`) say to each other. The bridge only forwards
what a web browser cannot do itself; what the frames carry means something to the page alone. Design:
[docs/MINIMAL-BRIDGE-PLAN.md](../docs/MINIMAL-BRIDGE-PLAN.md). It is not part of the contract between players
([README.md](README.md)), and it is independent of the legacy bridge's [protocol v2](bridge-v2.md).

The types are [`minimal-bridge/crates/minimal-bridge-proto`](../minimal-bridge/crates/minimal-bridge-proto/src/lib.rs),
from which [minimal-bridge-v1.schema.json](minimal-bridge-v1.schema.json) and
[`web/src/minimalBridge/wire.ts`](../web/src/minimalBridge/wire.ts) are generated. **Status (2026-12-29): implemented in
`minimal-bridge/` and `web/src/minimalBridge/` (behind lazy routing in `web/src/world/bridgeRouter.ts`).**

## 1. Addresses

A bridge listens on `127.0.0.1:47815` (the legacy bridge keeps `47810`, so both can run side by side).

| Address | For | What |
|---|---|---|
| `WS /minimal/v1` | the lobby page | JSON text frames, §4 |
| `WS /minimal/v1/stream/{stream_id}` | the lobby page | one `ws` or `tcp` stream, §6 |
| `WS /minimal/v1/video/{source_id}` | the lobby page | pictures to decode itself, §7 |
| `/mcp` | agents on the bridge's computer | MCP (Streamable HTTP), forwarded to the page |

With `server.tls_cert` and `server.tls_key` the WebSocket endpoints are `wss:`. When `mcp_ingress.enabled` is true and
either TLS is configured or `server.bind` is not a loopback address, the bridge binds an auxiliary plain-HTTP loopback
listener on `127.0.0.1:0` dedicated to `/mcp` and announces that `http://127.0.0.1:<port>/mcp` URL in the manifest so
local agents and `mcp-stdio` always connect over plain loopback HTTP.

## 2. Who may connect

The pairing token is 32 random bytes in base64url. `vr-lobby-minimal-bridge pair` prints it, to a terminal only, in a
link `<lobby page>#agent=<ws address of /minimal/v1 with ?token=>`; the page takes the token out of the address
before it connects.

- A browser sends it as the WebSocket subprotocols `token, <token>` (`new WebSocket(url, ['token', token])`), and the
  bridge answers with `token`. Another program may send `Authorization: Bearer <token>` instead. The token is
  compared in constant time.
- A browser must have an `Origin` of `server.origins`. A request without an `Origin` is refused unless
  `server.allow_no_origin` is true (only for a bridge that another bridge dials, §8).
- A bridge bound to a loopback address also requires a loopback `Host` (`127.0.0.1`, `localhost` or `[::1]`), which
  stops DNS rebinding. One bound elsewhere cannot require that; its `Origin` and token checks stay.
- A page with a wrong token is let through the handshake and closed with 4401, because a browser cannot see why a
  handshake failed. A client without an `Origin` and with a wrong token gets HTTP 401 before the upgrade.
- `/mcp` takes connections from loopback addresses only, with a loopback `Host`, and refuses every request that has
  an `Origin`: no web page may speak to it.
- All of this holds for the stream and video sockets too.

| Close code | Meaning | The page then |
|---|---|---|
| 4400 | no `hello` of this protocol within 10 s, or a version too old | stops: wrong program, or says to update |
| 4401 | wrong token | asks to be paired again |
| 4409 | another lobby page connected | stops, or the two would take turns for ever |
| any other | | connects again, waiting longer each time |

One page is connected at a time; a new one replaces it.

## 3. Versioning

The page's first frame is `hello { protocol: "minimal", version, client_version? }` and the bridge answers
`welcome { protocol: "minimal", version, server_version, manifest }`. `version` is the highest a side speaks, and the
connection runs at the lower of the two. A side that speaks N also speaks N-1, with that compatibility in code, and
refuses anything older with close code 4400 and a message that says to update (AGENTS.md, "versioned protocols").
`server_version` and `client_version` are for people; they say nothing about compatibility.

Unknown fields of a known frame are ignored. A new frame type, or a change of what a field means, needs a new version:
the newer side then sends only what the older one defines. `hello` and `welcome` may only ever gain fields.

Version 2 added `env` and `env_dirs` to `exec.spawn` and `page_env` to the manifest. A version-1 bridge names no
`page_env`, so the page sends it neither; a version-1 page sends neither to a version-2 bridge. The path stays
`/minimal/v1`.

## 4. Frames of `/minimal/v1`

Every frame is a JSON object with a `type`, at most 8 MiB of payload (the WebSocket transport allows 8 MiB plus
256 KiB of headroom so a maximum-size 8 MiB `/mcp` body fits once wrapped in `mcp.request`). `req_id` is the page's number of a request, repeated by
its answer. A request that is refused is answered with `error { req_id?, code, message }`; `code` is `invalid`,
`unknown_id`, `disabled`, `denied`, `limit`, `not_found` or `failed`. Binary data is base64 in fields ending in
`_b64`. Messages are never secrets: the bridge puts those in on its own side.

### 4.1 The manifest

`manifest` says what is enabled, by id: `executables` (`id`, `kind`, `cwd?`, `page_env?`), `endpoints` (`id`, `protocol`), `video`
(`id`, `control`), `mcp_ingress?` (`url`, the loopback address of `/mcp`; `mcp_stdio`, the path of the bridge's
program) and `features` (`web_fetch`, `open_url`, `file_read`). It holds no URL of an endpoint, no command, host or
secret. There is no frame that changes the configuration.

### 4.2 `exec`: allowlisted programs

A `stdio-lines` executable runs on; a `oneshot-file` one runs once. No shell is involved.

| Page sends | Bridge sends |
|---|---|
| `exec.spawn { req_id, id, args_extra?, cwd_subpath?, env?, env_dirs? }` | `exec.spawned { req_id, handle_id, cwd }` |
| `exec.attach { req_id, handle_id }` | `exec.attached { req_id, handle_id, cwd, truncated }`, then the buffered output again |
| `exec.write { handle_id, line }` (without its newline) | |
| `exec.close { handle_id }` | `exec.exited` |
| `exec.list { req_id }` | `exec.listed { req_id, handles: [{ handle_id, id, cwd }] }` |
| `exec.run { req_id, id, placeholders?, stdin_b64?, input_file_b64?, timeout_ms? }` | `exec.result { req_id, ok, stdout_b64?, output_file_b64?, stderr?, error? }` |
| | `exec.stdout { handle_id, seq, line }`, `exec.stderr { handle_id, text }`, `exec.exited { handle_id, code?, signal? }` |

`args_extra` are further arguments, each as it is. `cwd_subpath` is relative and may not leave the configured `cwd`.
`env` (variables) and `env_dirs` (variables that name a folder, created below the configuration's folder) are taken
only by an executable with `page_env = true`; otherwise `denied`. What the configuration sets stays as it is there.
`PATH`, `PATHEXT`, `NODE_OPTIONS`, `LD_*` preload paths and `DYLD_*` are refused.
When the page goes, a `stdio-lines` process runs on for its grace time (`grace_ttl_s`, 60 s unless configured, at most
300) with a bounded buffer of its output, so that a reloaded page can `exec.attach` to it; `truncated` says that the
oldest output did not fit. `seq` counts the stdout lines of a process from 0, so that a replayed line is known.

Of `exec.run`, `input_file_b64` is written to the temporary file that `{file}` of the command names before the run,
and `output_file_b64` is what is in it afterwards. `placeholders` fill the other `{name}`s of the command: only the
names in `allowed_placeholders`, and only values of `[A-Za-z0-9_-]{1,64}`.

### 4.3 `mcp`: the ingress

The bridge does not read what it forwards: `payload` is a JSON-RPC message.

| Bridge sends | Page answers |
|---|---|
| `mcp.session_open { session_id, tag? }` (`tag`: the client's `?tag=`) | |
| `mcp.request { session_id, call_id, payload }` | `mcp.response { call_id, payload }` |
| `mcp.notify { session_id, payload }` | |
| `mcp.cancel { call_id }`: the client gave up | |
| `mcp.session_close { session_id }` | |

The page may send `mcp.notify_client { session_id, payload }`. An agent that only speaks stdio runs
`<mcp_stdio> mcp-stdio --url <url>`.

A session with a `tag` is a process the page started. One without is an agent that connected by itself, and only
such a session is offered `lobby_debug`: a snapshot of the page and its latest events (bodies and puppets with the
reason, conversations, agents, agent processes, persona delete and reset), in ids, names and states only, never what
was said or a secret ([toolsDebug.ts](../web/src/minimalBridge/mcp/toolsDebug.ts)). `{ since?, limit?, snapshot? }`;
calling it makes no puppet.

### 4.4 `http` endpoints

`http.request { req_id, id, method, path_suffix?, query?, headers?, body_b64?, timeout_ms? }` →
`http.response { req_id, ok, status?, headers?, body_b64?, error? }`. `ok` means that an answer arrived, whatever its
status. The request goes to the endpoint's URL with `path_suffix` below its path (it cannot leave it) and `query`
appended. Redirects are not followed. The endpoint's secret is added by the bridge and replaces any header of the
page's that would carry one; the page cannot set `Host`, `Cookie` or hop-by-hop headers. Bodies are bounded.

### 4.5 Streams to `ws` and `tcp` endpoints

`stream.open { req_id, id, path_suffix?, query?, subprotocols? }` → `stream.opened { req_id, stream_id }`. The page
then opens `/minimal/v1/stream/{stream_id}` (§6) within 10 s; the id is good for one socket. `stream.close
{ stream_id }` ends it, and `stream.closed { stream_id, code?, reason? }` says that it ended.

### 4.6 Video

| Page sends | Bridge sends |
|---|---|
| `video.start { source_id, width, height, fps, bitrate_kbps, app }` | `video.state`, then `video.offer { source_id, sdp }` |
| `video.answer { source_id, sdp }` | `video.state { source_id, state, detail?, width?, height?, fps?, pointer, keyboard }` |
| `video.keyframe { source_id }`, `video.stop { source_id }` | |
| `video.pointer { source_id, input: { action, u, v, button?, dy? } }` | |
| `video.keyboard { source_id, input: { action, text?, count? } }` | |

`state` is `idle`, `starting`, `live` or `error`. The picture comes over WebRTC (the bridge offers, ICE-lite, on this
computer's own addresses). `u` and `v` are 0 to 1 from the top left; `button` is `left` (the default), `right` or
`middle`; `dy` is wheel steps, up positive. A keyboard `action` is `text` (types `text`), `erase` (Backspace, `count`
times) or `clear`; control characters become spaces, so nothing presses Enter. A source with `control = false` refuses
both kinds of input, whatever the page sends. Held buttons are let go when the page stops watching or goes.

### 4.7 Opt-in features

Each is off unless configured, and answers `error` with `disabled` then.

| Page sends | Bridge sends | |
|---|---|---|
| `web.fetch { req_id, url }` | `web.fetched { req_id, ok, final_url?, content_type?, body_b64?, truncated?, error? }` | a GET of a public address only, checked on every redirect; the bytes as they are |
| `url.open { req_id, url }` | `url.opened { req_id }` | `http:` and `https:` only, in the computer's browser |
| `fs.read { req_id, path }` | `fs.read_result { req_id, ok, body_b64?, size_bytes?, error? }` | a file inside `roots`, after links are followed (relative paths resolve against each root) |

## 5. When the page goes

Streams and video stop, unclaimed stream ids are forgotten, open `mcp` calls fail, and `stdio-lines` processes start
their grace time.

## 6. `/minimal/v1/stream/{stream_id}`

No base64 and no framing of its own.

- To a `ws` endpoint: each WebSocket message is passed on as the same message, text as text and binary as binary, both
  ways. Closing either end closes the other.
- To a `tcp` endpoint: the binary messages, in order, are the byte stream, both ways. Where one message ends and the
  next begins means nothing. A text message is refused and ends the stream.

## 7. `/minimal/v1/video/{source_id}`

Optional, for a page that decodes itself (WebCodecs), of a source it has started. As the legacy bridge's video socket:
a text frame `{"type":"config","codec":…}`, then one binary frame per picture: its time in microseconds (u64, big
endian), a byte that is 1 for a keyframe, and the picture in Annex B form. The page sends the text `keyframe` to ask
for one.

## 8. Other computers

There is no second role, tunnel protocol or discovery. A further computer runs the same bridge.

- With a certificate the browser trusts, the page connects to it directly over `wss:` (§1).
- Without one, an HTTPS page cannot reach `ws:` on another host. The nearby bridge then has a `ws` endpoint whose URL
  is the other's `ws://<host>:47815/minimal/v1`, with `auth = "bearer"` and its token as `secret_ref`. The page opens a
  stream to it and speaks this protocol inside the stream, `hello` first. The other bridge has
  `server.allow_no_origin = true`. Its stream and video sockets are reached through the same endpoint, with
  `path_suffix` `stream/{stream_id}` or `video/{source_id}`. Its agents' `/mcp` calls arrive as `mcp.*` frames inside
  the stream.

Plain `ws:` over a network shows the token and all traffic to anyone on it: use it only on a network you trust.
