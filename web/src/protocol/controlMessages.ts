/**
 * What the two pages tell each other once they are connected, over the `control` channel (protocol/README.md §2).
 * A build drops a message whose `type` it does not know, so a new one needs no new version.
 */
import * as z from 'zod/mini';
import { panelEditMessage, panelInputMessage } from './panel.ts';
import { matching, maybe, oneOfParts, peerId, platform, screenId, textUpTo, vec3, wholeWithin, within } from './parts.ts';
import { ice, sdp } from './signalingMessages.ts';

// --- The players and their room.

const peerInfo = z.object({
  type: z.literal('peer_info'),
  peer_id: z.number(),
  display_name: z.string(),
  platform,
  seat_index: maybe(z.number()),
  /** The highest protocol version the sender speaks: `hello.version` again, for a page that missed it. */
  version: maybe(z.number()),
  /** The sender can take the sound of a shared screen (`screens[].sound_mid`). */
  screen_sound: maybe(z.boolean()),
  /** The sender takes the data channel `files` (fileShare/). */
  files: maybe(z.boolean()),
  /** The sender takes `chat_trace` and `chat_older` (agents/chat/sharedChats.ts). */
  chat_trace: maybe(z.boolean()),
});

/** Deprecated: there is one seating, 'co-watch'. Kept for peers built before that. */
const layoutChange = z.object({ type: z.literal('layout_change'), layout: z.enum(['co-watch', 'conversational']) });

/** The lobby's background changed; receivers ignore ids they do not know. */
const backdropChange = z.object({ type: z.literal('backdrop_change'), backdrop: matching(/^[a-z0-9-]{1,32}$/) });

/**
 * The fireworks show in the sky, for both: started (`on`, and how far into it the sender is) or ended.
 * A build without it drops the message.
 */
const fireworks = z.object({ type: z.literal('fireworks'), on: z.boolean(), at_ms: within(0, 3_600_000) });

/** A room tool was switched on or off from the tools menu, by `peer_id`; applies to both players. */
const roomTool = z.object({ type: z.literal('room_tool'), peer_id: peerId, tool: z.enum(['game_table']), on: z.boolean() });

/** Entries in one `placement` message. */
export const PLACEMENT_MAX_ITEMS = 32;
export const PLACEMENT_KEY_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/;

const placementItem = z.object({
  /** Which thing: `desk`, `board`, `world:<entity id>`. Unknown ones are kept. */
  key: matching(PLACEMENT_KEY_PATTERN),
  /** When it was put there, ms since 1970: of two entries the later counts. */
  at: z.int().check(z.gte(0)),
  /** The point it stands on, in the room; null: back where it was built. */
  pos: z.nullable(vec3(1000)),
  /** Radians about the vertical: its facing, or for a `world:` key how far it was turned. */
  yaw: within(-1000, 1000),
  /** `world:` only: where it stood when it was made. */
  from: maybe(vec3(1000)),
});
export type PlacementItem = z.infer<typeof placementItem>;

/**
 * Where things in the room were put (place/placements.ts). Sent as one is moved, and all of them when the
 * channel opens. A build without it drops the message.
 */
const placement = z.object({ type: z.literal('placement'), peer_id: peerId, items: z.array(placementItem).check(z.maxLength(PLACEMENT_MAX_ITEMS)) });

// --- Shared screens, their sound and the voice.

/** Screens one player can share at once (`screens`, version 2). */
export const MAX_SHARED_SCREENS = 16;
/** The most a claim's count is taken to be. */
export const MAX_PC_SOUND_AT = 1e12;
/** A build's name is no longer than this. */
export const MAX_BUILD_CHARS = 64;

/** Where a screen stands in the room. */
const standing = {
  /** Centre of the picture, in the room, metres. */
  pos: vec3(100),
  /** Radians: turned about the vertical, then tilted (positive: the face looks down). */
  yaw: within(-100, 100),
  pitch: within(-100, 100),
  /** Width of the picture in metres; the height follows the picture's shape. */
  size: within(0.2, 10),
};
const placementOfScreen = z.object(standing);
export type Placement = z.infer<typeof placementOfScreen>;

const mid = textUpTo(16);
const screen = z.object({
  id: screenId,
  /** The `mid` of the media section that carries its video. */
  mid,
  label: textUpTo(128),
  width: within(0, 16384),
  height: within(0, 16384),
  ...standing,
  /** A panel its receiver may press and type in (`panel_input`). Older builds ignore it and only look. */
  usable: maybe(z.boolean()),
  /** It turns to whoever looks at it, each from where they stand. Older builds ignore it and show it turned as `yaw` and `pitch` say. */
  turns: maybe(z.boolean()),
  /**
   * The `mid` of the audio section with the screen's sound. Sent only to a receiver that said `screen_sound`
   * in `peer_info`: a build without it would take the section for the voice.
   */
  sound_mid: maybe(mid),
  /**
   * With `sound_mid`: true when the sound is another computer's; false when it is a capture of the sender's PC,
   * which holds what its lobby plays. A build without it neither sends nor reads this, and its sound is taken
   * for its PC's.
   */
  sound_clean: maybe(z.boolean()),
});
export type WireScreen = z.infer<typeof screen>;

/** What a page says of its PC's sound, in every `screens` message (audio/pcSound.ts). */
const claim = {
  /** It shares a screen of its PC with sound. */
  want: z.boolean(),
  /** When its player last chose to be the one heard: a count both pages carry forward, not a time. */
  at: wholeWithin(0, MAX_PC_SOUND_AT),
  /** Which build the page is, for telling why something is not heard. Absent from a build that does not say. */
  build: maybe(textUpTo(MAX_BUILD_CHARS)),
  /** The receiver's PC sound arrives at this page and has sounded in the last seconds. Absent likewise. */
  heard: maybe(z.boolean()),
  /**
   * The sound it shares of its PC has nothing of the lobby in it. When both pages say so, both PCs are heard at
   * once. A build without it says nothing, and only one PC is heard at a time with it.
   */
  clean: maybe(z.boolean()),
};
const pcSoundClaim = z.object(claim);
export type PcSoundClaim = z.infer<typeof pcSoundClaim>;
export const isPcSoundClaim = (value: unknown): value is PcSoundClaim => pcSoundClaim.safeParse(value).success;

/** Every screen the sender shares, and where each stands (version 2; it replaces `screen_state`). */
const screens = z.object({
  type: z.literal('screens'),
  peer_id: peerId,
  screens: z.array(screen).check(z.maxLength(MAX_SHARED_SCREENS)),
  /**
   * Whether the sender shares its PC's sound, and when its player last chose to be the one heard: one PC's
   * sound is in the room at a time (audio/pcSound.ts). A build without it neither sends nor reads this.
   * `ask`: the sender does not know the receiver's, which answers with its own list.
   */
  pc_sound: maybe(z.object({ ...claim, ask: maybe(z.boolean()) })),
});

const screenState = z.object({ type: z.literal('screen_state'), peer_id: z.number(), sharing: z.boolean(), width: z.number(), height: z.number(), label: maybe(z.string()) });

/** The most shared-screen video the sender wants to receive; sent again while a share runs. */
const screenLimits = z.object({ type: z.literal('screen_limits'), peer_id: peerId, max_pixels: wholeWithin(64_000, 16_000_000), max_fps: wholeWithin(1, 120) });

const voiceState = z.object({ type: z.literal('voice_state'), peer_id: z.number(), muted: z.boolean(), handoff_reason: maybe(z.string()), game_name: maybe(z.string()) });

const pointer = z.object({
  type: z.literal('pointer'),
  peer_id: z.number(),
  visible: z.boolean(),
  u: z.number(),
  v: z.number(),
  screen_owner_peer_id: z.number(),
  /** Which of that player's screens (version 2). */
  screen_id: maybe(screenId),
});

const rtcSignal = z.object({ type: z.literal('rtc_signal'), signal: z.discriminatedUnion('type', [sdp, ice]) });

// --- The game shelf.

export const GAME_LIBRARY_MAX_GAMES = 200;
export const GAME_NAME_MAX_LENGTH = 128;
export const GAME_ART_MAX_B64_LENGTH = 40_000;

/** Steam's, or 2147483648 and up for a program the player added by hand. */
const appId = wholeWithin(1, 0xffffffff);

/** The sender's installed games (replaces any earlier list; empty = shelf cleared). */
const gameLibrary = z.object({
  type: z.literal('game_library'),
  peer_id: peerId,
  games: z.array(z.object({ app_id: appId, name: textUpTo(GAME_NAME_MAX_LENGTH) })).check(z.maxLength(GAME_LIBRARY_MAX_GAMES)),
});

/** Small JPEG cover for one game, so a player who does not have it still sees its label. */
const gameArt = z.object({ type: z.literal('game_art'), app_id: appId, jpeg_b64: textUpTo(GAME_ART_MAX_B64_LENGTH).check(z.regex(/^[A-Za-z0-9+/]+={0,2}$/)) });

/** A game cartridge was picked up, put back on its rack, or pushed into the console. */
const cartridge = z.object({
  type: z.literal('cartridge'),
  /** Who did it. */
  peer_id: peerId,
  /** Whose library the cartridge belongs to. */
  owner_peer_id: peerId,
  app_id: appId,
  state: z.enum(['shelf', 'held', 'console']),
  hand: maybe(z.enum(['left', 'right'])),
  /** With state 'console': true when just pushed in (start the launch), false when only re-syncing. */
  launch: maybe(z.boolean()),
});

// --- A conversation window shown to the other player.

export const CHAT_WINDOW_MAX_LINES = 40;
export const CHAT_WINDOW_MAX_TEXT = 4000;
export const CHAT_WINDOW_MAX_NAME = 80;
/** Of all the lines of one message together. */
export const CHAT_WINDOW_MAX_CHARS = 24_000;
export const CHAT_WINDOW_KEY = /^(c\d{1,9})?$/;
/** The least and the most a window can be sized to: its width in letters' heights, and its rows of text. */
export const CHAT_WINDOW_COLS = [16, 48] as const;
export const CHAT_WINDOW_ROWS = [6, 30] as const;
export const CHAT_WINDOW_MAX_UP = 100_000;

const scrolledUp = within(0, CHAT_WINDOW_MAX_UP);

/** One thing said in a shared conversation window: by an agent or by its owner, in `who`'s name. */
const chatLine = z.object({
  agent: z.boolean(),
  who: textUpTo(CHAT_WINDOW_MAX_NAME),
  text: textUpTo(CHAT_WINDOW_MAX_TEXT),
  /** Rises with every line of its owner's conversations: puts lines that arrive in several messages in order. */
  id: maybe(z.int().check(z.gte(0))),
  at_ms: maybe(z.int().check(z.gte(0))),
  speaker: maybe(z.enum(['owner', 'friend', 'agent', 'rules', 'event'])),
  past: maybe(z.boolean()),
});
export type ChatWindowLine = z.infer<typeof chatLine>;

/** What a puppet can be called (`WORLD_ID_PATTERN` in world/wire/limits.ts). */
const PUPPET_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const chatKey = matching(CHAT_WINDOW_KEY);

/**
 * A conversation window that its owner chose to show to the others: where it stands and, when they changed, its
 * lines.
 */
const chatShown = z.object({
  type: z.literal('chat_window'),
  /** Whose window it is. */
  peer_id: peerId,
  key: chatKey,
  open: z.literal(true),
  title: textUpTo(CHAT_WINDOW_MAX_NAME),
  /** In the room's frame, metres; `yaw` in radians about the vertical. */
  pos: vec3(1000),
  yaw: within(-1000, 1000),
  /** Oldest first; left out when only the place changed. Without `older` they are the newest there are. */
  lines: maybe(
    z.array(chatLine).check(
      z.maxLength(CHAT_WINDOW_MAX_LINES),
      z.refine((lines) => lines.reduce((chars, { text }) => chars + text.length, 0) <= CHAT_WINDOW_MAX_CHARS),
    ),
  ),
  /** `lines` are from further back, sent because the window was scrolled towards them: they join those the receiver has. */
  older: maybe(z.boolean()),
  /** How wide it is, in letters' heights of text, and how many rows of text it shows. */
  size: maybe(z.tuple([wholeWithin(...CHAT_WINDOW_COLS), wholeWithin(...CHAT_WINDOW_ROWS)])),
  /** How many rows it is scrolled up from its newest line. */
  up: maybe(scrolledUp),
  /** Live agent status & current activity shown in the subtitle. */
  status: maybe(textUpTo(120)),
  /** Whether the owner enabled shared scrolling on this window (off by default). */
  shared_scroll: maybe(z.boolean()),
  /**
   * The sender's puppet whose head it hangs over: it goes with that and turns to each viewer. Older builds ignore it
   * and show it at `pos`, turned by `yaw`.
   */
  over: maybe(matching(PUPPET_ID)),
});
/** It is taken away. */
const chatGone = z.object({ type: z.literal('chat_window'), peer_id: peerId, key: chatKey, open: z.literal(false) });
const chatWindow = z.discriminatedUnion('open', [chatShown, chatGone]);

/** Someone (`peer_id`) scrolled a shared conversation window that is `owner`'s: its owner scrolls theirs to match. */
const chatScroll = z.object({ type: z.literal('chat_scroll'), peer_id: peerId, owner: peerId, key: chatKey, up: scrolledUp });

/** A piece of an agent's thoughts, tool calls or notes streamed for a shared conversation window. */
const tracePiece = z.object({
  seq: z.int(),
  at_ms: z.int().check(z.gte(0)),
  kind: z.enum(['thought', 'tool', 'note', 'error']),
  text: textUpTo(CHAT_WINDOW_MAX_TEXT),
  append: maybe(z.boolean()),
});
const chatTrace = z.object({
  type: z.literal('chat_trace'),
  peer_id: peerId,
  key: chatKey,
  reset: maybe(z.boolean()),
  pieces: z.array(tracePiece).check(
    z.maxLength(CHAT_WINDOW_MAX_LINES),
    z.refine((pieces) => pieces.reduce((chars, { text }) => chars + text.length, 0) <= CHAT_WINDOW_MAX_CHARS),
  ),
});

/** A reader scrolling independently asks the window's owner for older lines before `before`. */
const chatOlder = z.object({
  type: z.literal('chat_older'),
  peer_id: peerId,
  owner: peerId,
  key: chatKey,
  before: z.int().check(z.gte(0)),
});

// --- Talk of other parts of the page, in pieces. Each has a version of its own.

/** One chunk of the two pages' talk about personas (persona/peer.ts, docs/PERSONAS.md §5). */
export const PERSONA_CHUNK_CHARS = 32 * 1024;
/** What may wait on the control channel while something large goes over it in pieces (persona/paced.ts). */
export const CONTROL_LOW_WATER_BYTES = 24 * 1024;

const chunk = { id: z.int(), part: z.int().check(z.gte(0)), parts: z.int().check(z.gte(1)), data: textUpTo(PERSONA_CHUNK_CHARS) };

/** A build without personas drops it. */
const persona = z.object({ type: z.literal('persona'), ...chunk }).check(oneOfParts);
/** A chunk of the comparison of the two pages' kept things (sync/session.ts). Older builds drop it. */
const sync = z.object({ type: z.literal('sync'), ...chunk }).check(oneOfParts);
/** A chunk of the two pages' talk about plugins (plugins/messages.ts). Older builds drop it. */
const plugin = z.object({ type: z.literal('plugin'), ...chunk }).check(oneOfParts);

// --- All of them.

/** By the names they have in protocol/schema.json. A message that is not here is not sent and not taken. */
export const CONTROL_SCHEMAS = {
  ControlPeerInfo: peerInfo,
  ControlLayoutChange: layoutChange,
  ControlBackdropChange: backdropChange,
  ControlFireworks: fireworks,
  ControlScreenLimits: screenLimits,
  ControlScreenState: screenState,
  ControlScreens: screens,
  ControlVoiceState: voiceState,
  ControlPointer: pointer,
  ControlPanelInput: panelInputMessage,
  ControlPanelEdit: panelEditMessage,
  ControlRtcSignal: rtcSignal,
  ControlGameLibrary: gameLibrary,
  ControlGameArt: gameArt,
  ControlCartridge: cartridge,
  ControlRoomTool: roomTool,
  ControlPlacement: placement,
  ControlChatWindow: chatWindow,
  ControlChatScroll: chatScroll,
  ControlChatTrace: chatTrace,
  ControlChatOlder: chatOlder,
  ControlPersona: persona,
  ControlSync: sync,
  ControlPlugin: plugin,
};

const controlMessage = z.discriminatedUnion('type', [
  peerInfo, layoutChange, backdropChange, fireworks, screenLimits, screenState, screens, voiceState, pointer, panelInputMessage, panelEditMessage,
  rtcSignal, gameLibrary, gameArt, cartridge, roomTool, placement, chatWindow, chatScroll, chatTrace, chatOlder, persona, sync, plugin,
]);
export type ControlMessage = z.infer<typeof controlMessage>;
/** The one of that `type`. */
export type ControlOf<T extends ControlMessage['type']> = Extract<ControlMessage, { type: T }>;

export const isControlMessage = (value: unknown): value is ControlMessage => controlMessage.safeParse(value).success;
