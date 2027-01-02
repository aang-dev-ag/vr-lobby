# Large sends between the two pages

Measured 2026-12-29 with two headless Chromium pages through `web/scripts/slow-link.mjs` (a local UDP relay that
limits the rate and drops what overflows its queue), not on a headset or a real relayed path.

- All data channels (`avatar`, `control`, `world`, `world-state`, `world-assets`, `files`) share one SCTP connection; voices are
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
- Shared files (`web/src/fileShare/flow.ts`, 2027-01-02) have no set rate: how much is on its way follows from how long parts
  take. Judge that by the **quickest** part of a round, never by each: in headless Chromium (software drawing, frames of
  100 ms and more) every single part looks late, and the sending crept at 75 KiB/s on a line of 2 MB/s. Judge a new size only
  by what was sent after it filled the path, or it doubles once too often. Through `slow-link.mjs`, with
  `web/scripts/check-file-share.mjs`: 8 Mbit/s: 407 KiB/s, poses at most 0.35 s apart; 768 kbit/s: 64 KiB/s, 0.56 s.
  Poses wait up to 0.25 s there with no file going at all, so the script measures that first. The quickest time has to be learned anew when a single part
  still takes long: until 2027-01-02 a page that became slow in the middle of a file was sent 50 KB/s for up to a minute.
