import { isPanelMessage, type PanelMessage } from './panel.ts';
import { ARKIT52_COUNT } from './arkit52.ts';

export const PROTOCOL_VERSION = 2;
/** Screens one player can share at once (`screens`, version 2). */
export const MAX_SHARED_SCREENS = 16;
export const SIGNALING_PORT = 100;
export const SIGNALING_MAX_FRAME_BYTES = 1_048_576;

export const AVATAR_MAGIC_VER = 0xa1;
export const AVATAR_HEADER_BYTES = 3;
export const AVATAR_POSE_BYTES = 19;
export const AVATAR_FACE_BYTES = ARKIT52_COUNT;
export const AVATAR_POSE_PACKET_BYTES = AVATAR_HEADER_BYTES + AVATAR_POSE_BYTES; // 22
export const AVATAR_POSE_FACE_PACKET_BYTES = AVATAR_POSE_PACKET_BYTES + AVATAR_FACE_BYTES; // 74

export const AVATAR_FLAG_HAS_FACE = 0x01;
export const AVATAR_FLAG_HAS_EYE_GAZE = 0x02;
export const AVATAR_FLAG_SPEAKING = 0x04;
export const AVATAR_FLAG_HAS_HANDS = 0x08;

/** WebXR hand skeleton: wrist + 24 finger joints, in XRHand iteration order. */
export const HAND_JOINT_COUNT = 25;
export const HAND_FINGER_JOINT_COUNT = HAND_JOINT_COUNT - 1;
export const HAND_WRIST_BYTES = 10;
export const HAND_JOINTS_BYTES = HAND_FINGER_JOINT_COUNT * 3; // 72
/** Finger joint offsets are int8 in units of 2 mm, expressed in the wrist's local frame. */
export const HAND_JOINT_UNIT_MM = 2;

export const HANDS_FLAG_LEFT = 0x01;
export const HANDS_FLAG_RIGHT = 0x02;
export const HANDS_FLAG_LEFT_JOINTS = 0x04;
export const HANDS_FLAG_RIGHT_JOINTS = 0x08;

export const BLINK_FLAG_LEFT = 0x01;
export const BLINK_FLAG_RIGHT = 0x02;

export const EYE_GAZE_MAX_DEG = 60;
const INV_SQRT2 = Math.SQRT1_2;
const SMALLEST_THREE_MAX_Q = 1023;

export type Platform = 'web' | 'steam-frame';
/** Deprecated: there is one seating, 'co-watch'. Kept for peers built before that (`layout_change`). */
export type LobbyLayout = 'co-watch' | 'conversational';
export type QuatTuple = [x: number, y: number, z: number, w: number];
export type Vec3Tuple = [x: number, y: number, z: number];

export interface WireHand {
  /** Seat-relative wrist (or controller grip) position in millimetres. */
  wristPosMm: Vec3Tuple;
  /** Seat-relative wrist orientation. */
  wristRotQuat: QuatTuple;
  /** 24 finger joints × (x, y, z) int8 offsets from the wrist; absent for controller-only hands. */
  joints?: Int8Array;
}

export interface WireHands {
  left?: WireHand;
  right?: WireHand;
}


export interface AvatarPacket {
  peerId: number;
  flags: number;
  seq: number;
  mediaTsMs: number;
  deltaPosMm: Vec3Tuple;
  deltaRotQuat: QuatTuple;
  eyeGaze: [yaw: number, pitch: number];
  blinkFlags: number;
  arkit52?: Uint8Array;
  hands?: WireHands;
}

export type SignalingMessage =
  | {
      type: 'hello';
      version: number;
      peer_id: number;
      display_name: string;
      platform: Platform;
    }
  | {
      type: 'ice_servers';
      iceServers: RTCIceServer[];
    }
  | {
      type: 'sdp';
      sdp_type: 'offer' | 'answer';
      sdp: string;
    }
  | {
      type: 'ice';
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
    }
  | {
      type: 'bye';
      reason?: string;
    };

/** Where a screen stands in the room. */
export interface Placement {
  /** Centre of the picture, in the room, metres. */
  pos: Vec3Tuple;
  /** Radians: turned about the vertical, then tilted (positive: the face looks down). */
  yaw: number;
  pitch: number;
  /** Width of the picture in metres; the height follows the picture's shape. */
  size: number;
}

export interface WireScreen extends Placement {
  id: string;
  /** The `mid` of the media section that carries its video. */
  mid: string;
  label: string;
  width: number;
  height: number;
  /** A panel its receiver may press and type in (`panel_input`). Older builds ignore it and only look. */
  usable?: boolean;
  /**
   * The `mid` of the audio section with the screen's sound. Sent only to a receiver that said `screen_sound`
   * in `peer_info`: a build without it would take the section for the voice.
   */
  sound_mid?: string;
  /**
   * With `sound_mid`: true when the sound is another computer's; false when it is a capture of the sender's PC,
   * which holds what its lobby plays. A build without it neither sends nor reads this, and its sound is taken
   * for its PC's.
   */
  sound_clean?: boolean;
}

/** What a page says of its PC's sound, in every `screens` message (audio/pcSound.ts). */
export interface PcSoundClaim {
  /** It shares a screen of its PC with sound. */
  want: boolean;
  /** When its player last chose to be the one heard: a count both pages carry forward, not a time. */
  at: number;
  /** Which build the page is, for telling why something is not heard. Absent from a build that does not say. */
  build?: string;
  /** The receiver's PC sound arrives at this page and has sounded in the last seconds. Absent likewise. */
  heard?: boolean;
  /**
   * The sound it shares of its PC has nothing of the lobby in it. When both pages say so, both PCs are heard at
   * once. A build without it says nothing, and only one PC is heard at a time with it.
   */
  clean?: boolean;
}

/** The most a claim's count is taken to be. */
export const MAX_PC_SOUND_AT = 1e12;

/** A build's name is no longer than this. */
export const MAX_BUILD_CHARS = 64;

export function isPcSoundClaim(value: unknown): value is PcSoundClaim {
  const claim = value as PcSoundClaim | null;
  if (typeof claim !== 'object' || claim === null) return false;
  const said = (claim.build === undefined || (typeof claim.build === 'string' && claim.build.length <= MAX_BUILD_CHARS)) && ['undefined', 'boolean'].includes(typeof claim.heard);
  if (!['undefined', 'boolean'].includes(typeof claim.clean)) return false;
  return said && typeof claim.want === 'boolean' && Number.isInteger(claim.at) && claim.at >= 0 && claim.at <= MAX_PC_SOUND_AT;
}

/** One chunk of the two pages' talk about personas (persona/peer.ts, docs/PERSONAS.md §5). */
export const PERSONA_CHUNK_CHARS = 32 * 1024;
/** What may wait on the control channel while something large goes over it in pieces (persona/paced.ts). */
export const CONTROL_LOW_WATER_BYTES = 24 * 1024;

export type ControlMessage =
  | {
      /** A chunk of the comparison of the two pages' kept things (sync/session.ts). Older builds drop it. */
      type: 'sync';
      id: number;
      part: number;
      parts: number;
      data: string;
    }
  | {
      /** A build without personas drops it. */
      type: 'persona';
      id: number;
      part: number;
      parts: number;
      data: string;
    }
  | {
      type: 'peer_info';
      peer_id: number;
      display_name: string;
      platform: Platform;
      seat_index?: number;
      /** The highest protocol version the sender speaks: `hello.version` again, for a page that missed it. */
      version?: number;
      /** The sender can take the sound of a shared screen (`screens[].sound_mid`). */
      screen_sound?: boolean;
    }
  | {
      type: 'layout_change';
      layout: LobbyLayout;
    }
  | {
      /** The lobby's background changed; receivers ignore ids they do not know. */
      type: 'backdrop_change';
      backdrop: string;
    }
  | {
      /**
       * The fireworks show in the sky, for both: started (`on`, and how far into it the sender is) or ended.
       * A build without it drops the message.
       */
      type: 'fireworks';
      on: boolean;
      at_ms: number;
    }
  | {
      type: 'screen_state';
      peer_id: number;
      sharing: boolean;
      width: number;
      height: number;
      label?: string;
    }
  | {
      /** The most shared-screen video the sender wants to receive; sent again while a share runs. */
      type: 'screen_limits';
      peer_id: number;
      max_pixels: number;
      max_fps: number;
    }
  | {
      type: 'voice_state';
      peer_id: number;
      muted: boolean;
      handoff_reason?: string;
      game_name?: string;
    }
  | {
      type: 'pointer';
      peer_id: number;
      visible: boolean;
      u: number;
      v: number;
      screen_owner_peer_id: number;
      /** Which of that player's screens (version 2). */
      screen_id?: string;
    }
  | {
      /** Every screen the sender shares, and where each stands (version 2; it replaces `screen_state`). */
      type: 'screens';
      peer_id: number;
      screens: WireScreen[];
      /**
       * Whether the sender shares its PC's sound, and when its player last chose to be the one heard: one PC's
       * sound is in the room at a time (audio/pcSound.ts). A build without it neither sends nor reads this.
       */
      pc_sound?: PcSoundClaim & {
        /** The sender does not know the receiver's: it answers with its own list. */
        ask?: boolean;
      };
    }
  | PanelMessage
  | {
      type: 'rtc_signal';
      signal: Extract<SignalingMessage, { type: 'sdp' | 'ice' }>;
    }
  | {
      /** The sender's installed games (replaces any earlier list; empty = shelf cleared). */
      type: 'game_library';
      peer_id: number;
      games: Array<{ app_id: number; name: string }>;
    }
  | {
      /** Small JPEG cover for one game, so a player who does not have it still sees its label. */
      type: 'game_art';
      app_id: number;
      jpeg_b64: string;
    }
  | {
      /**
       * Where things in the room were put (place/placements.ts). Sent as one is moved, and all of them when the
       * channel opens. A build without it drops the message.
       */
      type: 'placement';
      peer_id: number;
      items: PlacementItem[];
    }
  | {
      /** A game cartridge was picked up, put back on its rack, or pushed into the console. */
      type: 'cartridge';
      /** Who did it. */
      peer_id: number;
      /** Whose library the cartridge belongs to. */
      owner_peer_id: number;
      app_id: number;
      state: 'shelf' | 'held' | 'console';
      hand?: 'left' | 'right';
      /** With state 'console': true when just pushed in (start the launch), false when only re-syncing. */
      launch?: boolean;
    }
  | {
      /** A room tool was switched on or off from the tools menu; applies to both players. */
      type: 'room_tool';
      /** Who switched it. */
      peer_id: number;
      tool: 'game_table';
      on: boolean;
    }
  | {
      /**
       * A conversation window that its owner chose to show to the others: where it stands and, when they changed, its
       * lines. `open: false` takes it away. Nothing of a conversation is sent unless its owner switched this on.
       */
      type: 'chat_window';
      /** Whose window it is. */
      peer_id: number;
      key: string;
      open: boolean;
      title?: string;
      /** In the room's frame, metres; `yaw` in radians about the vertical. */
      pos?: [number, number, number];
      yaw?: number;
      /** Oldest first; left out when only the place changed. Without `older` they are the newest there are. */
      lines?: ChatWindowLine[];
      /** `lines` are from further back, sent because the window was scrolled towards them: they join those the receiver has. */
      older?: boolean;
      /** How wide it is, in letters' heights of text, and how many rows of text it shows. */
      size?: [number, number];
      /** How many rows it is scrolled up from its newest line. */
      up?: number;
    }
  | {
      /** Someone scrolled a shared conversation window that is another player's: its owner scrolls theirs to match. */
      type: 'chat_scroll';
      /** Who scrolled. */
      peer_id: number;
      /** Whose window it is. */
      owner: number;
      key: string;
      up: number;
    };

/** One thing said in a shared conversation window: by an agent or by its owner, in `who`'s name. */
export interface ChatWindowLine {
  agent: boolean;
  who: string;
  text: string;
  /** Rises with every line of its owner's conversations: puts lines that arrive in several messages in order. */
  id?: number;
}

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

/** Entries in one `placement` message. */
export const PLACEMENT_MAX_ITEMS = 32;
export const PLACEMENT_KEY_PATTERN = /^[a-z0-9][a-z0-9:_-]{0,63}$/;

export interface PlacementItem {
  /** Which thing: `desk`, `board`, `world:<entity id>`. Unknown ones are kept. */
  key: string;
  /** When it was put there, ms since 1970: of two entries the later counts. */
  at: number;
  /** The point it stands on, in the room; null: back where it was built. */
  pos: Vec3Tuple | null;
  /** Radians about the vertical: its facing, or for a `world:` key how far it was turned. */
  yaw: number;
  /** `world:` only: where it stood when it was made. */
  from?: Vec3Tuple;
}

function isPlacementMessage(v: Record<string, unknown>): boolean {
  if (v.type !== 'placement' || !isPeerId(v.peer_id) || !Array.isArray(v.items)) return false;
  return v.items.length <= PLACEMENT_MAX_ITEMS && v.items.every(isPlacement);
}

function isPlacement(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const v = raw as Record<string, unknown>;
  const num = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1000;
  const point = (p: unknown): boolean => Array.isArray(p) && p.length === 3 && p.every(num);
  return (
    typeof v.key === 'string' &&
    PLACEMENT_KEY_PATTERN.test(v.key) &&
    Number.isSafeInteger(v.at) &&
    (v.at as number) >= 0 &&
    (v.pos === null || point(v.pos)) &&
    num(v.yaw) &&
    (v.from === undefined || point(v.from))
  );
}

function isScrolledUp(n: unknown): boolean {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= CHAT_WINDOW_MAX_UP;
}

function isWindowSize(v: unknown): boolean {
  return (
    Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n)) &&
    v[0] >= CHAT_WINDOW_COLS[0] && v[0] <= CHAT_WINDOW_COLS[1] && v[1] >= CHAT_WINDOW_ROWS[0] && v[1] <= CHAT_WINDOW_ROWS[1]
  );
}

function isChatWindow(v: Record<string, unknown>): boolean {
  if (!isPeerId(v.peer_id) || typeof v.key !== 'string' || !CHAT_WINDOW_KEY.test(v.key) || typeof v.open !== 'boolean') return false;
  if (!v.open) return true;
  const near = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 1000;
  if (typeof v.title !== 'string' || v.title.length > CHAT_WINDOW_MAX_NAME) return false;
  if (!Array.isArray(v.pos) || v.pos.length !== 3 || !v.pos.every(near) || !near(v.yaw)) return false;
  if ((v.size !== undefined && !isWindowSize(v.size)) || (v.up !== undefined && !isScrolledUp(v.up))) return false;
  if (v.older !== undefined && typeof v.older !== 'boolean') return false;
  if (v.lines === undefined) return true;
  if (!Array.isArray(v.lines) || v.lines.length > CHAT_WINDOW_MAX_LINES) return false;
  let chars = 0;
  for (const raw of v.lines as unknown[]) {
    if (!raw || typeof raw !== 'object') return false;
    const line = raw as Record<string, unknown>;
    if (typeof line.agent !== 'boolean' || typeof line.who !== 'string' || line.who.length > CHAT_WINDOW_MAX_NAME) return false;
    if (typeof line.text !== 'string' || line.text.length > CHAT_WINDOW_MAX_TEXT) return false;
    if (line.id !== undefined && !(Number.isSafeInteger(line.id) && (line.id as number) >= 0)) return false;
    chars += line.text.length;
  }
  return chars <= CHAT_WINDOW_MAX_CHARS;
}

export const GAME_LIBRARY_MAX_GAMES = 200;
export const GAME_NAME_MAX_LENGTH = 128;
export const GAME_ART_MAX_B64_LENGTH = 40_000;

function isAppId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 0xffffffff;
}

function isPeerId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function normalizeQuat(q: Readonly<QuatTuple>): QuatTuple {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(len) || len === 0) {
    return [0, 0, 0, 1];
  }
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

/**
 * Smallest-three quaternion packing into a 32-bit unsigned integer:
 * - bits 31..30: index (0..3) of largest-magnitude component in [x, y, z, w]
 * - bits 29..20, 19..10, 9..0: remaining 3 components quantized to [0..1023]
 *   over [-1/sqrt(2), +1/sqrt(2)], with largest component forced non-negative.
 */
export function encodeSmallestThree(qInput: Readonly<QuatTuple>): number {
  const q = normalizeQuat(qInput);
  let largest = 0;
  let maxAbs = Math.abs(q[0]);
  for (let i = 1; i < 4; i++) {
    const a = Math.abs(q[i]);
    if (a > maxAbs) {
      maxAbs = a;
      largest = i;
    }
  }
  if (q[largest] < 0) {
    q[0] = -q[0];
    q[1] = -q[1];
    q[2] = -q[2];
    q[3] = -q[3];
  }
  const rest: number[] = [];
  for (let i = 0; i < 4; i++) {
    if (i !== largest) rest.push(q[i]);
  }
  const enc0 = quantizeComponent(rest[0]);
  const enc1 = quantizeComponent(rest[1]);
  const enc2 = quantizeComponent(rest[2]);
  return (((largest & 0x3) << 30) | (enc0 << 20) | (enc1 << 10) | enc2) >>> 0;
}

function quantizeComponent(v: number): number {
  const c = clamp(v, -INV_SQRT2, INV_SQRT2);
  return clamp(Math.round(((c + INV_SQRT2) / (2 * INV_SQRT2)) * SMALLEST_THREE_MAX_Q), 0, SMALLEST_THREE_MAX_Q);
}

export function decodeSmallestThree(packed: number): QuatTuple {
  const u = packed >>> 0;
  const largest = (u >>> 30) & 0x3;
  const qa = (u >>> 20) & 0x3ff;
  const qb = (u >>> 10) & 0x3ff;
  const qc = u & 0x3ff;
  const a = (qa / SMALLEST_THREE_MAX_Q) * (2 * INV_SQRT2) - INV_SQRT2;
  const b = (qb / SMALLEST_THREE_MAX_Q) * (2 * INV_SQRT2) - INV_SQRT2;
  const c = (qc / SMALLEST_THREE_MAX_Q) * (2 * INV_SQRT2) - INV_SQRT2;
  const wLargest = Math.sqrt(Math.max(0, 1 - (a * a + b * b + c * c)));
  const vals = [a, b, c];
  const out: QuatTuple = [0, 0, 0, 0];
  let idx = 0;
  for (let i = 0; i < 4; i++) {
    out[i] = i === largest ? wLargest : vals[idx++];
  }
  return normalizeQuat(out);
}

/**
 * Wrap-aware uint16 sequence ordering (half-range window: 32768).
 */
export function isNewerSeq(candidate: number, last: number): boolean {
  const diff = (candidate - last) & 0xffff;
  return diff !== 0 && diff < 0x8000;
}

export function encodeEyeGazeDeg(deg: number): number {
  return clamp(Math.round((clamp(deg, -EYE_GAZE_MAX_DEG, EYE_GAZE_MAX_DEG) / EYE_GAZE_MAX_DEG) * 127), -127, 127);
}

export function decodeEyeGazeDeg(encoded: number): number {
  return (clamp(encoded, -127, 127) / 127) * EYE_GAZE_MAX_DEG;
}

export function packBlinkFlags(leftBlink: boolean, rightBlink: boolean, openness01: number): number {
  const open6 = clamp(Math.round(clamp(openness01, 0, 1) * 63), 0, 63);
  return ((open6 << 2) | (leftBlink ? BLINK_FLAG_LEFT : 0) | (rightBlink ? BLINK_FLAG_RIGHT : 0)) & 0xff;
}

export function unpackBlinkFlags(flags: number): {
  leftBlink: boolean;
  rightBlink: boolean;
  openness: number;
} {
  return {
    leftBlink: (flags & BLINK_FLAG_LEFT) !== 0,
    rightBlink: (flags & BLINK_FLAG_RIGHT) !== 0,
    openness: ((flags >>> 2) & 0x3f) / 63,
  };
}

export function encodeAvatarPacket(packet: AvatarPacket): Uint8Array {
  const hasFace = (packet.flags & AVATAR_FLAG_HAS_FACE) !== 0;
  if (hasFace && (!packet.arkit52 || packet.arkit52.length !== ARKIT52_COUNT)) {
    throw new Error(`arkit52 must contain exactly ${ARKIT52_COUNT} bytes when has_face flag is set`);
  }
  const hasHands = (packet.flags & AVATAR_FLAG_HAS_HANDS) !== 0;
  if (hasHands && !packet.hands) {
    throw new Error('hands must be provided when has_hands flag is set');
  }
  const faceEnd = hasFace ? AVATAR_POSE_FACE_PACKET_BYTES : AVATAR_POSE_PACKET_BYTES;
  const buf = new Uint8Array(faceEnd + (hasHands && packet.hands ? handsBlockBytes(packet.hands) : 0));
  const dv = new DataView(buf.buffer);
  dv.setUint8(0, AVATAR_MAGIC_VER);
  dv.setUint8(1, packet.peerId & 0xff);
  dv.setUint8(2, packet.flags & 0xff);
  dv.setUint16(3, packet.seq & 0xffff, true);
  dv.setUint32(5, packet.mediaTsMs >>> 0, true);
  dv.setInt16(9, clamp(Math.round(packet.deltaPosMm[0]), -32768, 32767), true);
  dv.setInt16(11, clamp(Math.round(packet.deltaPosMm[1]), -32768, 32767), true);
  dv.setInt16(13, clamp(Math.round(packet.deltaPosMm[2]), -32768, 32767), true);
  dv.setUint32(15, encodeSmallestThree(packet.deltaRotQuat), true);
  dv.setInt8(19, clamp(Math.round(packet.eyeGaze[0]), -127, 127));
  dv.setInt8(20, clamp(Math.round(packet.eyeGaze[1]), -127, 127));
  dv.setUint8(21, packet.blinkFlags & 0xff);
  if (hasFace && packet.arkit52) {
    buf.set(packet.arkit52, AVATAR_POSE_PACKET_BYTES);
  }
  if (hasHands && packet.hands) {
    writeHandsBlock(dv, buf, faceEnd, packet.hands);
  }
  return buf;
}

function handsBlockBytes(hands: Readonly<WireHands>): number {
  let n = 1;
  for (const hand of [hands.left, hands.right]) {
    if (hand) n += HAND_WRIST_BYTES + (hand.joints ? HAND_JOINTS_BYTES : 0);
  }
  return n;
}

function writeHandsBlock(dv: DataView, buf: Uint8Array, start: number, hands: Readonly<WireHands>): void {
  let flags = 0;
  if (hands.left) flags |= HANDS_FLAG_LEFT | (hands.left.joints ? HANDS_FLAG_LEFT_JOINTS : 0);
  if (hands.right) flags |= HANDS_FLAG_RIGHT | (hands.right.joints ? HANDS_FLAG_RIGHT_JOINTS : 0);
  dv.setUint8(start, flags);
  let off = start + 1;
  for (const hand of [hands.left, hands.right]) {
    if (!hand) continue;
    for (let i = 0; i < 3; i++) {
      dv.setInt16(off + i * 2, clamp(Math.round(hand.wristPosMm[i]), -32768, 32767), true);
    }
    dv.setUint32(off + 6, encodeSmallestThree(hand.wristRotQuat), true);
    off += HAND_WRIST_BYTES;
    if (hand.joints) {
      if (hand.joints.length !== HAND_JOINTS_BYTES) {
        throw new Error(`hand joints must contain exactly ${HAND_JOINTS_BYTES} bytes`);
      }
      buf.set(new Uint8Array(hand.joints.buffer, hand.joints.byteOffset, HAND_JOINTS_BYTES), off);
      off += HAND_JOINTS_BYTES;
    }
  }
}

function readHandsBlock(dv: DataView, bytes: Uint8Array, start: number): WireHands | null {
  if (bytes.byteLength < start + 1) return null;
  const flags = dv.getUint8(start);
  let off = start + 1;
  const hands: WireHands = {};
  const sides = [
    ['left', HANDS_FLAG_LEFT, HANDS_FLAG_LEFT_JOINTS],
    ['right', HANDS_FLAG_RIGHT, HANDS_FLAG_RIGHT_JOINTS],
  ] as const;
  for (const [side, presentBit, jointsBit] of sides) {
    if ((flags & presentBit) === 0) continue;
    const hasJoints = (flags & jointsBit) !== 0;
    if (bytes.byteLength < off + HAND_WRIST_BYTES + (hasJoints ? HAND_JOINTS_BYTES : 0)) return null;
    const hand: WireHand = {
      wristPosMm: [dv.getInt16(off, true), dv.getInt16(off + 2, true), dv.getInt16(off + 4, true)],
      wristRotQuat: decodeSmallestThree(dv.getUint32(off + 6, true)),
    };
    off += HAND_WRIST_BYTES;
    if (hasJoints) {
      hand.joints = new Int8Array(bytes.slice(off, off + HAND_JOINTS_BYTES).buffer);
      off += HAND_JOINTS_BYTES;
    }
    hands[side] = hand;
  }
  return hands;
}

export function decodeAvatarPacket(bytes: Uint8Array): AvatarPacket | null {
  if (bytes.byteLength < AVATAR_POSE_PACKET_BYTES) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint8(0) !== AVATAR_MAGIC_VER) return null;
  const peerId = dv.getUint8(1);
  const flags = dv.getUint8(2);
  const hasFace = (flags & AVATAR_FLAG_HAS_FACE) !== 0;
  if (hasFace && bytes.byteLength < AVATAR_POSE_FACE_PACKET_BYTES) return null;
  const seq = dv.getUint16(3, true);
  const mediaTsMs = dv.getUint32(5, true);
  const deltaPosMm: Vec3Tuple = [
    dv.getInt16(9, true),
    dv.getInt16(11, true),
    dv.getInt16(13, true),
  ];
  const deltaRotQuat = decodeSmallestThree(dv.getUint32(15, true));
  const eyeGaze: [number, number] = [dv.getInt8(19), dv.getInt8(20)];
  const blinkFlags = dv.getUint8(21);
  const packet: AvatarPacket = {
    peerId,
    flags,
    seq,
    mediaTsMs,
    deltaPosMm,
    deltaRotQuat,
    eyeGaze,
    blinkFlags,
  };
  if (hasFace) {
    packet.arkit52 = bytes.slice(AVATAR_POSE_PACKET_BYTES, AVATAR_POSE_FACE_PACKET_BYTES);
  }
  if ((flags & AVATAR_FLAG_HAS_HANDS) !== 0) {
    const hands = readHandsBlock(dv, bytes, hasFace ? AVATAR_POSE_FACE_PACKET_BYTES : AVATAR_POSE_PACKET_BYTES);
    if (!hands) return null;
    packet.hands = hands;
  }
  return packet;
}

export function isSignalingMessage(value: unknown): value is SignalingMessage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case 'hello':
      // A newer peer is accepted: it is the side that speaks our version (protocol/README.md).
      return (
        Number.isInteger(v.version) &&
        (v.version as number) >= 1 &&
        typeof v.peer_id === 'number' &&
        typeof v.display_name === 'string' &&
        (v.platform === 'web' || v.platform === 'steam-frame')
      );
    case 'ice_servers':
      return Array.isArray(v.iceServers);
    case 'sdp':
      return (v.sdp_type === 'offer' || v.sdp_type === 'answer') && typeof v.sdp === 'string';
    case 'ice':
      return (
        typeof v.candidate === 'string' &&
        (typeof v.sdpMid === 'string' || v.sdpMid === null) &&
        (typeof v.sdpMLineIndex === 'number' || v.sdpMLineIndex === null)
      );
    case 'bye':
      return v.reason === undefined || typeof v.reason === 'string';
    default:
      return false;
  }
}

function isScreenId(value: unknown): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(value);
}

function isWireScreen(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  const within = (v: unknown, lo: number, hi: number): boolean => typeof v === 'number' && v >= lo && v <= hi;
  return (
    isScreenId(s.id) &&
    typeof s.mid === 'string' &&
    s.mid.length <= 16 &&
    (s.sound_mid === undefined || (typeof s.sound_mid === 'string' && s.sound_mid.length <= 16)) &&
    (s.sound_clean === undefined || typeof s.sound_clean === 'boolean') &&
    typeof s.label === 'string' &&
    s.label.length <= 128 &&
    within(s.width, 0, 16384) &&
    within(s.height, 0, 16384) &&
    Array.isArray(s.pos) &&
    s.pos.length === 3 &&
    s.pos.every((n) => within(n, -100, 100)) &&
    within(s.yaw, -100, 100) &&
    within(s.pitch, -100, 100) &&
    within(s.size, 0.2, 10)
  );
}

function isPointer(v: Record<string, unknown>): boolean {
  return (
    typeof v.peer_id === 'number' &&
    typeof v.visible === 'boolean' &&
    typeof v.u === 'number' &&
    typeof v.v === 'number' &&
    typeof v.screen_owner_peer_id === 'number' &&
    (v.screen_id === undefined || isScreenId(v.screen_id))
  );
}

function isScreenList(v: Record<string, unknown>): boolean {
  return isPeerId(v.peer_id) && Array.isArray(v.screens) && v.screens.length <= MAX_SHARED_SCREENS && v.screens.every(isWireScreen) && (v.pc_sound === undefined || (isPcSoundClaim(v.pc_sound) && ['undefined', 'boolean'].includes(typeof (v.pc_sound as { ask?: unknown }).ask)));
}

function isPersonaChunk(v: Record<string, unknown>): boolean {
  return (
    Number.isInteger(v.id) &&
    Number.isInteger(v.part) &&
    Number.isInteger(v.parts) &&
    (v.part as number) >= 0 &&
    (v.part as number) < (v.parts as number) &&
    typeof v.data === 'string' &&
    v.data.length <= PERSONA_CHUNK_CHARS
  );
}

/** What says how the room as a whole is, or what goes on in its sky. */
function isRoomLook(v: Record<string, unknown>): boolean {
  switch (v.type) {
    case 'layout_change':
      return v.layout === 'co-watch' || v.layout === 'conversational';
    case 'backdrop_change':
      return typeof v.backdrop === 'string' && /^[a-z0-9-]{1,32}$/.test(v.backdrop);
    case 'fireworks':
      return typeof v.on === 'boolean' && typeof v.at_ms === 'number' && v.at_ms >= 0 && v.at_ms <= 3_600_000;
    default:
      return false;
  }
}

export function isControlMessage(value: unknown): value is ControlMessage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  switch (v.type) {
    case 'persona':
    case 'sync':
      return isPersonaChunk(v);
    case 'peer_info':
      return (
        typeof v.peer_id === 'number' &&
        typeof v.display_name === 'string' &&
        (v.platform === 'web' || v.platform === 'steam-frame')
      );
    case 'layout_change':
    case 'backdrop_change':
    case 'fireworks':
      return isRoomLook(v);
    case 'screen_state':
      return (
        typeof v.peer_id === 'number' &&
        typeof v.sharing === 'boolean' &&
        typeof v.width === 'number' &&
        typeof v.height === 'number'
      );
    case 'screen_limits':
      return (
        isPeerId(v.peer_id) &&
        Number.isInteger(v.max_pixels) &&
        (v.max_pixels as number) >= 64_000 &&
        (v.max_pixels as number) <= 16_000_000 &&
        Number.isInteger(v.max_fps) &&
        (v.max_fps as number) >= 1 &&
        (v.max_fps as number) <= 120
      );
    case 'voice_state':
      return typeof v.peer_id === 'number' && typeof v.muted === 'boolean';
    case 'pointer':
      return isPointer(v);
    case 'screens':
      return isScreenList(v);
    case 'rtc_signal':
      return (
        isSignalingMessage(v.signal) &&
        (v.signal.type === 'sdp' || v.signal.type === 'ice')
      );
    case 'game_library':
      return (
        isPeerId(v.peer_id) &&
        Array.isArray(v.games) &&
        v.games.length <= GAME_LIBRARY_MAX_GAMES &&
        v.games.every((g: unknown) => {
          if (!g || typeof g !== 'object') return false;
          const game = g as Record<string, unknown>;
          return isAppId(game.app_id) && typeof game.name === 'string' && game.name.length <= GAME_NAME_MAX_LENGTH;
        })
      );
    case 'game_art':
      return (
        isAppId(v.app_id) &&
        typeof v.jpeg_b64 === 'string' &&
        v.jpeg_b64.length > 0 &&
        v.jpeg_b64.length <= GAME_ART_MAX_B64_LENGTH &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(v.jpeg_b64)
      );
    case 'cartridge':
      return (
        isPeerId(v.peer_id) &&
        isPeerId(v.owner_peer_id) &&
        isAppId(v.app_id) &&
        (v.state === 'shelf' || v.state === 'held' || v.state === 'console') &&
        (v.hand === undefined || v.hand === 'left' || v.hand === 'right') &&
        (v.launch === undefined || typeof v.launch === 'boolean')
      );
    case 'room_tool':
      return isPeerId(v.peer_id) && v.tool === 'game_table' && typeof v.on === 'boolean';
    case 'chat_window':
      return isChatWindow(v);
    case 'chat_scroll':
      return isPeerId(v.peer_id) && isPeerId(v.owner) && typeof v.key === 'string' && CHAT_WINDOW_KEY.test(v.key) && isScrolledUp(v.up);
    default:
      return isPlacementMessage(v) || isPanelMessage(v);
  }
}
