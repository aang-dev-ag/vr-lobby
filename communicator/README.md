# Frame Communicator

A native program for the Steam Frame: a voice line to a friend's VR lobby while any game or app runs, with a
performance panel, both as SteamVR overlays. The friend keeps using the web lobby; to it this is an ordinary guest
(peer protocol v2, voice and avatar).

The panel and its settings are a Rust rewrite of [frame-perf-overlay](https://github.com/sasaken1102r/frame-perf-overlay)
by sasaken1102r and contributors (MIT, [licence](licenses/frame-perf-overlay-LICENSE.txt)), in English only, with a
lobby card and a Lobby page added.

## Build and install

On a computer with Docker (an Apple silicon Mac builds natively):

    ./package.sh                 # dist/frame-communicator-aarch64-unknown-linux-gnu.tar.gz

On the Frame, in an empty folder:

    tar -xzf frame-communicator-aarch64-unknown-linux-gnu.tar.gz
    ./install.sh                 # or --no-autostart, or --uninstall

It installs for your user only (`~/.local/share/frame-communicator/`, a systemd user unit, a launcher wrapper, a menu
entry, icons, and a Steam Library non-Steam shortcut with custom artwork when Steam is running).

## Using it

- **Start:** with SteamVR, from **Steam Library → Non-Steam → Frame Communicator**, or from the dashboard's **+**
  button. Launching it via the shortcut strips Steam's runtime overrides and runs it as `frame-communicator.service`
  outside Steam's reaper; starting it again shows or hides the panel.
- **The panel:** on the left wrist. It shows only while you look at it: wrist turned your way, your head towards your
  hand, and the hand close. The *Visibility* page sets the three limits and the delay, records your own wrist pose, or
  keeps it up always. It also stays up while you are on the *Placement* or *Layout* page. Aim the other controller at it and pull
  the trigger to press **Mute**, **Leave**/**Join** or **Settings**. While you aim at it the game does not get the
  controllers. Head, right wrist and room placements are on the *Placement* page; only a wrist panel has buttons.
- **Agents:** those your friend's lobby runs and lets you speak to have an **Ask** button above the row (up to three).
  Press it, talk, and press **Send**; your friend does not hear that part. What was heard and the answer show as text,
  with a sound when the answer arrives. Agents of your own lobby page are not there: that page is not in this lobby.
- **Settings:** the *Communicator* tab in the SteamVR dashboard: Lobby, Placement, Layout, Profiles, Logs. Also
  `~/.config/frame-communicator/config.json`, read again when it changes.
- **Lobby:** with an invite link typed in (or in `lobby.invite`) it joins that lobby; without one it hosts its own and
  shows the link. `install.sh` takes the link from `~/.config/vr-lobby/launcher.env` the first time, if it is there.
- **Switching from the browser:** close the lobby's tab. While the tab is connected the host keeps the other caller
  waiting, and lets it in once the tab goes quiet.
- **Microphone:** open whenever it is connected, unless muted on the tab. Quiet is not sent.
- **Logs of its own:** `journalctl --user -u frame-communicator`. Recordings you switch on go to
  `~/.local/state/frame-communicator/`.

## Updates

Every push to `main` that touches what it is built from publishes a release, `communicator-v0.1.<run number>`
([the workflow](../.github/workflows/release-communicator.yml)), signed with the key the lobby bridges use. The
*Communicator* tab offers it, and installs it on a press.

A build by hand can install those releases too, if it has the public key in it:

    VR_LOBBY_RELEASE_PUBKEY="$(gh variable get VR_LOBBY_RELEASE_PUBKEY)" ./package.sh

## Developing

    cargo clippy --all-targets -- -D warnings && cargo test       # this computer
    ./build.sh clippy --all-targets -- -D warnings && ./build.sh test    # ARM64 Linux, in Docker
    cargo fmt -p <crate>          # per crate: --all would reformat crates/ too

Without SteamVR: `--dump-png panel.png --preset redux --fake-frames`, `--dump-settings-png tab.png --page lobby`,
`--print`. With it: `--debug-dump` prints the running copy's readings. `cargo run -p comm-lobby --example comm-probe`
is a lobby peer without a headset.

| Crate | What it holds |
|---|---|
| `core` | metrics, the store, the scheduler, layouts, session logs |
| `system` | sensors, processes, wireless links, log files |
| `render` | the panel, drawn with cairo |
| `panel` | config file, placement, room pin, layout profiles |
| `dashboard` | the settings tab |
| `openvr` | SteamVR bindings from Valve's header, loaded at run time |
| `lobby` | the lobby peer (signaling, WebRTC) |
| `app` | the program: overlays, Vulkan textures, voice, the lobby link |

Audio, networking and protocol types and the updater come from [`crates/`](../crates/) (`voice`, `net`, `proto`,
`updater`).
