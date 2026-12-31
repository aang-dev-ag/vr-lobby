# Communicator (`communicator/`)

The owner's native Steam Frame client: voice to the friend's lobby plus a performance panel. Only for the owner; the
friend has no Frame. Separate from the paused `frame/` client, which it takes crates from.

- **English only** (owner, 2026-12-30): the upstream panel's Japanese was removed. Do not bring back a language setting.
- It depends on `frame/crates/{proto,net,voice}` and `bridge/crates/updater` by path: a change there can break it.
  `release-communicator.yml` builds, tests and releases it from `main`, signed with the bridges' release key.
- A peer protocol change (`protocol/README.md`) has to keep it working, or it has to change with it.
- Fonts: cairo draws one face with no per-glyph fallback. Measured on the headset 2026-12-30: Noto Sans has no arrows
  or check marks, Adwaita Sans has them, and its bold is a named instance in the same file.
- Seen on the headset 2026-12-30 (run over SSH, not worn): connects to SteamVR, reads frame timing, sensors and Wi-Fi,
  opens the mic with echo cancelling, hosts a lobby that a peer on another computer joined, avatar arriving there.
- Not yet seen: the overlays looked at in VR, speech heard in either direction on the headset, joining the friend's own
  lobby from it, hand poses as the friend sees them (raw OpenVR controller pose, not WebXR's grip space).
- Wrist menu (owner, 2026-12-30): shown only on a glance, set up like fpsVR; the owner tried it worn and it works.
- Talking to the friend's agents from that menu uses the persona protocol, so a change there has to keep it working.
  A proof is bound to the fingerprints as the friend's browser lists them (once per media section); a wrong list is
  rejected without a word. Checked with `comm-probe` against the real page; with no agent running there, so a reply
  and the menu's agent buttons have not been seen.
