/** What the two pages say to each other until they are connected (protocol/README.md §1). */
import * as z from 'zod/mini';
import { maybe, platform } from './parts.ts';

export const PROTOCOL_VERSION = 2;
export const SIGNALING_PORT = 100;
export const SIGNALING_MAX_FRAME_BYTES = 1_048_576;

const hello = z.object({
  type: z.literal('hello'),
  /** A newer peer is accepted: it is the side that speaks our version. */
  version: z.int().check(z.gte(1)),
  peer_id: z.number(),
  display_name: z.string(),
  platform,
});
/** The browser checks the servers themselves. */
const iceServers = z.object({ type: z.literal('ice_servers'), iceServers: z.array(z.custom<RTCIceServer>()) });
export const sdp = z.object({ type: z.literal('sdp'), sdp_type: z.enum(['offer', 'answer']), sdp: z.string() });
export const ice = z.object({ type: z.literal('ice'), candidate: z.string(), sdpMid: z.nullable(z.string()), sdpMLineIndex: z.nullable(z.number()) });
const bye = z.object({ type: z.literal('bye'), reason: maybe(z.string()) });

export const SIGNALING_SCHEMAS = { SignalingHello: hello, SignalingIceServers: iceServers, SignalingSdp: sdp, SignalingIce: ice, SignalingBye: bye };

const signalingMessage = z.discriminatedUnion('type', [hello, iceServers, sdp, ice, bye]);
export type SignalingMessage = z.infer<typeof signalingMessage>;

export const isSignalingMessage = (value: unknown): value is SignalingMessage => signalingMessage.safeParse(value).success;
