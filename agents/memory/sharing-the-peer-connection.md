# Large sends between the two pages

Measured 2026-12-29 with two headless Chromium pages through `web/scripts/slow-link.mjs` (a local UDP relay that
limits the rate and drops what overflows its queue), not on a headset or a real relayed path.

- All data channels (`avatar`, `control`, `world`, `world-state`, `world-assets`) share one SCTP connection; voices are
  RTP on the same path.
- 5 MB handed to `control` at once: the longest wait for a pose was 1.9 s at 2 Mbit/s, 52 s at 768 kbit/s.
- Keeping `bufferedAmount` small is not enough. A sender faster than the path stalls poses for seconds, and backing off
  afterwards does not prevent the first stall: the starting rate has to be modest (`web/src/persona/paced.ts`).
- At 64 KiB/s: about 0.3 to 0.5 s from 768 kbit/s up; 4 to 11 s still at 320 kbit/s.
- `sync` (`web/src/sync/session.ts`) still sends all of its pieces at once. World assets are paced by `bufferedAmount`
  alone, with no rate limit (`web/src/world/assets/assetTransfer.ts`).
- Speech for the friend's persona goes while it is spoken (`voice-part`, 2026-12-31), through the same pacer as a whole
  recording (`createPacer`; `sendLive` in `web/src/persona/peer.ts`), one part at a time in turn with other large
  messages. Not measured on a slow link: `scripts/check-two-peers.mjs` still probes the whole recording only.
