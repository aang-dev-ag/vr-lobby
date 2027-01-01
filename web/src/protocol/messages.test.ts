import { describe, expect, it } from 'vitest';
import * as z from 'zod/mini';
import { CONTROL_SCHEMAS, isControlMessage } from './controlMessages.ts';
import { isSignalingMessage, SIGNALING_SCHEMAS } from './signalingMessages.ts';

const sdp = { type: 'sdp', sdp_type: 'offer', sdp: 'v=0' };
const ice = { type: 'ice', candidate: 'c', sdpMid: '0', sdpMLineIndex: null };
const screen = { id: 'left', mid: '1', label: 'Left', width: 1920, height: 1080, pos: [0, 1, -2], yaw: 0, pitch: 0, size: 1.6, usable: false, sound_mid: '2', sound_clean: true };

/** A full one of every message, by its name in the schema. */
const SIGNALING: Record<keyof typeof SIGNALING_SCHEMAS, object> = {
  SignalingHello: { type: 'hello', version: 2, peer_id: 0, display_name: 'Ann', platform: 'web' },
  SignalingIceServers: { type: 'ice_servers', iceServers: [{ urls: 'stun:example.org' }] },
  SignalingSdp: sdp,
  SignalingIce: ice,
  SignalingBye: { type: 'bye', reason: 'left' },
};
const CONTROL: Record<keyof typeof CONTROL_SCHEMAS, object> = {
  ControlPeerInfo: { type: 'peer_info', peer_id: 1, display_name: 'Ann', platform: 'steam-frame', seat_index: 1, version: 2, screen_sound: true },
  ControlLayoutChange: { type: 'layout_change', layout: 'co-watch' },
  ControlBackdropChange: { type: 'backdrop_change', backdrop: 'aurora' },
  ControlFireworks: { type: 'fireworks', on: true, at_ms: 1500 },
  ControlScreenLimits: { type: 'screen_limits', peer_id: 1, max_pixels: 921_600, max_fps: 30 },
  ControlScreenState: { type: 'screen_state', peer_id: 0, sharing: true, width: 1920, height: 1080, label: 'Game' },
  ControlScreens: { type: 'screens', peer_id: 0, screens: [screen], pc_sound: { want: true, at: 3, build: 'abc1234', heard: false, clean: true, ask: true } },
  ControlVoiceState: { type: 'voice_state', peer_id: 1, muted: true, handoff_reason: 'game', game_name: 'Golf' },
  ControlPointer: { type: 'pointer', peer_id: 1, visible: true, u: 0.2, v: 0.8, screen_owner_peer_id: 0, screen_id: 'left' },
  ControlPanelInput: { type: 'panel_input', peer_id: 1, screen_id: 'panel', input: { kind: 'key', key: 'left', ctrl: false, shift: true } },
  ControlPanelEdit: { type: 'panel_edit', peer_id: 0, screen_id: 'panel', label: 'Name', keys: true },
  ControlRtcSignal: { type: 'rtc_signal', signal: sdp },
  ControlGameLibrary: { type: 'game_library', peer_id: 0, games: [{ app_id: 620, name: 'Golf' }] },
  ControlGameArt: { type: 'game_art', app_id: 620, jpeg_b64: 'QUJD' },
  ControlCartridge: { type: 'cartridge', peer_id: 1, owner_peer_id: 0, app_id: 620, state: 'held', hand: 'left', launch: false },
  ControlRoomTool: { type: 'room_tool', peer_id: 1, tool: 'game_table', on: true },
  ControlPlacement: { type: 'placement', peer_id: 0, items: [{ key: 'world:ball', at: 5, pos: [1, 0, 1], yaw: 0.5, from: [0, 0, 0] }] },
  ControlChatWindow: {
    type: 'chat_window', peer_id: 0, key: 'c1', open: true, title: 'Ball', pos: [0, 1, -1], yaw: 0, older: false, size: [27, 14], up: 0,
    lines: [{ agent: true, who: 'Claude', text: 'Done.', id: 4 }],
  },
  ControlChatScroll: { type: 'chat_scroll', peer_id: 1, owner: 0, key: 'c1', up: 2 },
  ControlPersona: { type: 'persona', id: 1, part: 0, parts: 2, data: '{' },
  ControlSync: { type: 'sync', id: 1, part: 1, parts: 2, data: '}' },
};

const ALL = [
  ...Object.entries(SIGNALING).map(([name, message]) => ({ name, message, taken: isSignalingMessage })),
  ...Object.entries(CONTROL).map(([name, message]) => ({ name, message, taken: isControlMessage })),
];

/** `value` as a newer build might send it: with one more field in every object. */
function fromNewer(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromNewer);
  if (!value || typeof value !== 'object') return value;
  return { ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromNewer(v)])), added_later: { a: 1 } };
}

describe('the messages of the two pages', () => {
  it.each(ALL)('$name is taken, also with fields that a newer build adds', ({ message, taken }) => {
    expect(taken(message)).toBe(true);
    expect(taken(fromNewer(message))).toBe(true);
  });

  it.each(ALL)('$name is refused when any of its fields is of no known kind', ({ message, taken }) => {
    for (const field of Object.keys(message)) expect(taken({ ...message, [field]: Symbol('other') }), field).toBe(false);
  });

  it('leaves out what was not said: null is not that', () => {
    expect(isControlMessage({ type: 'voice_state', peer_id: 1, muted: true })).toBe(true);
    expect(isControlMessage({ type: 'voice_state', peer_id: 1, muted: true, game_name: null })).toBe(false);
  });

  it('refuses what its fields alone do not show', () => {
    expect(isControlMessage({ ...CONTROL.ControlPersona, part: 2 })).toBe(false);
    expect(isControlMessage({ ...CONTROL.ControlPanelInput, input: { kind: 'key', key: 'v', ctrl: true } })).toBe(false);
    const lines = (count: number) => Array.from({ length: count }, () => ({ agent: true, who: 'Claude', text: 'x'.repeat(4000) }));
    expect(isControlMessage({ ...CONTROL.ControlChatWindow, lines: lines(6) })).toBe(true);
    expect(isControlMessage({ ...CONTROL.ControlChatWindow, lines: lines(7) })).toBe(false);
  });

  it('takes nothing that is no message', () => {
    for (const other of [null, undefined, 3, 'hello', [], {}, { type: 'not known' }, { type: 3 }]) {
      expect(isSignalingMessage(other)).toBe(false);
      expect(isControlMessage(other)).toBe(false);
    }
  });
});

describe('protocol/peer-messages.schema.json', () => {
  it('is what the messages are checked with (`pnpm protocol:schema` writes it)', async () => {
    const described = (schema: z.core.$ZodType): object => {
      const { $schema: _, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
      return rest;
    };
    const oneOf = (names: object): object => ({ oneOf: Object.keys(names).map((name) => ({ $ref: `#/$defs/${name}` })) });
    const file = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://vr-lobby.local/protocol/peer-messages.schema.json',
      title: 'vr-lobby: what the two players\' pages say to each other',
      description: 'Generated from web/src/protocol/signalingMessages.ts and controlMessages.ts; do not edit. What a receiver takes: fields not named here are ignored. README.md says what each means.',
      $defs: {
        SignalingMessage: oneOf(SIGNALING_SCHEMAS),
        ControlMessage: oneOf(CONTROL_SCHEMAS),
        ...Object.fromEntries(Object.entries({ ...SIGNALING_SCHEMAS, ...CONTROL_SCHEMAS }).map(([name, schema]) => [name, described(schema)])),
      },
    };
    await expect(`${JSON.stringify(file, null, 2)}\n`).toMatchFileSnapshot('../../../protocol/peer-messages.schema.json');
  });
});
