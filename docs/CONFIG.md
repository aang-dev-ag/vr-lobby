# The config map

Every setting of one player, described once in [web/src/settings/registry.ts](../web/src/settings/registry.ts) and its
[sections](../web/src/settings/sections/). Three things are made from that list, so a setting added to it is in all
three:

- **The config menu**: one big window in the room (*All settings* on the wrist menu, *Settings* on the page). It is
  the player's alone: the friend does not see it, and no agent's window op reaches it.
- **The Quick tab of the wrist menu**: the settings marked `quick`.
- **The agents' tools** `settings_get` and `settings_set`, offered to every agent of the player through the Minimal
  Bridge.

## Values and asking

Every value is text: `on` / `off` for a switch, a number in digits, one of the listed options, `run` for an action.
A secret is told only as `(set)` or empty.

A change that opens up something of the player's (screen, microphone, files, keys, control of the computer, what runs
unasked), or takes away their way to answer, waits for their own press on a question in the room, which names the
agent. No press within 80 seconds is a no. The player's own presses in the menus ask nothing.

## The keys

Sections are the tabs of the menu. *Asks* marks a key whose change by an agent can wait for the player. Some keys
are there only while their thing is: a screen, a bridge, a hosted agent.

| Section | Keys | Asks |
|---|---|---|
| Together | `profile.name`, `room.background`, `room.game_table`\*, `room.ideas` | |
| | `games.load`, `games.shelf` | yes |
| | `games.saved.<game>` (also for a game in the games folder), `games.delete.<game>` | |
| | `share.room`, `share.placement`, `share.persona` | |
| Services ([SERVICES.md](SERVICES.md)) | `services.<side>.<kind>.<id>.share`, `.default`, `.model`, `.voice`, `.runs_mine`, `.runs_friend`, `.name` | yes |
| | `speech.stt`, `speech.tts`, `speech.voice.<name>`, `speech.stt.language`, `speech.stt.model`, `speech.tts.voice`, `speech.tts.model`, `agents.agent`, `agents.tools.<name>` | yes |
| Screens | `screens.mouse_control`\*, `screens.show.<source>`\*, `screens.shared.<screen>`, `screens.sound` | yes |
| | `screens.quality`, `screens.receive_quality`, `screens.auto_reduce`, `screens.send_bitrate` | |
| Sound & voice | `sound.microphone` | yes |
| | `sound.friend_volume`\*, `sound.persona_voices`\*, `sound.announcements`, `sound.announcement_volume`, `sound.thing.<thing>` | |
| Comfort | `comfort.turning`, `.snap_angle`, `.turn_speed`, `.walking`, `.walking_speed`, `.forward`, `.walking_stick`, `.wrist_rotation`, `.vignette`, `.blink`, `.personal_space`, `.height_cm`, `.recentre`\*, `.reset` | |
| Display | `display.preset`, `.eye_resolution`, `.distance_sharpness`, `.anisotropy`, `.anti_aliasing`, `.screen_filter`, `.screen_sharpness`, `.sky_quality`, `.world_detail`, `.foveation`, `.reset` | |
| Personas | `agents.on`, `agents.manage`, `agents.voices`, `agents.talk_to`, `agents.assistant`, `agents.model`, `agents.effort` | |
| | `agents.permissions` | yes |
| PC & connection | `agents.bridge.<name>`, `pc.pairing`, `pc.helper_update`, `pc.helper_address`, `pc.helper_token`, `bridge.<key>` | yes |
| | `pc.fact.<n>`, `pc.config`, `pc.bridge` | |

\* also on the Quick tab.

Keys stay the same from one build to the next: agents and scripts name a setting by them. A choice the bridge offers
that this page does not know appears as `bridge.<key>` and asks.

## A change holds at once

A setting takes effect when it is changed, in the menu, on the wrist and by an agent alike. There is no step after
it: nothing to read again, share again or start again by hand.

- What is the page's own is read each time it is used (speech servers and their words, voices, tools on offer), or
  followed at once by what runs. Screen sound is the page's: a forwarded screen's sound is always asked of the bridge
  and passed on only while the setting is on, so on, off and "another PC's screen" change nothing about the stream.
- Where the thing itself has to be started anew, the page does that by itself, only for what is affected, and the
  menu says so in a line at its top (`AgentLink.settingNote`) while it happens: a forwarded screen for another
  picture quality, or for the trial "from the screen" (its computer is asked to be silent as the stream starts). The
  screen keeps its place and stays shared; its picture stands still until the new one arrives.
- Where it has to wait, it waits by itself and the same line says for what: a hosted agent's model and effort chosen
  in the middle of a turn are asked for when the turn ends.
- Not so, on purpose: an edited persona reaches an instance that runs only with **Refresh** on that instance, which
  replaces it and asks what it brings along.
- The bridge's `config.toml` is not a setting of the page. The bridge reads it as it starts, so after editing it by
  hand the bridge is restarted (tray icon), and the page, which connects again by itself, shows what it then has.

A new setting keeps to this: read it where it is used, or tell what runs when it changes.

## Adding a setting

Add one entry to the section it belongs to in `web/src/settings/sections/`, with `confirm` if it opens something up,
`quick` only if it is changed in the middle of things, and add its key to the table above. A new kind of control goes
into `ui/` first ([UI-COMPONENTS.md](UI-COMPONENTS.md)).
