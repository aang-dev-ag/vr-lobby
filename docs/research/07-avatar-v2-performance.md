# Avatar v2: Neural Face and Realistic Head, Measured

*Research track 07 · Completed 2026-12-31 · Follows [06](06-avatars-and-speech-facial-animation.md), which picked
the model and the kind of head. This report says what was built in `web/`, what it costs, and whether it fits the
performance gate ([AGENTS.md](../../AGENTS.md), [`web/perf-budgets.json`](../../web/perf-budgets.json)).*

**Read this first.** Everything here was measured on a desktop PC with an **NVIDIA GeForce RTX 3090**, an Intel
i9-10900K (10 cores, 20 threads) and 32 GB, in headless Chromium 148 (Playwright build 1223) on Windows 11, drawing
with the real graphics card (ANGLE on Direct3D 11, WebGPU on). **That is not the reference GPU** (RTX 3060 Laptop,
6 GB / 75 W), which is a considerably slower card. **Nothing was measured in a headset, through SteamVR, or on a Steam
Frame.** No frame rate in a headset is claimed anywhere below.

---

## 1. What was built

| Part | Where | Off by default | Turn on |
|---|---|---|---|
| Neural face: the player's own face moved by `LAM_Audio2Expression` from their microphone | `web/src/avatar/neural/`, `switchingFaceDriver.ts` | yes | Settings → Room → Faces → "Lifelike face from your voice" (`avatar.neural_face`) |
| Realistic head: the friend drawn as a human head and shoulders with 52 ARKit shapes | `web/src/avatar/realisticHead.ts`, `faceMorphs.ts`, `switchingAvatarRenderer.ts`, `web/public/avatar/realistic-head.glb` | yes | Settings → Room → Faces → "Your friend's head" → Realistic (`avatar.head`) |
| A mouth for a friend whose page sends no face | `web/src/avatar/remoteFaceFallback.ts` | always on | – |

The two are independent. The neural face changes what a player **sends** (the same 52 weights as before, so the
friend sees it on either head, and an older page shows it too). The realistic head changes what a player **sees**.
The wire format is unchanged ([protocol/README.md](../../protocol/README.md)).

How the neural face runs:

- A worker owns the model (`neuralFaceWorker.ts`, ONNX Runtime Web 1.31.1). An `AudioWorklet` taps the microphone
  and hands 10 ms pieces straight to the worker over a `MessageChannel`; the page's thread is not in that path.
- Every hop (100 ms) the worker runs the model on the newest second of sound at 16 kHz and keeps the frames that
  lie between 100 ms and 200 ms before the end of the window, plus 67 ms of overlap that is cross-faded with the
  run before. The newest 100 ms are never shown: §3.3 says why.
- The page's frame loop reads the newest frames from a timeline (`faceTimeline.ts`): a few array reads per frame.
- The v1 driver (`headaudio`) always runs underneath. The model's mouth, cheeks and brows are mixed over it with a
  time constant of 70 ms, and mixed out again when the model is loading, silent, late (frames older than 120 ms
  past their time), or needs more than 420 ms of delay. Blinks and gaze stay the procedural ones.
- The model is fetched from Hugging Face at a pinned revision, checked against its size and SHA-256, and kept in
  the browser's private file system (OPFS). Nothing of it is in Git.

How the realistic head is drawn: one glTF file, two bones (`head`, `body`) that take the head pose and the
shoulder yaw the simple bust already computes, and the 52 weights set as morph influences on the meshes that have
shape keys. The shoulders and clothes fade out at the bottom and sides in the fragment shader, like the bust's.
The name over the head and the hands remain the simple renderer's.

## 2. Model and head

### 2.1 Model

| | FP32 (used) | INT8 (research 06's pick) |
|---|---|---|
| Source | `myned-ai/wav2arkit_cpu` on Hugging Face, revision `48b7d27a` | `enconvo/avatar-lipsync-1-onnx`, revision `5a277a84` |
| Files | `wav2arkit_cpu.onnx` 1,862,753 B + `wav2arkit_cpu.onnx.data` 402,063,360 B | `lam-int8.onnx` 146,453,457 B |
| Licence | Apache 2.0 | Apache 2.0, with a NOTICE file |
| Input | `audio_waveform` float32 `[1, samples]`, 16 kHz, any length | same |
| Output | `blendshapes` `[1, ceil(30·samples/16000), 52]`, 30 frames a second, ARKit names in alphabetical order | same |

Both are exports of `LAM_Audio2Expression` (Apache 2.0). Both hosts send `access-control-allow-origin: *`, so a
page can fetch them. Shapes, sizes and checksums were read from the files themselves on 2026-12-31.

**Research 06's pick does not work in a browser** (§3.1): the 8-bit operators have no WebGPU kernel and are slow
in single-threaded WASM. The FP32 build on WebGPU is what runs. Its cost is the download: 404 MB instead of 146 MB.

### 2.2 Head

`web/public/avatar/realistic-head.glb`, 1,538,720 bytes, 13,062 triangles, 4 textures. Made from
`avatars/mpfb.glb` of `met4citizen/TalkingHead` (commit `6318ff8c`), which that project's README states is CC0 and
was made with Blender and MPFB (MakeHuman). The licence, source and what was changed are recorded in
[`web/public/avatar/LICENSE`](../../web/public/avatar/LICENSE); the steps are
[`web/scripts/avatar/build-realistic-head.py`](../../web/scripts/avatar/build-realistic-head.py) (Python and
`gltfpack`; no Blender was available).

| Mesh | Triangles | Shape keys |
|---|---|---|
| Face (skinned to the head) | 3,749 | 51 |
| Rest of the skin (neck, shoulders) | 1,743 | – |
| Clothes | 440 | – |
| Eyes | 1,198 | 8 |
| Brows | 1,518 | 20 |
| Hair | 2,676 | – |
| Teeth | 1,318 | 4 |
| Tongue | 420 | 5 |

The face is under the 4k–10k that was aimed for; the whole head is 13k, mostly because eyes, brows, hair and teeth
are separate meshes in the source.

## 3. Measurements

Method: `node scripts/bench-avatar.mjs` in `web/` (`pnpm bench:avatar`) builds a small page
(`web/bench/avatar.html`, `web/src/perf/avatarBench.ts`) that uses the room's own avatar code, serves it, and
drives it in Chromium with the graphics card. It is not part of `pnpm test` or the gate: it needs a GPU and, for
the model, 404 MB. Speech was 17.9 s of synthetic English (Windows SAPI) at 16 kHz.

### 3.1 The model alone

p50 / p90 of 20 runs per window length, after two warm-up runs. The page is not cross-origin isolated, as on
GitHub Pages, so WASM has one thread.

| Backend | Build | 0.5 s | 1.0 s | 2.0 s | Usable |
|---|---|---|---|---|---|
| **WebGPU** | **FP32** | 24 / 29 ms | 26 / 30 ms | 26 / 30 ms | **yes** |
| WASM, 1 thread | INT8 | 194 / 353 ms | 629 / 666 ms | 1242 / 1308 ms | no |
| WebGPU | INT8 | 352 / 368 ms | 347 / 474 ms | 430 / 469 ms | no |
| WASM, 1 thread | FP32 | 435 / 631 ms | 412 / 700 ms | 860 / 916 ms | no |

- On WebGPU the cost does not depend on the window length between 0.5 s and 2 s.
- A step every 100 ms that takes 25 ms keeps the graphics card busy a quarter of the time. That is on an RTX 3090.
- For comparison, the INT8 build in native ONNX Runtime (Python, 4 threads) on the same processor: 21 ms for
  0.3 s, 50 ms for 1 s, 84 ms for 2 s. The slowness above is the browser's single thread, not the model.
- WASM with threads (a cross-origin isolated page) **could not be measured**: the session did not come up within
  5 minutes in the benchmark, twice. The room's page is not isolated, so players would not get threads anyway.

Consequence in the code: without WebGPU the neural face does not download anything and says so; the v1 face
carries on.

### 3.2 Loading

| | Download and check | Session | Warm-up | Total |
|---|---|---|---|---|
| First time (404 MB from Hugging Face, this connection) | 7.1 s | 2.1 s | 0.7 s | **9.9 s** |
| Later (from OPFS) | 0.3 s | 1.4 s | 0.2 s | **2.0 s** |

Plus the runtime: `ort-wasm-simd-threaded.asyncify.wasm`, 28.7 MB (7.3 MB gzipped) and a 132 KB worker, both
downloaded only when the neural face is turned on. In the real page with two tabs drawing (dev build), the time
from the end of the download to the first model-driven frame was 12 s. The v1 face runs throughout.

### 3.3 Why 100 ms of look-ahead

The model sees sound on both sides of a frame when it is trained. At the end of a window it does not. Measured on
the speech sample (FP32, native), comparing the mouth shapes of a frame with the same frame taken from the middle
of a 2 s window (correlation, mean over the mouth channels):

| The frame is this far from the end of the window | Correlation |
|---|---|
| 0–100 ms (no look-ahead) | 0.60–0.65 |
| 100 ms | 0.92 |
| 200 ms | 0.96 |
| 300 ms | 0.96 |

Window lengths from 0.75 s to 2 s made little difference. So: 1 s window, 100 ms look-ahead.

### 3.4 The whole driver on speech

18 s of speech through the real path (worklet → worker → timeline → `FaceDriver.update`). "Mouth after voice" is
the lag at which the mouth's opening correlates best with the loudness of the sound, as the sender produces it.

| Case | Share of time the model is shown | Model run p50 / p90 | Delay the timeline reads at | Mouth after voice | `update()` on the page p50 / p99 |
|---|---|---|---|---|---|
| v1 only | 0% | – | – | 30 ms | 0.00 / 0.10 ms |
| WebGPU, hop 67 ms | 92% | 24.2 / 25.9 ms | 231 ms | 200 ms | 0.00 / 0.10 ms |
| **WebGPU, hop 100 ms (default)** | 94% | 24.4 / 25.5 ms | 265 ms | **250 ms** | 0.00 / 0.10 ms |
| WebGPU, hop 200 ms | 93% | 24.6 / 25.8 ms | 368 ms | 330 ms | 0.00 / 0.10 ms |
| WebGPU, hop 100 ms, look-ahead 200 ms | 93% | 24.9 / 26.0 ms | 363 ms | 385 ms | 0.00 / 0.10 ms |
| WASM (INT8), any hop | 0% (falls behind by seconds, v1 stays) | 313–439 ms | – | as v1 | 0.00 / 0.10 ms |

- **The page's thread pays nothing measurable**: `update()` is at the timer's resolution (0.1 ms) with and without
  the model. The budget is 1.5 ms a frame.
- **The mouth is a quarter of a second behind the voice at the sender.** The v1 face is 30 ms behind. The friend
  hears the voice after the network and the audio jitter buffer and sees the face after the pose buffer (60 ms),
  so part of this is hidden, but how much was not measured. For comparison, ITU-R BT.1359 puts the point where
  sound running ahead of the picture is noticed at about 45 ms, and where it is no longer acceptable at about 90 ms.
- The remaining 6–8% is the start of each phrase (the model does not run in silence) and the fade.
- The lag for "look-ahead 0" is not in the table: its frames are the poorly predicted ones of §3.3, and the
  cross-correlation gave 255 ms for it, which says the measure is not exact to better than about 50 ms.
- In the real page (two tabs, one sending a face to the other, the model fetched from Hugging Face), the status
  line read 23–36 ms a step and 260–280 ms behind, and once went to 539 ms for three seconds, during which the v1
  face took over and then gave back. No console errors.

### 3.5 Drawing the head

Two eyes of 2688 px each with 4× MSAA into one target (a headset-sized picture, but not WebXR), an acted face,
GPU time from timer queries. Counts are for both eyes together.

| Scene | Draw calls | Triangles | Textures | Geometries | Shader programs | Draw on the page p50 | GPU p50 / p99 |
|---|---|---|---|---|---|---|---|
| Empty | 0 | 0 | 1 | 0 | 0 | 0.10 ms | 1.37 / 3.25 ms |
| 1 × simple bust | 34 | 388 | 3 | 13 | 6 | 0.30 ms | 1.40 / 3.67 ms |
| 1 × realistic | 20 | 27,008 | 13 | 9 | 20 | 0.60 ms | 1.48 / 4.74 ms |
| 2 × simple bust | 68 | 776 | 4 | 25 | 6 | 0.50 ms | 2.11 / 5.29 ms |
| 2 × realistic | 40 | 54,016 | 24 | 17 | 20 | 0.90 ms | 2.12 / 3.40 ms |

- Against the simple bust, one realistic head costs **+0.08 ms of GPU time and +0.3 ms on the page** here. The
  empty stage already reads 1.37 ms (clearing and resolving the big target), and the p99 column moves by more than
  the differences between the rows, so these GPU times say "small on this card" and no more.
- Per eye: 13,504 triangles and 10 draw calls with the realistic head (the name and its plate included), 194 and
  17 with the bust. 9 of the 13 textures are the head's: 4 pictures and 5 morph-target textures.
- Two heads do not share textures or geometry (24 textures): each loads its own copy. The room has one friend, so
  this was left.
- In the real page's flat view, turning the realistic head on took the frame from 13 calls and 3,174 triangles to
  22 and 16,676; off again, back to 13 and 3,174 at once.

### 3.6 Both together, and memory

One realistic head drawn while the model runs on the same graphics card, 18 s:

| Case | Frame p50 / p99 / max | GPU p50 / p99 | Draw on the page p50 / p99 |
|---|---|---|---|
| v1 only | 16.7 / 16.8 / 16.9 ms | 3.30 / 6.07 ms | 0.50 / 1.20 ms |
| Neural on WebGPU | 16.7 / 16.8 / 16.9 ms | 3.23 / 6.25 ms | 0.60 / 1.30 ms |

The headless browser draws at 60 Hz, so this shows that no frame was late at 60 Hz, not how much room is left at
72 or 80 Hz.

Memory, read from outside the browser while the benchmark ran (all its processes; the graphics card's total):

| | RAM | GPU memory |
|---|---|---|
| v1 face | 522 MB | baseline |
| Neural face running | 1,080–1,170 MB (**+560 to +650 MB**) | **+640 MB** |
| While it loads | up to 1,750 MB | – |

The realistic head is 1.5 MB to download; its memory was not measured apart.

### 3.7 With both off: the gate, before and after

`pnpm test`: 2,744 tests passed before, 2,805 after (61 new). `pnpm check:perf` (headless Chromium, SwiftShader):

| Metric | Before | After | Ceiling |
|---|---|---|---|
| `bundle.indexGzipBytes` | 194,110 B | 195,529 B (+1,419 B) | 204,800 B |
| `render.calls` (peak) | 38 | 38 | 60 |
| `render.triangles` (peak) | 11,692 | 11,692 | 16,000 |
| `memory.textures` / `geometries` (peak) | 14 / 29 | 14 / 29 | 24 / 60 |
| leaks, DOM deltas, steady shader compiles, errors | 0 | 0 | 0 |
| `gl.texUploadsPerSec` | 0.49/s | 0.54/s | 3/s |
| `js.scriptMsPerFrame` | 2.04 ms | 1.72 ms | 15 ms |

The table is against `7765960`, the commit the work started from. The branch was then rebased onto `b1fea52`
(24 commits later), where the same checks pass again: 2,954 tests, `bundle.indexGzipBytes` 200,463 B (the base
itself grew; 4.3 KB are left under the ceiling), the render counts as above.

All pass. The main bundle grew by 1.4 KB gzipped: the settings entries, the two thin switching wrappers and the
receiver's fallback. ONNX Runtime, the worker, the glTF loader and the head's code are separate chunks that are
only fetched when a feature is turned on. `gl.texUploadsPerSec` moves between 0.49 and 0.76 from run to run
(see [performance-gate.md](../../agents/memory/performance-gate.md)).

## 4. Does it fit the budget?

| | Neural face | Realistic head |
|---|---|---|
| Page work ≤ 1.5 ms a frame | **yes**, not measurable | **yes** on this PC: +0.3 ms |
| GPU work < 2.0 ms | **not shown.** 25 ms of GPU work every 100 ms on an RTX 3090, sharing the card with the room. No late frame at 60 Hz here; at 72–80 Hz on the reference GPU it is unmeasured, and a 25 ms burst is twice a frame there | +0.08 ms on this card; unmeasured on the reference GPU |
| Triangles ≤ 16,000 (gate scene) | – | **no.** The gate scene has 11,692; with the head it would be about 25,000 |
| Draw calls ≤ 60 | – | yes: about 47 |
| Textures ≤ 24 | – | at the limit: 14 + 10 = 24 |
| Steam Frame standalone (Adreno 750) | no: 404 MB, and a model this size on a phone GPU beside VR | unmeasured |

The ceilings were not changed. The gate scene does not include a friend, so the gate still passes with the head
chosen; the numbers above are what it would read if it did.

## 5. Recommended defaults

- **Both stay off.** That is how they ship.
- **Realistic head: worth trying on a PC by a player who chooses it.** Its cost on a desktop card is small. Before
  it could be a default, it needs a decision on the triangle ceiling made from a measurement on the reference GPU
  in a headset, or a lighter head (the hair, brows and eyes are 5,400 of the 13,000 triangles).
- **Neural face: an experiment for a player with a strong graphics card.** It works and falls back cleanly, but it
  costs a 404 MB download, about 600 MB of RAM and as much GPU memory, a quarter of a second of lip delay, and GPU
  time taken from the room in bursts. On the simple bust it adds nothing a friend can see beyond the jaw; it only
  shows on the realistic head.
- Hop 100 ms, window 1 s, look-ahead 100 ms. A 67 ms hop gains 50 ms of lag for half again the GPU work.

## 6. What is not verified

1. Anything in a headset: frame rate, frame-time spikes from the model's GPU bursts, how the head looks at arm's
   length, whether the lip delay is noticed.
2. The reference GPU (RTX 3060 Laptop). All GPU figures are from an RTX 3090.
3. Steam Frame, and any browser other than Chromium 148 on Windows.
4. WASM with threads: the benchmark hung (§3.1).
5. How much of the 250 ms lip delay the friend actually sees after the network and the buffers.
6. The quality of the model's face on real voices. Only synthetic English speech was used, and it was judged by
   numbers and a few still pictures, not by watching someone talk. The model's jaw opening is small (at most 0.19
   of the full range on the sample; the lower lip reaches 0.59); no gain was added.
7. The head's licence rests on the statement in the TalkingHead README; the file itself carries no licence field.
8. The realistic head's memory, and the look of its morphs for all 52 shapes (a handful were looked at).
9. Long sessions: nothing ran longer than a few minutes.

## 7. Running it again

```sh
cd web
pnpm bench:avatar                                   # everything; downloads the model (404 MB) once per run
node scripts/bench-avatar.mjs --only render         # one part: environment, inference, stream, render, contention
node scripts/bench-avatar.mjs --profile <dir>       # keeps the browser's files: the second run shows the warm load
node scripts/bench-avatar.mjs --models <dir> --speech <16 kHz wav> --json out.json
```

The script's header lists the other options. It needs a Chromium that Playwright installed, or the path of one in `CHROME`.
