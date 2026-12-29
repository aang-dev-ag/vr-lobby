/**
 * The "New VR features summary" board, standing beside the What's new board and rendered through
 * the reusable `MarkdownBoard` component. Loaded lazily from `deferredBoard.ts`.
 */
import { MarkdownBoard } from '../ui/markdownBoard.ts';
import type { Measure } from '../ui/text.ts';
import { SUMMARY_BOARD_POSITION, SUMMARY_BOARD_WIDTH_M, SUMMARY_BOARD_YAW_RAD } from './summaryBounds.ts';

export const SUMMARY_TITLE = 'New VR features summary';

export const SUMMARY_MARKDOWN = `# New VR features summary

### 🖥️ Full Multi-Screen VR Workspace + Voice Typing
- **Up to 16 movable screens:** Open multiple screens at once, drag them by the **bottom bar**, push/pull depth with the stick, resize from the corner, and tilt them with **▲ / ▼** (and toggle **Private / Shared** per screen).
- **Moonlight & mouse from your wrist:** Open **Screen & mouse ▸** on your wrist menu to switch streams and toggle mouse control (trigger/pinch clicks, grip right-clicks, stick scrolls).
- **Voice keyboard:** Aim at any shared screen and hold push-to-talk to dictate straight into your PC, with live captions and a mic meter floating neatly below your view.
- **Way smoother & sharper:** Big VR framerate boost plus crisp, readable desktop text on virtual screens.

### 📌 Pull Off Any Panel & Rearrange the Room
- **Detachable, shareable panels:** Grab the strip on your wrist menu, any drawer (Settings, Diagnostics, Screens, Try things), or your agent panel and drag it right into the room. It stays pinned across reloads, and hitting **Private → Shared** on any panel or window lets us both see it.
- **Move & spin room objects together:** Point at the game table, the What's New board, or anything an agent builds — grab the handle above it, move it anywhere (snaps to the floor), and push the stick sideways to rotate. It syncs for both of us!

### 🤖 Next-Level AI Agents
- **Rich VR agent windows:** Agents can now spawn interactive windows right in the room with formatted **Markdown**, styled **HTML** cards/reports, and **embedded video** — all shareable between us.
- **Agent chat bubbles:** Walk up to an agent's body and tap the talk icon above them to pop open their anchored chat bubble with history and expandable thoughts/logs.
- **"Show agent" vision button:** Hit **Show agent** on your wrist menu, look at anything during the 3-second countdown, and your next voice message sends that view straight to the agent.
- **Snappier, spatial voices:** Agents jump in with a quick reaction right away, speak sentence-by-sentence as they write, and naturally get louder when you look at them and fade back when you look away.

### 🎳 Instant Toys, Wrist Drawers & Live Changelog
- **Try things (wrist menu):** Instantly spawn a table with a ball & block tower, a bowling lane, or an interactive example window to play with.
- **Settings ▸ & Diagnostics ▸ (wrist menu):** Full movement & comfort controls (smooth/snap turn, teleport, vignette, blink, height, friend/announcement volume) plus live FPS, bandwidth, voice-latency graphs, and join/leave history.
- **In-room "What's new" board & loudspeaker:** Walk up to the new board standing left of the desk to see the latest updates — and listen for the loudspeaker chime whenever a live update lands!

---

**First 5 things to try when you jump in:**
1. Hit **Try things** on your wrist and spawn the **bowling lane** or **example window**.
2. **Pull your wrist menu off** into mid-air, hit **Shared** on its bar, and show it to me.
3. Point at the **game table** or **What's new board**, grab the top handle, and move/rotate it with the stick.
4. Aim at a **shared desktop screen** and hold push-to-talk to dictate right into it — and check out how sharp the text looks now!
5. Walk up to an agent, tap the **icon above its head** to open its chat, or hit **Show agent** on your wrist to show it what you're looking at.

*(Quick heads-up: update your lobby bridge before jumping in so all the new agent windows, vision snapshots, and streaming voices light up!)*`;

export function createSummaryBoard(measure?: Measure): MarkdownBoard {
  return new MarkdownBoard({
    name: 'summary-board',
    title: SUMMARY_TITLE,
    markdown: SUMMARY_MARKDOWN,
    position: SUMMARY_BOARD_POSITION,
    yaw: SUMMARY_BOARD_YAW_RAD,
    widthM: SUMMARY_BOARD_WIDTH_M,
    ...(measure ? { measure } : {}),
  });
}
