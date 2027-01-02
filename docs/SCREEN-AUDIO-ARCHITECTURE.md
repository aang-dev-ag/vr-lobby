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

There are two sources: the bridge, for a screen it forwards (below), and the browser, which captures what the
PC plays and leaves the lobby's own page out (§5a). The browser's is the one with which both PCs are heard at once.

1. Sunshine or Apollo on the computer captures what it plays.
2. [`vr-lobby-moonlight`](../sidecars/moonlight/README.md) receives it as Opus (`--audio`) and hands the packets to
   the bridge.
3. The bridge forwards them to the page as an Opus track beside the picture, without decoding
   (`audio` of `video.start`, [protocol/minimal-bridge-v1.md](../protocol/minimal-bridge-v1.md); bridges from
   protocol version 3). The page's answer asks for stereo, which Chromium otherwise decodes to one channel
   ([`videoAdapter.ts`](../web/src/minimalBridge/videoAdapter.ts)).

## 3. Whose sound it is

**Screen sound** in the room's Bridge settings decides it (`screen_sound`, `screen_sound_here` in the page's stored
preferences). The page sorts every forwarded screen into one of two
(`SoundOf`, [`screenSoundSend.ts`](../web/src/audio/screenSoundSend.ts)):

| Kind | Setting | The sharer hears it | Sent to the friend |
|---|---|---|---|
| `pc` | On: this PC's screen | from the PC itself; the page does not play it again | once for the PC, and only while this PC is the one heard (§5) |
| `here` | On: another PC's screen | from the screen in the room | as it is, always |

With **Off** the sound still arrives from the bridge and is passed on to nobody, so that turning it on needs no new
stream. A change of the setting holds at once and leaves the picture alone. The page never asks a computer not to
play its own sound and never changes an audio device: the earlier "from the screen" mode, which did, is removed
(§6).

## 4. To the friend

Defined in [protocol/README.md](../protocol/README.md); it adds no protocol version.

- A page that can play a screen's sound says `screen_sound: true` in `peer_info`. Only then does the sender add a
  send-only stereo Opus audio section for a shared screen that has sound, and name it in that screen's `sound_mid`
  (`screens` message). The first audio section stays the voice.
- A page from before says nothing and is sent no second audio section, which it would have played as the voice.
- `sound_clean` says whose the sound is: `true` for `here`, `false` for `pc`. A page that does not say is taken to
  send its PC's.
- **A sound section, once there, is never closed or reopened.** When its sound goes (turned off, or the other PC
  takes over) its track is taken out, and put back in when it returns
  ([`screenChannel.ts`](../web/src/net/screenChannel.ts) `syncSound`). Only the first sound of a connection adds a
  section and so negotiates; after that, turning sound on or off and taking over negotiate nothing and leave the
  picture alone.
- Every `screens` message carries `pc_sound: { want, at }`, the sender's claim of §5, with `ask: true` while it
  has not heard the receiver's (after a live update, say), which the receiver answers with its own list.

## 5. One PC's sound in the room at a time

A PC that plays its own sound (`pc`) captures everything it plays, the lobby included: the friend's voice, the
agents, the room's sounds, and the friend's screen. A page cannot ask the capture to leave the lobby out. Two PCs
that each send their capture and play the other's feed each other for ever. Three rules end that, none of them a
loudness threshold ([`pcSound.ts`](../web/src/audio/pcSound.ts), [`screenSounds.ts`](../web/src/audio/screenSounds.ts)).

**1. A page either sends its PC's sound or plays the friend's PC sound, never both.** A loop needs one page to do
both, so there is none, whatever the other page does or believes, also an older one. Who sends is agreed:

- Each page's claim is `want` (it shares a screen of its PC with sound) and `at` (a count, raised past every count
  either page has used each time its player chooses to be the one heard). The holder is the one that wants it
  with the higher `at`; with equal counts, the lobby's host. Both pages work it out from the same two claims
  (`holdsPcSound`).
- The player chooses by showing a screen from the bridge, by setting Screen sound to "On: this PC's screen", or by
  **Take** in Settings > Sound. The count is kept in the tab (`sessionStorage`), and the friend's last claim goes
  with the connection across a live update, so a reload, a live update or a reconnect does not change who is
  heard. A screen that merely comes back after one of those takes nothing.
- When the holder turns its sound off, closes the screen or leaves, the other's is heard, if it waits.
- Until a page has heard the friend's claim (just connected, or the friend's page is older), it takes itself for
  the holder if it wants to be: it sends and plays none of theirs. Both may send for that moment; neither plays.
- Settings > Sound shows one line: "Your PC's sound is live: your friend hears it.", or "Your friend's PC sound
  is live. Yours waits: press Take."

**2. One PC, one sound.** A player with several screens of their PC sends its sound once, with the first screen
the friend sees; it moves to the next when that one closes or is no longer shared (`splitScreenSound`). A page
that receives a PC's sound with several screens (an older page) plays the first only.

**3. What both lobbies play is not played a second time.** The holder's capture holds what their lobby plays, and
the other page plays most of that itself. So the page that is not the holder turns the PC sound that arrives
down while it knows that a voice or a short sound is heard in the room
([`roomPlaying.ts`](../web/src/ui/roomPlaying.ts)):

| What sounds | How the page knows |
|---|---|
| its own player's talk, in the holder's lobby | the microphone is on and hears them, by the talk decision the agents' voices give way to (`TalkFade` in `voiceFloor.ts`): after 0.35 s of it, over a breath of up to 0.9 s, and not for what goes on for 30 s without a break, which is noise |
| an agent's voice | `agentVoice.speaking`: one that plays now, not one that is held or waits |
| a single sound of the world | `WorldSounds` has one playing that is not a loop |
| a chime, the announcer | they say for how long when they start |

What goes on and on does **not** turn it down: a looping sound of the world, a window's video, another
computer's screen that both lobbies play. Those are heard a second time from the holder's PC, a little late;
that is accepted, because counting them kept the PC sound from being heard at all (below).

- **Down, not off.** To a tenth (`DUCK_GAIN`, -20 dB). The holder's game or music goes on underneath; the copy of a
  voice, which arrives under the voice itself, is 20 dB lower again and is not made out as an echo.
- **Ten seconds at most** (`CUT_MAX_MS`). What sounds for longer without a break is not waited for; the next
  turning down begins once the room has been quiet for the tail.
- **The tail** after the last of these is the way there and back: the round trip and twice the audio jitter buffer
  from the connection's statistics, plus 450 ms for the holder's output device, capture and stream to its page,
  which cannot be seen from here; never under 500 ms or over 2 s (`echoTailMs`). Asked every 2 s.
- **Fades**: shut within about 30 ms, opened within about 250 ms (`DUCK_DOWN_S`, `DUCK_UP_S`). Looked at every
  50 ms by a timer, because a covered window draws no frames.
- **The sender does not cut.** The holder's sound is continuous. One exception: for a friend whose page is older
  and plays all it is sent (it says no `pc_sound`), the holder still cuts its sound while its lobby plays
  somebody's words, and 600 ms after (`soundGate`), as before.

The honest limits:

- While the friend talks, an agent speaks or a single room sound plays, the friend hears the holder's PC at a
  tenth for those moments (and the tail after): the capture cannot tell the lobby's sound from the PC's. The menu
  line then says "quieter while your voice is heard", naming what it is.
- A looping sound of the world, a window's video and another computer's screen are heard twice by the one who is
  not the holder: once from the room and once, late, in the holder's PC sound. So is a voice that goes on for
  more than ten seconds without a pause, from then.
- The first 0.35 s of a talk are not yet known as talk. On a path shorter than that the start of a word could
  come back as loud as it was; the capture path is taken to be 450 ms and more, so it should not. Not measured on
  real hardware.
- What only the holder's lobby plays (a private window's video, an announcement only their page makes) is in the
  capture and is heard by the friend once, as part of the PC's sound.
- What the microphone hears that is not talk (a cough, a breath, a keyboard) comes back as it was, quiet as it is.
- A sound that starts at the holder's side can reach the friend through the capture a moment before the friend's
  page knows of it; the capture path is usually the slower one. Not measured on real hardware.
- Sound already on its way when the holder changes plays out for a fraction of a second on the page that stops
  playing it (the fade), not longer: that page stops playing by itself.

A `here` sound is not a capture of this PC: it is sent and played as it is, and does not count as PC sound.

### What went wrong on 2026-12-31, and how to tell why a PC is not heard

The first build of these rules silenced the arriving PC sound fully, for anything that sounded in the room,
loops and videos included, and counted the microphone from a very low level. In a real room one of those is
always on: neither player heard the other's PC at all. `check-screen-sound.mjs --old <that build's src>` shows
it: about 0% of the time with only an open microphone's noise, only a looping sound or only a window's video.
With the rules above, in the same room: heard all the time, about half of it at full level.

Settings > Sound has two lines for this, which an agent reads with `settings_get`:

- **Whose PC is heard** (`screens.pc_sound`) says what is, from both sides: "Your PC is the one heard, but
  nothing sounds from it now", "…but your friend's page says nothing of it sounds there", "Your friend's PC is the
  one heard, but no sound of it arrives here".
- **PC sound in detail** (`screens.pc_sound_detail`), always there, says in sentences: who is heard; whether this
  page sends its PC's sound, whether the capture sounds (its level, looked at every 50 ms) and whether the
  connection carries it (bytes of the sound sections, asked every 2 s); whether the friend's page says it arrives
  and sounds there; whether the friend's PC sound arrives here, sounds and is carried; whether it is turned down
  now and for what; and the build of each page.

For that, `pc_sound` carries two more fields: `build`, and `heard` (the receiver's PC sound arrives at the
sender and has sounded in the last 3 s, `QUIET_MS`). A page says `heard` anew only when it changes.

## 5a. Both PCs at once: the browser's capture, which leaves the lobby out

Since 2027-01-01. The rules of §5 are there because a host's capture holds what the lobby plays. Chrome (141 and
later, on Windows and macOS) can capture what the PC plays **without the page that asks**: `getDisplayMedia` with
`audio: { restrictOwnAudio: true }`, `systemAudio: 'include'` and `windowAudio: 'system'`
([`screenCapture.ts`](../web/src/screen/screenCapture.ts)). Everything else is in it, other tabs of the same
browser too; the friend's voice, the agents, the room's sounds and the friend's screens, which all play in the
lobby's page, are not. Such a sound carries nothing back, so nothing can go round and nothing needs to be turned
down.

- **How a player gets it.** **Share PC Sound** on the page, or Settings > Sound > "Share your PC's sound": the
  browser's picker opens; the player picks a screen and ticks "Also share system audio". The picture of that
  capture is small, slow and never shown. Or with a window: "Share Steam Window" asks for the sound too while
  there is no such capture yet. The picker cannot be shown in VR, so it is started before.
- **From the screen itself** (since 2027-01-02): the gizmo of each of the player's own screens has **Share sound**
  under who sees it ([`soundSwitch.ts`](../web/src/screen/soundSwitch.ts)). Turning it on always opens the picker, for
  the sound alone, also where the bridge sends sound (the owner's decision: the picked sound is the one that works for
  them). Turning it off stops the bridge's too. **Pick something else…** replaces what was picked. A tab gives only its
  own sound; a window or a screen gives what the whole PC plays. In VR the picker opens on the PC's own screen, so it is chosen
  from there, or with the pointer on that screen where the room shows it with mouse control. That Chrome lets it
  open from a press in VR is read from its source (an XR `select` counts as a user's press), not tried in a headset.
- **It is the PC's sound**, in place of what the bridge sends of that PC, and goes with the first screen of the
  PC that the friend sees (a window before a panel of the wrist menu; not another computer's screen, which has
  its own). The sharer goes on hearing their PC from the PC itself; the page never plays it again.
- **Whether the lobby is really left out** is what the browser says of the track (`getSettings().restrictOwnAudio`),
  or that the capture is of another tab, whose sound is only its own. A browser that cannot (an older one, or on
  Linux) gives a capture of all the PC plays: that one is treated as the bridge's is, by the rules of §5.
- **To the friend** it is sent with `sound_clean: true`, as another computer's is: every build plays that as it
  arrives. The page's claim says `clean: true` (`pc_sound`).
- **Both at once** only when both claims say `clean` (`bothClean`, [`pcSound.ts`](../web/src/audio/pcSound.ts)):
  then each page sends and plays, no turn is taken, and Settings > Sound says "Both PCs are heard at once".
  While one of the two is a capture of all its PC plays (or its page is older and does not say), §5 holds for
  both: one is heard at a time, by the same count. Otherwise the page with the whole capture would send the
  other's sound back to it.
- **The rule of §5 still holds without exception:** a page never plays a capture of all the friend's PC plays
  while it sends its own PC's sound, whatever their claim says.
- A reload ends the capture (a browser asks the player anew); a live update keeps it.

Checked in Chromium with `check-screen-sound.mjs` (two connections, each PC a graph whose browser capture holds
only its programs): for 20 s of talk and room sounds each hears the other's PC without a break and nothing comes
back. **Not checked:** a real `restrictOwnAudio` capture, which Linux does not have, and a headset.

## 6. Removed: heard from the screen on the sharing PC

Until 2026-12-31 a trial ("On: this PC, from the screen", `?screen-sound=room`) asked the host not to play its
sound (`mute_host_audio`), which makes Sunshine or Apollo change the Windows default device, and kept the lobby on
the headset by name. It left a player hearing nothing on 2026-12-30. It is removed from the page with its switch;
a browser that still has it stored gets plain "On: this PC's screen". The bridge and the sidecar still know the
flag; the page never sends it.

## 6a. Checking it in the headset

Two players, each on a PC with a headset, Screen sound "On: this PC's screen" on both.

Both at once (§5a), first: each presses **Share PC Sound** before entering VR, picks a screen and ticks "Also
share system audio". Both play music: each hears the other's from the other's screen and their own only from
their PC, once; nobody hears their own voice or music come back, also while both talk; Settings > Sound says
"Both PCs are heard at once" on both. One presses Stop: one PC is heard, as in the steps below.

One at a time (§5), with no such capture:

1. A shows their screen and plays music: B hears it from A's screen; A hears it only from their own PC, once.
2. Nobody speaks for a minute: B hears A's music without a break.
3. B speaks: A hears B once; B does not hear their own voice come back; A's music goes quiet for B while B
   speaks, and is not gone. With B silent and only their open microphone's noise, A's music stays at full level.
4. A's agent speaks, and a room sound or chime plays: B hears each once.
5. B shows a screen with sound too: A's stays the one heard; B's Settings > Sound says "Your friend's PC sound is
   live. Yours waits: press Take."
6. B presses Take: A now hears B's PC and no longer sends theirs; neither hears their own sound back; no howl.
7. Through steps 5 and 6 both pictures keep moving and nobody is disconnected.
8. B closes their screen: A's music is heard by B again without a press.
9. A shows a second screen of the same PC: B hears A's PC once, not twice.
10. B reloads the page, then A does: after each, the same PC is heard as before, once.
11. A sets Screen sound to Off: B hears nothing of A's PC; A's own sound on the PC is unchanged.
12. A game's looping music plays in the room and a video plays in a window: B still hears A's PC.
13. A stops everything that plays on their PC: after a few seconds both menus say that nothing sounds from it.
    Settings > Sound > "PC sound in detail" on each page says what is sent, what arrives and both builds.
14. In Windows on both PCs, the default output device is the same as before the session.

## 7. How loud

Each player sets how loud they hear each screen, and can mute it, in that screen's gizmo menu
([`soundLevels.ts`](../web/src/audio/soundLevels.ts), keys `screen:<id>` and `friend-screen:<id>`). It is kept in
the browser and nothing of it is told to the friend. The control is there only for a screen whose sound this
player hears from the lobby.

## 8. Not built

Ideas from the first design (2026-12-27) that were not carried out. None is planned by a date.

- **The sharer hearing their own PC from the screen in the room** instead of from the PC. It needs the PC not
  to play its own sound, which §6 tried and removed.
- **A capture by the bridge that leaves the browser out** (Windows process loopback), for both PCs at once
  without the browser's picker. The browser's own capture does it since 2027-01-01 (§5a).
- **One mixer** for voice, screens and room sounds.
- **Speakers that face forward** (a sound cone, quieter from behind the screen), and a speech-clarity dip in the
  screen's sound.
- **A policy for each game** that says what a screen's sound does while a game's voice chat has the microphone.
- **Measurements.** The delay of the sound against the PC's own playing (expected about 0.1 s) and the cost of
  the two HRTF panners for each screen were not measured.

The first design also covered the native Steam Frame client (`frame/`), which was removed on 2026-12-30. The
[Frame Communicator](../communicator/README.md) carries voice only.
