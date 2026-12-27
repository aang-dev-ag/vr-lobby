# What a shared screen costs the viewer

Reported 2026-12-27: sharing a PC screen makes the friend's Steam Frame drop frames.

- The browser copies each video frame to the GPU **synchronously on the thread that draws VR**. Time per
  frame on a 4-core cloud machine with software rendering, sender on the same machine: 10 ms at 720p,
  24 ms at 1080p, 40 ms at 1440p. Compare sizes only; these are not Frame timings. A 72 fps frame has 13.9 ms.
- On a Frame, Chromium also decodes H.264 on the CPU (4-6 ms a frame at 1080p, from research).
- Detail beyond 1080p is wasted: from the seat a screen spans roughly 500-600 px of a 1728 px eye buffer
  (calculated from the layout and an assumed 100-110° field of view).

So the viewer sets the limit (`web/src/screen/shareQuality.ts`): it sends `screen_limits`, the sharer
scales its encoder. `ShareGovernor` steps down when the viewer's frame rate falls more than 15% below
normal, and never back up until the page reloads. **Both** players need a build with this; an old
sharer ignores the message.

Not yet verified on a Frame. The viewer's page shows `Video: H264 1280x720 30fps ... dec N ms`.
If 720p is still too heavy there, the next step is moving the frame copy off the main thread (a worker
with `MediaStreamTrackProcessor`). The lasting fix is hardware decoding in the native app (M2).
