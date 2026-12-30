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
- **Up to 16 movable screens:** Open multiple screens at once (with the empty hovering placeholders gone), hold **grip** anywhere on a screen — or on the **handle above** — to move it (stick pushes and pulls), resize from the corner, and pull **trigger** on the handle to tilt or switch **Private / Shared**. Forwarded Moonlight screens now automatically come back after live lobby updates.
- **Moonlight & steadier mouse from your wrist:** Open the **Screens** page to switch streams and toggle mouse control (trigger/pinch clicks, grip right-clicks, stick scrolls without turning you by accident). A shaking hand no longer jiggles the cursor when aiming at a screen.
- **Voice keyboard, drag-select & dictation clipboard:** Aim at any shared screen and hold push-to-talk to dictate straight into your PC (even if another text field is open), with live captions and a mic meter below your view. Tap and **drag-select text** in VR input fields to replace just part of a line (with Undo & Clear), and grab any past dictation from the new **Clipboard** wrist tab to paste with one click.
- **Way smoother, sharper & unified UI:** Big VR framerate boost, crisp desktop text on virtual screens, a fix for Enter VR occasionally opening to a black sky on a fresh page, and a consistent look across windows, boards, captions, and scrollbars.

### 📌 Pull Off Any Panel & Rearrange the Room
- **Detachable, shareable panels:** Grab the **⠿** strip on your wrist menu or any of its pages (**Play, Screens, Room, Agent, Clipboard, Bridge, Settings**, or the status line) and drag it right into the room; your agent panel has **Keep it in the room** in its menu. Panels stay pinned across reloads, switch to **Shared** in their menu so we both see them, and new windows avoid opening behind them.
- **Move anything — grab anywhere or use one handle:** Hold **grip anywhere** on a window, board, pulled-off wrist page, or non-mouse-controlled screen to drag it directly, or point at the **handle above** a movable thing (grip moves, trigger opens its menu). Multi-part builds and games (like the bowling lane, play table, or things agents build) now share **one single handle** that moves the whole set together (scenery and loose pieces alike), while things you play with (like balls) have none. Furniture and scenery snap to the floor, turn with the stick sideways, and sync for both of us!

> **Note for you on saved games & objects:** Because grouped builds now share one move handle and play pieces have none, older saved games or objects might still show stray handles on their individual parts. You may need to tell your agent to update your saved games/objects so they don't accidentally have handles!

### 🤖 Next-Level AI Agents & Shared Personas
- **Shared Personas & multiple agents in the room:** Open **Agent ▸ Personas** on your wrist to create and edit custom agents together in VR — pick a name, **Character** (ready-made traits + your own words), instructions, model, voice, and tools (including agents and voices from another PC). Run several agents at once — even multiple instances of the same persona (like *Scout* and *Scout 2*), each with its own body, chat, panel, and place — and put them away or bring them back later.
- **Agent memory, refresh & approvals:** Agents keep their own notes (view or clear under **What they remember** in Personas), and editing a persona lets you **Refresh** outdated agents in place while keeping their memory (and optionally their conversation). Owners approve personas (and optional per-persona auto-approve) before they run, and moving another agent's puppet now asks for your OK first.
- **Rich agent windows & upgraded chat:** Agents can spawn shareable windows with formatted **Markdown**, styled **HTML** cards/reports, and **embedded video**. Agent conversation windows now render **Markdown**, open **clickable links** in reader panels right in the room, have draggable scrollbars, and include **Stop / Resume** controls.
- **A handle on every agent:** Walk up to an agent's body and a talk handle stands above it — pull **trigger** (or touch it) for its menu (conversation, call over, panel, settings), or hold **grip** to carry the agent somewhere else. Calling an agent over brings back a removed puppet while leaving its open window where you placed it.
- **"Show agent" snapshots & screen vision:** Hit **Agent ▸ Show agent** to snap what you're looking at after a 3-second countdown — snapshots now see **shared screens and videos** too, and the last 24 are saved under **Clipboard ▸ Pictures** so you can attach one or several to any message.
- **Snappier, spatial voices:** Agents jump in with a quick reaction right away, speak sentence-by-sentence as they write, and naturally get louder when you look at them and fade back when you look away.

### 🎳 Wrist Menu, Bridge Control, Instant Toys & Live Changelog
- **Seven pages on your wrist:** **Play, Screens, Room, Agent, Clipboard, Bridge, and Settings**, with your **mic** and **Talk to agent** always at the bottom and **live FPS & round-trip** back on the top status pill (tap it for bandwidth, voice-latency graphs, and join/leave history).
- **New Clipboard & Bridge tabs:** **Clipboard** holds your past voice dictations (one-click **Paste**) and saved **Show agent** pictures. **Bridge** lets you inspect status, lend your agents and voices to personas, tweak voice/language/screen settings, and check updates right from VR.
- **Minimal Bridge & shared packs:** A thinner, browser-powered **Minimal Bridge** is now ready to try — with browser-run agents/UI/speech, multi-PC tunneling, Windows Claude Code & OpenCode support, and sandboxed agent sessions by default. On the standard bridge, signed **shared packs** keep both of our tools and spoken commands in sync automatically (with in-VR approval pop-ups for any untrusted scripts).
- **Play ▸ Try without an agent & tidy room:** Instantly spawn the table & block tower, bowling lane, or interactive example window — and your friend's avatar & puppets now show only while they're actually in the room.
- **Settings, "What's new" board & loudspeaker:** Full movement & comfort controls (smooth/snap turn, teleport, vignette, blink, height, friend/announcement volume), unified scrollable standing boards left of the desk, and a loudspeaker chime whenever a live update lands!

---

**First 5 things to try when you jump in:**
1. Open **Agent ▸ Personas** on your wrist, give a persona a **Character**, and start **two agents** in the room at once.
2. Point at any **window, board, or the bowling lane** and **hold grip anywhere on it** (or on a build's single top handle) to move it — or **pull a wrist page off** and switch it to **Shared**.
3. Aim at a **shared desktop screen** and hold push-to-talk to dictate right into it — then open **Clipboard** on your wrist to paste a past dictation or re-attach a **Show agent** picture.
4. Open **Bridge** on your wrist to lend an agent or voice to personas, or try pairing the new **Minimal Bridge**.
5. Walk up to an agent and pull the **trigger** on the handle above it for its chat (with Markdown, clickable links, and **Stop / Resume**), or **hold grip** to carry it somewhere else.

*(Quick heads-up: update your lobby bridge — or try the new Minimal Bridge — before jumping in so Personas, Bridge settings, shared packs, and multi-picture snapshots all light up!)*`;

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
