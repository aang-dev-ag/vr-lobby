/**
 * The "New VR features summary" board, standing beside the What's new board: a `StandingBoard` with a
 * Markdown document on it. Loaded lazily from `deferredBoard.ts`.
 */
import { Markdown } from '../ui/elements.ts';
import { StandingBoard } from '../ui/standingBoard.ts';
import type { Measure } from '../ui/text.ts';
import { SUMMARY_BOARD_POSITION, SUMMARY_BOARD_YAW_RAD } from './boardBounds.ts';

export const SUMMARY_TITLE = 'New VR features summary';

export const SUMMARY_MARKDOWN = `### 🖥️ Full Multi-Screen VR Workspace + Voice Typing
- **Up to 16 movable screens:** Open multiple screens at once, hold **grip** on the **handle above** to move them (the stick pushes and pulls), resize from the corner, and pull the **trigger** on the handle to tilt them or switch **Private / Shared**.
- **Moonlight & mouse from your wrist:** Open the **Screens** page of your wrist menu to switch streams and toggle mouse control (trigger/pinch clicks, grip right-clicks, stick scrolls).
- **Voice keyboard:** Aim at any shared screen and hold push-to-talk to dictate straight into your PC, with live captions and a mic meter floating neatly below your view.
- **Way smoother & sharper:** Big VR framerate boost plus crisp, readable desktop text on virtual screens.

### 📌 Pull Off Any Panel & Rearrange the Room
- **Detachable, shareable panels:** Grab the **⠿** strip on your wrist menu or on any of its pages (Play, Screens, Room, Agent, Settings, the status line) and drag it right into the room; your agent panel has **Keep it in the room** in its menu. It stays pinned across reloads, and switching any panel or window to **Shared** in its menu lets us both see it.
- **One handle for everything you can move:** Point at a screen, window, board, the game table, or scenery an agent builds (not things you play with) — hold grip on the handle above it to move it, and pull the trigger on it for its menu. Furniture and scenery snap to the floor, turn with the stick sideways, and sync for both of us!

### 🤖 Next-Level AI Agents
- **Rich VR agent windows:** Agents can now spawn interactive windows right in the room with formatted **Markdown**, styled **HTML** cards/reports, and **embedded video** — all shareable between us.
- **A handle on every agent:** Walk up to an agent's body and a talk handle stands above it. Trigger it (or touch it) for its menu: open the conversation, call it over, its panel. Hold grip on it to carry the agent somewhere else.
- **"Show agent" vision button:** Hit **Show agent** on the Agent page of your wrist menu, look at anything during the 3-second countdown, and your next voice message sends that view straight to the agent.
- **Snappier, spatial voices:** Agents jump in with a quick reaction right away, speak sentence-by-sentence as they write, and naturally get louder when you look at them and fade back when you look away.

### 🎳 A Tidy Wrist Menu, Instant Toys & Live Changelog
- **Five pages on your wrist:** Play, Screens, Room, Agent and Settings, with your **mic** and **Talk to agent** always at the bottom and a status line at the top.
- **Play ▸ Try without an agent:** Instantly spawn a table with a ball & block tower, a bowling lane, or an interactive example window to play with.
- **Settings & the status line (wrist menu):** Full movement & comfort controls (smooth/snap turn, teleport, vignette, blink, height, friend/announcement volume) plus live FPS, bandwidth, voice-latency graphs, and join/leave history.
- **In-room "What's new" board & loudspeaker:** Walk up to the new board standing left of the desk to see the latest updates — and listen for the loudspeaker chime whenever a live update lands!

---

**First 5 things to try when you jump in:**
1. Open **Play** on your wrist and spawn the **bowling lane** or **example window**.
2. **Pull your wrist menu off** into mid-air, pull the **trigger** on its handle, switch it to **Shared**, and show it to me.
3. Point at the **game table** or **What's new board**, hold grip on the top handle, and move/rotate it with the stick.
4. Aim at a **shared desktop screen** and hold push-to-talk to dictate right into it — and check out how sharp the text looks now!
5. Walk up to an agent, tap the **icon above its head** to open its chat, or hit **Agent ▸ Show agent** on your wrist to show it what you're looking at.

*(Quick heads-up: update your lobby bridge before jumping in so all the new agent windows, vision snapshots, and streaming voices light up!)*`;

export function createSummaryBoard(measure?: Measure): StandingBoard {
  const board = new StandingBoard({
    name: 'summary-board',
    title: SUMMARY_TITLE,
    position: SUMMARY_BOARD_POSITION,
    yaw: SUMMARY_BOARD_YAW_RAD,
    ...(measure ? { measure } : {}),
  });
  board.show([Markdown(SUMMARY_MARKDOWN)]);
  return board;
}
