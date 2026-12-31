# Shared screen sound

How the sound of a shared screen is captured, sent to the friend and heard in the room. This describes what the
page (`web/`) and the bridge (`minimal-bridge/`) do. What is planned and not built is at the end.

Setting it up on a PC, and what the player chooses, is in the bridge's README:
[Screen sound](../minimal-bridge/README.md#screen-sound).

## 1. Where it is heard: two speakers on the screen

A screen's sound is stereo. It is played from two points on the screen, not inside the head, so that turning the
head or walking moves it as a real screen's speakers would
([`web/src/audio/screenSound.ts`](../web/src/audio/screenSound.ts)).

```text
In the screen's own space (middle at 0, facing +Z):
  left  = (-0.5 * width * 0.8, 0, 0.02)
  right = (+0.5 * width * 0.8, 0, 0.02)
```

- **Placement.** `SPREAD = 0.8`: the speakers sit a little inside the two edges. They follow the screen when it is
  moved, turned or resized; the positions are set again only when one of these changes.
- **Graph.** Track → two channels → splitter → for each side a gain and an HRTF `PannerNode` → the room's one
  `AudioContext`, whose listener the voices already move. A sound with one channel goes to both speakers.
- **Loudness.** Each speaker has `1/√2` of the level, so that what both play is as loud as one. Distance is
  `inverse` with `refDistance = 2 m`: full level from about where a player sits.
- **Chromium.** WebRTC audio reaches WebAudio only while an element plays it, so each track also has a muted
  `<audio>` element (crbug/933677).
- **A game's own voice chat** pauses the lobby's voices ([`gameVoice.ts`](../web/src/audio/gameVoice.ts)), not a
  screen's sound.

Both the sharer's own screens and the friend's are played this way, by one `ScreenSound` each
([`screenSounds.ts`](../web/src/audio/screenSounds.ts)).

## 2. Where it comes from

Only a screen that the bridge forwards has sound. A window or screen shared through the browser
(`getDisplayMedia`, [`screenCapture.ts`](../web/src/screen/screenCapture.ts)) is captured without it.

1. Sunshine or Apollo on the computer captures what it plays.
2. [`vr-lobby-moonlight`](../sidecars/moonlight/README.md) receives it as Opus (`--audio`) and hands the packets to
   the bridge.
3. The bridge forwards them to the page as an Opus track beside the picture, without decoding
   (`audio` of `video.start`, [protocol/minimal-bridge-v1.md](../protocol/minimal-bridge-v1.md); bridges from
   protocol version 3). The page's answer asks for stereo, which Chromium otherwise decodes to one channel
   ([`videoAdapter.ts`](../web/src/minimalBridge/videoAdapter.ts)).

## 3. Whose sound it is

**Screen sound** in the room's Bridge settings decides it (`screen_sound`, `screen_sound_here`,
`screen_sound_room` in the page's stored preferences). The page sorts every forwarded screen into one of three
(`SoundOf`, [`screenSoundSend.ts`](../web/src/audio/screenSoundSend.ts)):

| Kind | Setting | The sharer hears it | Sent to the friend |
|---|---|---|---|
| `pc` | On: this PC's screen | from the PC itself; the page does not play it again | through the gate of §5 |
| `here` | On: another PC's screen | from the screen in the room | as it is |
| `room` | On: this PC, from the screen (a trial) | from the screen in the room, once the lobby is seen to be out of the capture; until then as `pc` | as it is, once separated |

With **Off** the bridge is not asked for sound at all.

## 4. To the friend

Defined in [protocol/README.md](../protocol/README.md); it adds no protocol version.

- A page that can play a screen's sound says `screen_sound: true` in `peer_info`. Only then does the sender add one
  send-only stereo Opus audio section for each shared screen that has sound, and name it in that screen's
  `sound_mid` (`screens` message). The first audio section stays the voice.
- A page from before says nothing and is sent no second audio section, which it would have played as the voice.
- `sound_clean` says whether the sound holds nothing that the sender's lobby plays: `true` for `here` and for a
  separated `room`, `false` for `pc`.

## 5. Two sharing PCs must not loop

A PC that plays its own sound (`pc`) captures everything it plays: the friend's voice, the agents, and the friend's
screen. A page cannot ask the capture to leave the lobby out. So what is sent is cut
(`soundGate`, [`screenSoundSend.ts`](../web/src/audio/screenSoundSend.ts)):

- **While the lobby plays somebody's words**, and for 600 ms after (`HOLD_MS`): the friend does not get
  themselves back.
- **While the friend's screen sounds here**, and for 1200 ms after (`FRIEND_HOLD_MS`): no loop builds between the
  two PCs. A peak above `0.003` counts as sound.
- **When both sound at once** and the friend's page gives way too (`sound_clean: false`), the one that sounded
  first is heard: the guest always gives way, the host does unless its own was sounding within the last 500 ms.
  Against a friend that says `true` or nothing, both always give way.
- The cut shuts at once and opens gently. It is looked at every 50 ms by a timer, because a covered window draws
  no frames.

A `here` or a separated `room` sound has none of the lobby in it and is never cut.

## 6. Heard from the screen on the sharing PC (trial)

For `room`, the page asks the host not to play its sound (`mute_host_audio`). Sunshine or Apollo then makes a
virtual device the Windows default, so the PC's programs play there and are captured, and the page keeps the lobby
on the headset by name ([`lobbyOutput.ts`](../web/src/audio/lobbyOutput.ts)).

- The lobby is put on the headset and seen to be there first; only then is the host asked to be silent.
- The page looks again when the devices change and twice a second. When the lobby is no longer on the headset, the
  screen is shown again at once with the PC playing its own sound, the Bridge settings say so, and it is not tried
  again until the page is loaded anew.
- The page sees which device the browser says the lobby is on, not whether sound comes out of it.
- Off by default, after it left a player hearing nothing on 2026-12-30. It is offered only where it was turned on
  (`?screen-sound=room`, or `localStorage['vr-lobby.screen-sound-from-screen'] = '1'`).

## 7. How loud

Each player sets how loud they hear each screen, and can mute it, in that screen's gizmo menu
([`soundLevels.ts`](../web/src/audio/soundLevels.ts), keys `screen:<id>` and `friend-screen:<id>`). It is kept in
the browser and nothing of it is told to the friend. The control is there only for a screen whose sound this
player hears from the lobby.

## 8. Not built

Ideas from the first design (2026-12-27) that were not carried out. None is planned by a date.

- **Sound of a screen shared through the browser.** Chrome can capture a tab's or the system's sound with
  `getDisplayMedia`; system sound would include the lobby, as in §5.
- **Lowering the screen while the friend speaks** (ducking), and one mixer for voice, screens and room sounds.
- **Speakers that face forward** (a sound cone, quieter from behind the screen), and a speech-clarity dip in the
  screen's sound.
- **A policy for each game** that says what a screen's sound does while a game's voice chat has the microphone.
- **Measurements.** The delay of the sound against the PC's own playing (expected about 0.1 s) and the cost of
  the two HRTF panners for each screen were not measured.

The first design also covered the native Steam Frame client (`frame/`), which was removed on 2026-12-30. The
[Frame Communicator](../communicator/README.md) carries voice only.
