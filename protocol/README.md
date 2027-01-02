# What the players' pages say to each other (version 2)

The wire contract shared by the static TypeScript client (`web/`) and the Rust crate `crates/proto`, which the Frame Communicator (`communicator/`) and the Minimal Bridge (`minimal-bridge/`) use.

## Versioning

`hello.version` (now `2`) is the protocol version of a whole peer connection, the data channels included.

- Each side sends the highest version it speaks, and both use the lower of the two. The newer side adapts: it sends
  only what the older version defines, from the first message after `hello` on.
- A receiver must accept a `hello` with a higher version than its own, and ignore fields it does not know there.
- A side that speaks version N supports N-1, and refuses anything older with a `bye` that says to update.
- The version numbers inside single messages and packets (the `magic_ver` low nibble, `world_hello.v`) follow from
  the connection's version: the newer side sends the older form.

### Adding to it

Each JSON message is described once, in [`web/src/protocol/signalingMessages.ts`](../web/src/protocol/signalingMessages.ts)
or [`controlMessages.ts`](../web/src/protocol/controlMessages.ts). Its TypeScript type, the check a receiver makes and
[peer-messages.schema.json](peer-messages.schema.json) all come from that one description. The agent world's messages are made the same way, in
[`web/src/world/wire/`](../web/src/world/wire/messages.ts) ([world.md](world.md)), and so is what goes in pieces through
the `persona`, `sync` and `plugin` control messages, in [`web/src/persona/messages.ts`](../web/src/persona/messages.ts),
[`web/src/sync/messages.ts`](../web/src/sync/messages.ts) and [`web/src/plugins/messages.ts`](../web/src/plugins/messages.ts). What the page and the Windows helper say is in
[`web/src/screen/helperMessages.ts`](../web/src/screen/helperMessages.ts). To add a field or a message:

1. Ask what the build before does when it gets it. It ignores a field it does not know and drops a message whose `type`
   it does not know. If nothing is wrong then, add the field as `maybe(...)`, or the message to `CONTROL_SCHEMAS` and
   the union below it. A field is left out when there is nothing to say; `null` is refused.
2. If the build before would do something wrong with it, the receiver says in `peer_info` that it can take it: a field
   `maybe(z.boolean())` named after the ability, as `screen_sound` is. The sender sends the new thing only to a peer
   that said so, and until `peer_info` is there it takes the peer not to. This needs no new version either.
3. Only when neither will do, such as when something that is sent today changes its meaning, take a new version number.
   Never give an existing field another type or wider limits without one: the build before refuses the whole message.
4. Describe it in the tables below, add it to the example in `web/src/protocol/messages.test.ts`, and run
   `pnpm protocol:schema` in `web/`. `pnpm test` fails while the schema file is not current, and the `two-peers` check
   joins this build with the one before.

### What was added, and when

**Version 2** (2026-12-29) adds any number of shared screens: the `screens` message, `pointer.screen_id` and
`peer_info.version`. To a version 1 peer (older web builds) a version 2 sender shares only its
first screen, with `screen_state` and one video track as before, and takes a `pointer` without `screen_id` to mean that
player's first screen. Until the peer's version is known it is taken to be 1.

**Screen sound** (2026-12-30) adds no version. A receiver that can take it says `screen_sound: true` in `peer_info`; only then does the sender add a send-only Opus audio section (stereo) for a shared screen that has sound, and name it in that screen's `sound_mid`. The first audio section stays the voice. A build from before says nothing and is sent no second audio section, which it would have played as the voice. With `sound_mid` comes `sound_clean` (also no version: a build without it ignores it and sends none): `true` when the sound is another computer's, `false` when it is a capture of the sender's PC, which holds what its lobby plays; a sender that does not say is taken to send its PC's. A sound section stays as it is once added: when its sound goes, the sender takes the track out and leaves `sound_mid` out of the list, and nothing is negotiated.

**One PC's sound at a time** (2026-12-31) adds no version either: `screens` gains `pc_sound: { want, at, ask? }`, which a build without it ignores (checked against the build before). `want`: the sender shares a screen of its PC with sound. `at`: an integer `0..1e12` that a page raises past every `at` either page has used when its player chooses to be the one heard. The PC heard is the one that wants it with the higher `at`; with equal `at`, the host's. A page sends its PC's sound only while it is that one, and plays the other's PC sound (`sound_clean` not `true`) only while it is not, so it never does both, also against a page that says no `pc_sound`. `ask: true` is sent while the sender has not heard the receiver's `pc_sound`; the receiver answers with its `screens` list. Two more fields say why a PC is or is not heard, and change nothing of who is: `build` (the sender's build, at most 64 characters) and `heard` (the receiver's PC sound arrives at the sender and has sounded in the last seconds). A build without them ignores them (checked against the build before).

**Both PCs' sound at once** (2027-01-01) adds no version either: `pc_sound` gains `clean?: boolean`, said `true` by a page whose sound of its PC has nothing of the lobby in it (the browser captures it and leaves the page out). Such a sound is sent with `sound_clean: true`, which every build plays as it arrives. Only when both pages say `clean: true` with `want: true` do both send at once; against a page that does not say it (the build before, which ignores the field: its check of `pc_sound` reads `want`, `at`, `build` and `heard` only), the rule above holds unchanged for both, by `want` and `at`.

The `persona` control message carries the two pages' talk about [personas](../docs/PERSONAS.md#5-page-to-page), in
chunks and with a version of its own. A build without personas drops it, so the connection's version stays.
So does `sync`: a build without it drops it, and goes on getting `placement` and `persona` `def` from the newer side.
So does `plugin` (2027-01-01): a build without it has no plugins, and sees a plugin's screens as the sender's.
What the joined pieces say is in [persona-messages.schema.json](persona-messages.schema.json),
[sync-messages.schema.json](sync-messages.schema.json) and [plugin-messages.schema.json](plugin-messages.schema.json) (all generated).

See [peer-messages.schema.json](peer-messages.schema.json) (generated) for the JSON Schema (Draft 2020-12) of all signaling and control messages, [world-messages.schema.json](world-messages.schema.json) (generated) for those of the agent world, [schema.json](schema.json) for the constants and the binary packets, and [test-vectors.json](test-vectors.json) for deterministic byte-for-byte test vectors verified by Vitest (and by `cargo test` in `crates/proto`).

The agent world (shared objects and physics that the players' AI agents build) has three data channels of its own, `world`, `world-state` and `world-assets`: see [world.md](world.md). They are an addition; nothing below depends on them. So is `files`, for files one player offers the other: see [files.md](files.md).

What a lobby client and the local lobby bridge (`minimal-bridge/`) say to each other is not part of this contract and
never reaches the other player: see [minimal-bridge-v1.md](minimal-bridge-v1.md), with the generated schema
[minimal-bridge-v1.schema.json](minimal-bridge-v1.schema.json).

## 1. Signaling Channel (Tailcat `BrowserConn` Port `100`)

Every message carried over the E2E-encrypted Tailcat stream (TCP port `100`) uses **4-byte big-endian unsigned length framing**:

```text
+-----------------------+-----------------------------------+
| length: uint32 BE (4) | payload: UTF-8 JSON (length bytes)|
+-----------------------+-----------------------------------+
```

- Receivers must reject frames with `length === 0` or `length > 1_048_576` (1 MiB) before allocating.
- Host listens on port `100` (and closes connections on unexpected ports).
- Guest dials port `100`, sends `hello`, and waits for host `hello`, optional `ice_servers`, and WebRTC `sdp` offer.
- Roles: **host** (`peer_id = 0`) is the WebRTC offerer; **guest** (`peer_id = 1`) is the answerer.

### Signaling Message Types

| `type` | Direction | Required Fields | Optional Fields | Notes |
|---|---|---|---|---|
| `hello` | Both | `version` (`2`), `peer_id` (`0..255`), `display_name`, `platform` (`"web" \| "steam-frame"`) | — | First message after stream open |
| `ice_servers` | Host → Guest | `iceServers` (array of `RTCIceServer`) | — | STUN + optional host-minted ephemeral TURN |
| `sdp` | Both | `sdp_type` (`"offer" \| "answer"`), `sdp` | — | Initial setup & renegotiation |
| `ice` | Both | `candidate`, `sdpMid` (`string \| null`), `sdpMLineIndex` (`number \| null`) | — | Trickle ICE candidate |
| `bye` | Both | — | `reason` | Graceful leave |

## 2. Reliable `RTCDataChannel` (`"control"`)

Opened by the host with `{ ordered: true }`. Carries UTF-8 JSON messages (no length prefix; SCTP preserves message boundaries).

| `type` | Required Fields | Optional Fields | Notes |
|---|---|---|---|
| `peer_info` | `peer_id`, `display_name`, `platform` (`"web" \| "steam-frame"`) | `seat_index`, `version`, `screen_sound`, `files`, `chat_trace` | Roster/metadata sync & updates. `version` repeats `hello.version`, for a page that updated itself in place and never saw the `hello`. `files: true`: the sender takes the data channel `files` ([files.md](files.md)). `chat_trace: true`: the sender takes `chat_trace` and `chat_older` |
| `layout_change` | `layout` (`"co-watch" \| "conversational"`) | — | Deprecated: there is one seating, side by side. A current build sends it only to answer an older one with `co-watch` |
| `backdrop_change` | `backdrop` (`^[a-z0-9-]{1,32}$`) | — | The lobby's background, shared by everyone; either player may change it. The host also sends it after `peer_info`. Ignore ids you do not know. Web ids: `void` (default), `swirls`, `synthwave`, `nebula`, `ink-mountains`, `stained-glass`, `aurora`, `marble` |
| `fireworks` | `on` (`boolean`), `at_ms` (`0..3600000`) | — | The fireworks show in the sky, for everyone; either player starts or ends it. `on: true` starts it `at_ms` milliseconds into the show (`0` when it was just started; a page also sends it, with how far it is, to a friend who comes in during the show), and a page already that far (within 1.5 s) changes nothing. `on: false` ends it. It adds no version: builds without it drop the message, and their player sees no show |
| `screen_state` | `peer_id`, `sharing` (`boolean`), `width`, `height` | `label` | Active Steam/window video share state. |
| `screens` | `peer_id`, `screens` (≤ 16 × `{ id, mid, label, width, height, pos, yaw, pitch, size, usable?, turns?, sound_mid?, sound_clean? }`), `pc_sound?` (`{ want, at, ask?, build?, heard?, clean? }`) | — | **Version 2**, instead of `screen_state`: every screen the sender shares, replacing the earlier list. `mid` names the media section with that screen's video; the track may arrive before or after. `pos` is the picture's centre in the room (metres), `yaw` then `pitch` turn it (radians), `size` is its width in metres (height follows the video). Sent when the list changes, when a screen is moved or resized (at most about 10 Hz) and after `peer_info`. `usable: true` marks a shared panel that the receiver may press and type in (`panel_input`); builds without it only look. `turns: true` marks one that turns to whoever looks at it: the receiver turns it to its own player; builds without it show it turned by `yaw` and `pitch`. |
| `screen_limits` | `peer_id`, `max_pixels` (`64000..16000000`), `max_fps` (`1..120`) | — | The most shared-screen video its sender wants to **receive**. The sharer scales its encoder down to fit. Sent after `peer_info`, whenever it changes, and every few seconds while a share runs. Without it, send at most 1920×1080 at 30 fps. A sharer of several screens divides `max_pixels` among them, down to 960×540 each; pictures of its windows and panels are not counted. |
| `voice_state` | `peer_id`, `muted` (`boolean`) | `handoff_reason`, `game_name` | Mic mute, voice held back while the player speaks to their AI agent (as `muted`, without a reason), or voice paused for a game with its own voice chat (`handoff_reason` present; `game_name` only for a game the player has approved for the shelf). Sent on every change and whenever `peer_info` arrives |
| `pointer` | `peer_id`, `visible` (`boolean`), `u` (`0..1`), `v` (`0..1`), `screen_owner_peer_id` | `screen_id` | Laser cursor UV on a shared virtual screen. `screen_id` (version 2) says which |
| `panel_input` | `peer_id` (who acts), `screen_id` (the receiver's panel), `input` | — | Using a panel the receiver shares. `input` is `{ kind: "down" \| "move" \| "up", u, v }`, `{ kind: "scroll", u, v, dy }`, `{ kind: "cancel" \| "erase" \| "undo" \| "clear" \| "done" }` or `{ kind: "insert" \| "type", text }` (≤ 1000 characters; `insert` was dictated, `type` keyed). To an owner whose `panel_edit` says `keys` also `{ kind: "sentence" }` (the last sentence before the caret goes) and `{ kind: "key", key, ctrl?, shift? }` with a key of the helper's list (no Ctrl+C, V or X: the clipboard is the owner's). The owner acts on it only while that panel is shared, and text only for a field the sender holds. Never reaches desktop screens. Builds without it drop it. |
| `panel_edit` | `peer_id` (the panel's owner) | `screen_id`, `label`, `keys` | The receiver now holds the text field `label` of that panel; with neither, they hold none. `keys: true`: the owner takes `key` and `sentence` inputs. |
| `rtc_signal` | `signal` (`SignalingSdp \| SignalingIce`) | — | In-band WebRTC renegotiation (`sdp`/`ice`) over `"control"` DC once open, surviving idle Tailcat DERP timeouts |
| `game_library` | `peer_id`, `games` (≤ 200 × `{ app_id, name }`) | — | The sender's installed Steam **VR** games that are not hidden in Steam, and programs they added by hand (`app_id` ≥ 2147483648), that the sender approved for the shelf. Replaces any earlier list; an empty list clears the sender's rack. Sent when loaded and again after `peer_info` |
| `game_art` | `app_id`, `jpeg_b64` (≤ 40 000 base64 chars) | — | Small JPEG cover (128×192) for a cartridge label |
| `cartridge` | `peer_id` (who acted), `owner_peer_id`, `app_id`, `state` (`"shelf" \| "held" \| "console"`) | `hand` (`"left" \| "right"`), `launch` | A game cartridge was picked up, put back, or pushed into the console |
| `room_tool` | `peer_id` (who switched it), `tool` (`"game_table"`), `on` (`boolean`) | — | A room tool was switched on or off from the tools menu (worn on the wrist in VR). Applies to both players; the host also sends its current value after `peer_info` |
| `placement` | `peer_id`, `items` (≤ 32 × `{ key, at, pos, yaw, from? }`) | — | Where things in the room were put. `key` (`^[a-z0-9][a-z0-9:_-]{0,63}$`): `desk`, `board`, `world:<entity id>`; keep ones you do not know. `pos` is the point the thing stands on, `null` for back where it was built; `yaw` radians about the vertical (for `world:` how far it was turned from how it was made, and `from` where it was made). Of two entries for a key the later `at` (ms since 1970) counts. All entries are sent after `peer_info`, then each as it is moved, up to 15 times a second. Builds without it drop the message |
| `sync` | `id`, `part`, `parts`, `data` | — | The comparison of what both players keep and share ([STORAGE.md §5](../docs/STORAGE.md#5-when-the-two-copies-are-compared)), with a version of its own (1), in `parts` pieces (`part` counts from 0). `data` of all `parts` joined is JSON: `{t:'hello', v, kinds, reply?, again?}`, sent when the channel is up and answered once with `reply: true` (`again: true`: from a build that took over the page while the two were together, so that nothing found in this exchange is asked about; builds before it ignore the field and ask); or `{t:'state', kind, entries, more?}` (`more: true`, from 2027-01-02: there is too much for one message, and the next `state` of that kind goes on with it, at most 4096 entries in each; builds before it take each as one of its own), `kinds` being `room`, `placement`, `persona` and only those the sender shares (a build of 2027-01-01 also has `plugin`, which others ignore). An entry is `{born, dead, fields: {name: {value, v, other?}}}`, `v` a version vector. Builds without it drop the message |
| `plugin` | `id`, `part`, `parts`, `data` | — | The two pages' plugins ([PLUGINS.md](../docs/PLUGINS.md)), in pieces as `sync`. Joined: `{t:'here', plugin, ask?, hash?}` (this plugin has started; `ask`: has yours?; `hash`: of its files, SHA-256, to tell whether both have the same), `{t:'gone', plugin}`, `{t:'say', plugin, data}` (from one copy to the other, at most 16,000 characters). A build of 2027-01-01 may also ask `{t:'want', hash}`, which is not answered any more: it goes on without after a minute. Builds without it drop the message |
| `chat_window` | `peer_id` (whose it is), `key` (`^(c[0-9]{1,9})?$`), `open` (`boolean`); with `open: true` also `title` (≤ 80), `pos` (`[x, y, z]` metres in the room), `yaw` (radians) | `lines`: at most 40 of `{ agent, who, text, id?, at_ms?, speaker?, past? }`, oldest first, ≤ 24000 characters of text together; `size`: `[width in letters' heights 16–48, rows of text 6–30]`; `up`: rows scrolled up from the newest line (only when `shared_scroll` is on); `older`: the `lines` are from further back; `status` (≤ 120); `shared_scroll` (`boolean`); `over`: the sender's puppet whose head it hangs over | A conversation window shown to the other player (shared by default, private when switched off). Sent in full once and when what is said changes, without `lines` as the window is moved, resized, status changes or scrolled, and with `open: false` when it is no longer shown. As the window is scrolled to within 20 lines of the oldest the receiver has, the 40 before those follow with `older: true`. A receiver orders lines by `id`: the newest replace what it had from their first `id` on, older ones join (it keeps at most 1000). With `over` the receiver hangs it over that puppet and turns it to its own player; one that does not know the field, or that puppet, shows it at `pos`. Receivers show it where it stands, to be read only, and drop it when the peer leaves. |
| `chat_scroll` | `peer_id` (who scrolled), `owner` (whose window), `key`, `up` (rows up from the newest line, ≥ 0) | — | A player scrolled their view of another player's shared window whose `shared_scroll` is enabled. The owner scrolls theirs to match and tells everyone in its next `chat_window`; a reader ignores `up` for half a second after scrolling themself. |
| `chat_trace` | `peer_id`, `key`, `pieces` (≤ 40 of `{ seq, at_ms, kind, text, append? }`, ≤ 24000 chars together) | `reset` (`boolean`) | Thoughts, tool calls, notes and errors for a shared conversation window. Sent only to a peer whose `peer_info` advertised `chat_trace: true`. `reset: true` clears the receiver's buffer for `key` first; `append: true` appends to the existing entry with the same `seq`. Cleared on `chat_window` `open: false`. |
| `chat_older` | `peer_id`, `owner`, `key`, `before` (message `id` ≥ 0) | — | Sent by a reader scrolling independently (`shared_scroll` off) to fetch up to 40 older lines before `before` without moving the owner's window. Sent only to a peer advertising `chat_trace: true`. |

### Room tools

`game_table` shows or hides the game desk (console, TV, racks and cartridges) for both players.
While it is off no cartridge can be moved and nothing launches: switching it off sends any
cartridge in the console back to its rack and cancels a countdown. The players' game lists are
unaffected.

### Game cartridges

Every game in a player's list appears as a cartridge on that player's rack on a shared desk; a
cartridge is identified by `(owner_peer_id, app_id)`. Both clients derive the rack order from the
two libraries the same way: games both players have first, then by name (case-insensitive), then
by `app_id`. A rack shows 36 at a time; which page is showing is each client's own business. A
client must never put a game in `game_library` that is hidden in the player's Steam library, is
not a VR game (unless the player added it by hand), or that the player has not approved for the
other player to see; if it cannot tell which games are hidden it sends no Steam games. An added
program is sent as an id derived from its name, and the name; never its path.

- `held`: the cartridge follows the acting player's `hand` (from the avatar packets). If both
  players grab the same cartridge, the lower `peer_id` keeps it.
- `console`: at most one cartridge is in the console; inserting one sends the previous one back to
  its rack. With `launch: true` (a player has just pushed it in) **each client decides for its own
  machine, 3 s later:** it starts the game if `app_id` is in both libraries, or if it is only in
  its own (or the peer's library is unknown) **and its own player pushed it in**. Any other
  `cartridge` message for that cartridge during those 3 s cancels the launch. `launch: false` (or
  absent) only reports what is already in the console, e.g. after a reconnect, and never launches;
  neither does a repeated report of a cartridge that is already counting down or launched.
- No client ever starts something because a peer asked for it when the peer does not have it too,
  or when it is not installed there.

## 3. Unreliable `RTCDataChannel` (`"avatar"`)

Opened by the host with `{ ordered: false, maxRetransmits: 0 }`. Carries **little-endian compact binary packets** at **30 Hz** (33.3 ms nominal interval).

### Packet Layout

```text
Offset  Size  Field           Type        Encoding
------  ----  -----           ----        --------
0       1     magic_ver       u8          0xA1 (high nibble 0xA = magic, low nibble 1 = version)
1       1     peer_id         u8          0..255 (v1: host=0, guest=1)
2       1     flags           u8          bit 0 (0x01): has_face (52 B face block follows)
                                          bit 1 (0x02): has_eye_gaze (eye_gaze is live/tracked)
                                          bit 2 (0x04): speaking (active speech gate)
                                          bit 3 (0x08): has_hands (hands block follows the face block)
                                          bits 4..7: reserved (must be 0 in v1)
3       2     seq             u16 LE      Wrapping sequence number (0..65535)
5       4     media_ts_ms     u32 LE      Sender monotonic media clock in ms (wrapping)
9       6     delta_pos_mm    [i16; 3] LE Head [x, y, z] in mm relative to the sender's seat anchor (±32.767 m)
15      4     delta_rot_s3    u32 LE      Smallest-three unit quaternion (see below)
19      2     eye_gaze        [i8; 2]     [yaw, pitch], [-127..127] mapped linearly to [-60°, +60°]
21      1     blink_flags     u8          bit 0 (0x01): left_blink
                                          bit 1 (0x02): right_blink
                                          bits 2..7: openness (0..63, mapped linearly to 0.0..1.0)
--- Optional (present iff flags & 0x01 != 0) ---
22      52    arkit52         [u8; 52]    Canonical Apple ARKit-52 weights (0..255 → 0.0..1.0)
--- Optional (present iff flags & 0x08 != 0), immediately after the pose (or face) block ---
+0      1     hand_flags      u8          bit 0 (0x01): left hand present
                                          bit 1 (0x02): right hand present
                                          bit 2 (0x04): left hand has finger joints
                                          bit 3 (0x08): right hand has finger joints
--- then, for each present hand (left first, then right) ---
+0      6     wrist_pos_mm    [i16; 3] LE Wrist (or controller grip) position in mm, same seat-relative frame as delta_pos_mm
+6      4     wrist_rot_s3    u32 LE      Smallest-three unit quaternion, same frame as delta_rot_s3
--- then, iff that hand's "has finger joints" bit is set ---
+10     72    joints          [i8; 72]    24 finger joints × [x, y, z] in units of 2 mm, relative to the wrist,
                                          expressed in the wrist's own frame. Joint order is the WebXR XRHand
                                          order without the wrist: thumb (4), index (5), middle (5), ring (5), pinky (5)
```

`delta_pos_mm` / `delta_rot_s3` are the sender's **true head pose in its seat's frame** (`world = seat ∘ delta`): the
sender renders its own view from exactly this pose, so it includes joystick locomotion and snap turns and is **not**
clamped to a personal bubble. Senders keep within `±8 m` of their seat. A hand without the joints block is a controller
(render a simple proxy); a hand with it is a tracked skeleton.

- **Pose-only packet size:** `3 + 19 = 22 bytes` (~`0.66 KB/s` @ 30 Hz)
- **Pose + face packet size:** `3 + 19 + 52 = 74 bytes` (~`2.22 KB/s` @ 30 Hz)
- **Hands block size:** `1 + 10` per controller hand or `1 + 82` per tracked hand; both tracked hands add `165 bytes` (max packet `239 bytes`)
- Receivers that predate `has_hands` ignore the trailing block (they only require a minimum length).
- Receivers must drop packets with invalid `magic_ver !== 0xA1`, truncated length, or out-of-order `seq`.
- A packet without `has_face` carries no expression: the receiver then moves the mouth itself from the level of the
  sender's voice (`web/src/avatar/remoteFaceFallback.ts`), and goes back to the sent face as soon as one arrives.
- Which driver made the 52 weights (the v1 viseme detector or the opt-in neural model,
  [docs/research/07-avatar-v2-performance.md](../docs/research/07-avatar-v2-performance.md)) is not on the wire and makes no
  difference to a receiver. The neural face and the realistic head (2026-12-31) changed nothing in this format.

### Smallest-Three Quaternion (`delta_rot_s3: u32`)

Quaternion component order is **`[x, y, z, w]`** (indices `0, 1, 2, 3`), normalized before encoding.

```text
INV_SQRT2 = 1 / sqrt(2) ≈ 0.7071067811865476
MAX_Q     = 1023 (10-bit unsigned: 0..1023)
```

**Encode:**
1. Find `largest = argmax_{i ∈ 0..3} |q[i]|` (ties broken by lowest index `0 < 1 < 2 < 3`).
2. If `q[largest] < 0`, negate all four components so `q[largest] >= 0`.
3. Collect the three remaining components `(a, b, c)` in ascending index order.
4. For each `v ∈ {a, b, c}`:
   `q_u10(v) = clamp(round(((v + INV_SQRT2) / (2 * INV_SQRT2)) * 1023), 0, 1023)`
5. Pack:
   `packed = ((largest & 0x3) << 30) | (q_a << 20) | (q_b << 10) | q_c` (stored `u32` LE at bytes `15..18`).

**Decode:**
1. `largest = (packed >>> 30) & 0x3`
2. `q_a = (packed >>> 20) & 0x3FF`, `q_b = (packed >>> 10) & 0x3FF`, `q_c = packed & 0x3FF`
3. For each integer `u`: `v(u) = (u / 1023) * (2 * INV_SQRT2) - INV_SQRT2`
4. `q[largest] = sqrt(max(0, 1 - a² - b² - c²))`
5. Reinsert `[a, b, c]` in ascending index order skipping `largest`, and renormalize.

Max component error is `≤ 0.0007` (angular error `< 0.15°`).

### Wrap-Aware Sequence Ordering

`seq` is a wrapping `u16` (`0..65535`):

```text
is_newer_seq(candidate, last):
  diff = (candidate - last) mod 65536
  return diff != 0 && diff < 32768
```

### Canonical ARKit-52 Blendshape Order

Indices `0..51` follow Apple's canonical alphabetical ARKit `ARFaceAnchor.BlendShapeLocation` order:
`0 eyeBlinkLeft`, `1 eyeLookDownLeft`, `2 eyeLookInLeft`, `3 eyeLookOutLeft`, `4 eyeLookUpLeft`, `5 eyeSquintLeft`, `6 eyeWideLeft`, `7 eyeBlinkRight`, `8 eyeLookDownRight`, `9 eyeLookInRight`, `10 eyeLookOutRight`, `11 eyeLookUpRight`, `12 eyeSquintRight`, `13 eyeWideRight`, `14 jawForward`, `15 jawLeft`, `16 jawRight`, `17 jawOpen`, `18 mouthClose`, `19 mouthFunnel`, `20 mouthPucker`, `21 mouthLeft`, `22 mouthRight`, `23 mouthSmileLeft`, `24 mouthSmileRight`, `25 mouthFrownLeft`, `26 mouthFrownRight`, `27 mouthDimpleLeft`, `28 mouthDimpleRight`, `29 mouthStretchLeft`, `30 mouthStretchRight`, `31 mouthRollLower`, `32 mouthRollUpper`, `33 mouthShrugLower`, `34 mouthShrugUpper`, `35 mouthPressLeft`, `36 mouthPressRight`, `37 mouthLowerDownLeft`, `38 mouthLowerDownRight`, `39 mouthUpperUpLeft`, `40 mouthUpperUpRight`, `41 browDownLeft`, `42 browDownRight`, `43 browInnerUp`, `44 browOuterUpLeft`, `45 browOuterUpRight`, `46 cheekPuff`, `47 cheekSquintLeft`, `48 cheekSquintRight`, `49 noseSneerLeft`, `50 noseSneerRight`, `51 tongueOut`.
