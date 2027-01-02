# The config map

Every setting of one player, described once in [web/src/settings/registry.ts](../web/src/settings/registry.ts) and its
[sections](../web/src/settings/sections/). Three things are made from that list, so a setting added to it is in all
three:

- **The config menu**: one big window in the room (*All settings* on the wrist menu, *Settings* on the page), with a
  search field at its top. It is the player's alone: the friend does not see it, and no agent's window op reaches it.
  Pulled by its corner it gets more or less room, as a window on a desktop does, and what is in it finds its places
  anew: narrow, each control stands under its name and the tabs take two rows; wide, the groups stand side by side.
- **The wrist menu**: Default is a menu document like any other ([menuDocument.ts](../web/src/settings/menuDocument.ts)), with the tabs
  Home, Room, Personas and Settings. The settings marked `quick` are offered first in the menu editor.

What is on the wrist is each player's own: Default, described here, or a menu they made in the menu editor; and all
settings open in the wrist menu itself or in the window ([MENU-LAYOUT.md](MENU-LAYOUT.md)).

- **The agents' tools** `settings_get` and `settings_set`, offered to every agent of the player through the Minimal
  Bridge.

## How it is arranged

Arranged anew on 2026-12-31 at the player's request (it had grown into a heap: names and tabs that did not agree),
from three independent drafts and a findability test of their merger.

- **A tab answers one question**, and has one word for a name. In the order of the tabs: what is reached for most
  often first, what is set once last.
- **A setting has one home.** Where two tabs could claim it, it is where a player looks when something is wrong
  ("no sound from the film" is under Sound).
- **A label stands alone.** It says what it is also among what a search found, away from its group: *Volume: Desktop
  1*, never *Name* or *Manage them*. It names the thing it is of (a screen, a game, a service).
- **One word for one thing**, everywhere a player reads:

| Thing | The word | Not |
|---|---|---|
| The AI character, its body and each copy in the room | persona | agent, puppet, instance, hosted agent |
| The program a persona thinks with (Setup only) | agent | |
| The built-in persona | the Assistant | |
| What listens, speaks, thinks or adds tools for personas | service | server, endpoint |
| The program on the PC that runs personas and sends screens | bridge | lobby bridge, PC |
| The program that reads the games and moves the mouse | helper | desktop helper, Desktop Control |
| How much a persona does on the PC unasked | ask before acting; acts unasked | permissions, allowed, auto |
| Back to the seat | recentre | recalibrate |
| The other player | your friend | |
| The window | Settings; *All settings* on the wrist | big menu, config |
| The first page of the left wrist | Home | Quick (the right wrist has the *Quick keys*) |

## Search

The field at the top of the menu stays there while the rest scrolls. Pressed, it is typed into, or dictated into by
holding Talk; *Find a setting* on the wrist's Home page opens the menu with the field already listening. What it
finds shows as it changes: the settings themselves, the best first, each to be changed there and then, with its
tab and group under its name. Pressing a tab ends the search.

It takes speech as it comes ([search.ts](../web/src/settings/search.ts)): capitals, a full stop and the words around
what is meant ("please turn the vignette off") are dropped, endings are ("voices" finds "voice"), and a word finds
what begins with it. A setting is found by its label, its `keywords` (other words a player may say for it: "sick"
for the vignette), what it can be set to ("teleport"), its group, its tab and its help. Where no setting has every
word, those with the most are given, since one word is often misheard.

## Values and asking

Every value is text: `on` / `off` for a switch, a number in digits, one of the listed options, `run` for an action.
A secret is told only as `(set)` or empty.

A change that opens up something of the player's (screen, microphone, files, keys, control of the computer, what runs
unasked), or takes away their way to answer, waits for their own press on a question in the room, which names the
agent. No press within 80 seconds is a no. The player's own presses in the menus ask nothing.

## The keys

Sections are the tabs of the menu. *Asks* marks a key whose change by an agent can wait for the player. Some keys
are there only while their thing is: a screen, a bridge, a persona in front.

| Tab | Group | Keys | Asks |
|---|---|---|---|
| Sound | Your voice | `sound.microphone`, `speech.stt.language` | yes |
| | What you hear | `sound.friend_volume`\*, `sound.persona_voices`\* | |
| | | `sound.friend_pc_volume`\* | |
| | | `screens.sound`, `sound.share`\* | yes |
| | Announcements | `sound.announcements`, `sound.announcement_volume` | |
| | Volume of each thing | `sound.thing.<thing>` | |
| | When sound goes wrong | `sound.restart` | |
| Screens | Show in the room | `screens.share`\*, `screens.show.<source>` | yes |
| | Who sees them | `screens.shared.<screen>` | yes |
| | Use them | `screens.mouse_control`\* | yes |
| | Picture | `screens.quality`, `screens.receive_quality`, `screens.auto_reduce`, `screens.send_bitrate` | |
| Personas | Talking to them | `agents.on`, `agents.talk_to`, `agents.assistant` | |
| | Your personas | `agents.manage`, `agents.record_voice` | |
| | The persona you face | `agents.model`, `agents.effort` | |
| | Ask first | `agents.permissions` | yes |
| Assets | Table and shelf | `room.game_table`\* | |
| | | `games.load`, `games.shelf` | yes |
| | Games, Art, Experiments, and one for every added folder, each a sub-tab | `games.saved.<name>`, `games.delete.<name>`, `games.move_to.<folder>`, `games.empty.<folder>`; for agents `games.folder.<name>` | |
| | Folders (on every sub-tab) | `games.new_folder` | |

Room has the group *Your menu* ([MENU-LAYOUT.md](MENU-LAYOUT.md)): `menu.profile`, `menu.edit` and `layout.wrist`; for
agents `menu.document`.

A tab has **sub-tabs** where its settings name more than one (`Setting.sub`): a row of them under the tab, and only
the settings of the one picked are shown, followed by those that name none. Assets has one for each folder; the table
and the shelf are on Games.
| Moving | Where you are | `comfort.recentre`\*, `comfort.height_cm` | |
| | Turning | `comfort.turning`, `.snap_angle`, `.turn_speed` | |
| | Walking | `comfort.walking`, `.walking_speed`, `.forward`, `.walking_stick` | |
| | Comfort | `comfort.vignette`, `.blink`, `.personal_space` | |
| | Hands | `comfort.wrist_rotation` | |
| | Start over | `comfort.reset` | |
| Graphics | Overall | `display.preset` | |
| | Sharpness | `display.eye_resolution`, `.distance_sharpness`, `.anisotropy`, `.anti_aliasing` | |
| | Screens in the room | `display.screen_filter`, `.screen_sharpness` | |
| | Room detail | `display.sky_quality`, `.world_detail` | |
| | Slower headsets | `display.foveation` | |
| | Start over | `display.reset` | |
| Room | You | `profile.name`, `room.invite` | |
| | Look | `room.background`, `room.fireworks` (the show in the sky, about five minutes, started and ended for both) | |
| | Faces | `avatar.head`, `avatar.neural_face_state` (while it is on), `avatar.forget_model` | |
| | | `avatar.neural_face` (on: a 404 MB download, and the graphics card in use while speaking) | yes |
| | Shared with your friend | `share.room`, `share.placement`, `share.persona` | |
| | Ideas | `room.ideas` | |
| | Leaving | `room.leave_vr` (in VR) | |
| Setup | Bridge | `pc.bridge` | |
| | | `pc.pairing` (under Advanced once paired), `agents.bridge.<name>` | yes |
| | Helper | `pc.helper_update` | yes |
| | Advanced | `pc.config`, `pc.fact.<n>` | |
| | | `pc.helper_address`, `pc.helper_token`, `bridge.<key>` | yes |
| | Services ([SERVICES.md](SERVICES.md)), a page each | `services.<side>.<kind>.<id>.share`, `.default`, `.model`, `.voice`, `.runs_mine`, `.runs_friend`, `.name` | yes |
| | | `speech.stt.language`, `speech.stt.model`, `speech.tts.voice`, `speech.tts.model` | |
| Network | Large sends to your friend | `network.send_rate`, `.slow_rate`, `.send_queue`, `.send_stall`, `.send_time` | |
| | Other traffic to your friend | `network.asset_queue`, `.state_queue`, `.screen_rate` | |
| | Start over | `network.reset` | |
| for agents only | | `speech.stt`, `speech.tts`, `speech.voice.<name>`, `agents.agent`, `agents.tools.<name>`, `agents.voices` | yes |
| | | `menu.document` | |

\* also on the first pages of Default, the wrist menu.

Keys stay the same from one build to the next: agents and scripts name a setting by them, so a key says nothing
about the tab its setting is in (`room.game_table` is under Games, `comfort.*` under Moving, `display.*` under
Graphics). A choice the bridge offers that this page does not know appears as `bridge.<key>` and asks.

*For agents only* (`hidden`): the menu and its search leave these out, because a setting on a service's page does
the same, or because the window it opens has nothing in it with today's bridge. Agents read and change them.

## The Setup tab

It opens with one row for each thing the lobby stands on: the bridge, the helper, the microphone, what personas use
(agent, speech to text, voices), the connection with the friend, and what each lends the other. A row says what the
thing is for, how it is now, and has the one button that helps. What needs the player comes first; somebody new gets
numbered steps. [setupChecks.ts](../web/src/settings/setupChecks.ts) makes the rows from plain facts,
[setupView.ts](../web/src/settings/setupView.ts) draws them, and the wrist menu's *Setup* button has their first line.
What only `config.toml` can hold the page cannot change: there the button opens a guide
([setupGuides.ts](../web/src/settings/setupGuides.ts)). The settings of the tab are under the rows.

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

The **Network** tab holds the limits on what the page sends ([limits.ts](../web/src/net/limits.ts)). A new cap on
network traffic goes there, unless both ends rely on it, which makes it part of a protocol.

A new setting keeps to this: read it where it is used, or tell what runs when it changes.

## Adding a setting

Add one entry to the section it belongs to in `web/src/settings/sections/`, in one of that tab's groups (`GROUPS` in
`registry.ts`, where a new group gets its place), with a label that stands alone, `keywords` for what else a player
may call it, `confirm` if it opens something up, and `quick` only if it is changed in the middle of things. Add its
key to the table above, and what a player may say for it to the list in `search.test.ts`. A new kind of control goes
into `ui/` first ([UI-COMPONENTS.md](UI-COMPONENTS.md)).
