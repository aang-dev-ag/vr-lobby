# vr-lobby Wire Protocol v2

Version 2 of the wire contract shared by the static TypeScript client (`web/`) and the future native ARM64 Rust client (`frame/crates/proto`).

## Versioning

`hello.version` (now `2`) is the protocol version of a whole peer connection, the data channels included.

- Each side sends the highest version it speaks, and both use the lower of the two. The newer side adapts: it sends
  only what the older version defines, from the first message after `hello` on.
- A receiver must accept a `hello` with a higher version than its own, and ignore fields it does not know there.
- A side that speaks version N supports N-1, and refuses anything older with a `bye` that says to update.
- The version numbers inside single messages and packets (the `magic_ver` low nibble, `world_hello.v`) follow from
  the connection's version: the newer side sends the older form.

| Version | Adds |
| --- | --- |
| 1 | Everything below that is not marked otherwise. |
| 2 | The sound of a shared screen: a second audio track ([§2a](#2a-screen-sound-version-2)). No message or packet changed. |

A version 2 side that talks to a version 1 side does not add the second audio track, and is otherwise the same.
The Frame client sends `1`, and plays no screen sound.

See [schema.json](schema.json) for the JSON Schema (Draft 2020-12) covering all signaling and control payloads plus binary packet metadata, and [test-vectors.json](test-vectors.json) for deterministic byte-for-byte test vectors verified by Vitest (and future `cargo test`).

The agent world (shared objects and physics that the players' AI agents build) has three data channels of its own, `world`, `world-state` and `world-assets`: see [world.md](world.md). They are an addition; nothing below depends on them.

What a lobby client and the local lobby bridge say to each other is not part of this contract and
never reaches the other player: see [bridge-v2.md](bridge-v2.md).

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
- Roles in v1: **host** (`peer_id = 0`) is the WebRTC offerer; **guest** (`peer_id = 1`) is the answerer.

### Signaling Message Types

| `type` | Direction | Required Fields | Optional Fields | Notes |
|---|---|---|---|---|
| `hello` | Both | `version` (`2`; see Versioning), `peer_id` (`0..255`), `display_name`, `platform` (`"web" \| "steam-frame"`) | — | First message after stream open |
| `ice_servers` | Host → Guest | `iceServers` (array of `RTCIceServer`) | — | STUN + optional host-minted ephemeral TURN |
| `sdp` | Both | `sdp_type` (`"offer" \| "answer"`), `sdp` | — | Initial setup & renegotiation |
| `ice` | Both | `candidate`, `sdpMid` (`string \| null`), `sdpMLineIndex` (`number \| null`) | — | Trickle ICE candidate |
| `bye` | Both | — | `reason` | Graceful leave |

## 2. Reliable `RTCDataChannel` (`"control"`)

Opened by the host with `{ ordered: true }`. Carries UTF-8 JSON messages (no length prefix; SCTP preserves message boundaries).

| `type` | Required Fields | Optional Fields | Notes |
|---|---|---|---|
| `peer_info` | `peer_id`, `display_name`, `platform` (`"web" \| "steam-frame"`) | `seat_index` | Roster/metadata sync & updates |
| `layout_change` | `layout` (`"co-watch" \| "conversational"`) | — | Synchronized `SpatialTemplate` preset |
| `backdrop_change` | `backdrop` (`^[a-z0-9-]{1,32}$`) | — | The lobby's background, shared by everyone; either player may change it. The host also sends it after `peer_info`. Ignore ids you do not know. Web ids: `void` (default), `swirls`, `synthwave`, `nebula`, `ink-mountains`, `stained-glass`, `aurora`, `marble` |
| `screen_state` | `peer_id`, `sharing` (`boolean`), `width`, `height` | `label` | Active Steam/window video share state. |
| `screen_limits` | `peer_id`, `max_pixels` (`64000..16000000`), `max_fps` (`1..120`) | — | The most shared-screen video its sender wants to **receive**. The sharer scales its encoder down to fit. Sent after `peer_info`, whenever it changes, and every few seconds while a share runs. Without it, send at most 1920×1080 at 30 fps. |
| `voice_state` | `peer_id`, `muted` (`boolean`) | `handoff_reason`, `game_name` | Mic mute, voice held back while the player speaks to their AI agent (as `muted`, without a reason), or voice paused for a game with its own voice chat (`handoff_reason` present; `game_name` only for a game the player has approved for the shelf). Sent on every change and whenever `peer_info` arrives |
| `pointer` | `peer_id`, `visible` (`boolean`), `u` (`0..1`), `v` (`0..1`), `screen_owner_peer_id` | — | Laser cursor UV on a shared virtual screen |
| `rtc_signal` | `signal` (`SignalingSdp \| SignalingIce`) | — | In-band WebRTC renegotiation (`sdp`/`ice`) over `"control"` DC once open, surviving idle Tailcat DERP timeouts |
| `game_library` | `peer_id`, `games` (≤ 200 × `{ app_id, name }`) | — | The sender's installed Steam **VR** games that are not hidden in Steam, and programs they added by hand (`app_id` ≥ 2147483648), that the sender approved for the shelf. Replaces any earlier list; an empty list clears the sender's rack. Sent when loaded and again after `peer_info` |
| `game_art` | `app_id`, `jpeg_b64` (≤ 40 000 base64 chars) | — | Small JPEG cover (128×192) for a cartridge label |
| `cartridge` | `peer_id` (who acted), `owner_peer_id`, `app_id`, `state` (`"shelf" \| "held" \| "console"`) | `hand` (`"left" \| "right"`), `launch` | A game cartridge was picked up, put back, or pushed into the console |
| `room_tool` | `peer_id` (who switched it), `tool` (`"game_table"`), `on` (`boolean`) | — | A room tool was switched on or off from the tools menu (worn on the wrist in VR). Applies to both players; the host also sends its current value after `peer_info` |
| `chat_window` | `peer_id` (whose it is), `key` (`^(c[0-9]{1,9})?$`), `open` (`boolean`); with `open: true` also `title` (≤ 80), `pos` (`[x, y, z]` metres in the room), `yaw` (radians) | `lines`: at most 40 of `{ agent, who, text, id? }`, oldest first, ≤ 24000 characters of text together; `size`: `[width in letters' heights 16–48, rows of text 6–30]`; `up`: rows scrolled up from the newest line; `older`: the `lines` are from further back | A window with a conversation between a player and their AI agent, which that player chose to show (off by default, one window at a time). Sent in full once and when what is said changes, without `lines` as the window is moved, resized or scrolled, and with `open: false` when it is no longer shown. As the window is scrolled to within 20 lines of the oldest the receiver has, the 40 before those follow with `older: true`. A receiver orders lines by `id`: the newest replace what it had from their first `id` on, older ones join (it keeps at most 1000). Receivers show it where it stands, to be read only, and drop it when the peer leaves. |
| `chat_scroll` | `peer_id` (who scrolled), `owner` (whose window), `key`, `up` (rows up from the newest line, ≥ 0) | — | A player scrolled their view of another player's shared window. The owner scrolls theirs to match and tells everyone in its next `chat_window`; a reader ignores `up` for half a second after scrolling themself. |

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

## 2a. Screen sound (version 2)

The media of a connection are, in the order of their sections: the voice (the first audio section, mono Opus), the
shared screen (video), and from version 2 the sound of the shared screen.

- It is a second audio section, sent one way by whoever shares, as stereo Opus (`stereo=1;sprop-stereo=1` in that
  section's `fmtp` only; the voice stays mono). Each side may have one, so both can share with sound.
- Which audio is which is told by the section: the voice is the first audio section, any other audio is screen
  sound. No message names it.
- It is offered when a shared screen first has sound, by the side that shares. When the sharing stops the section
  stays and its direction becomes `inactive`; the next share uses it again.
- `screen_state` is unchanged: a screen with sound and one without are announced the same way, and a receiver
  plays what arrives.
- Towards a version 1 side the section is never offered.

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
