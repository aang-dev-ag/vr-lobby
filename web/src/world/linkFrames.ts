// What the page's agent link (agentLink.ts) and its client (src/minimalBridge/) say to each other and
// keep: requests, conversations, personas, voices, video sources.

/**
 * What the player saw, sent along with what they typed or said.
 */
import type { Photo } from '../photos/channel.ts';

export type Picture = { 
/**
 * `image/jpeg`.
 */
mime: string, data_b64: string, };

export type AgentOffer = { id: string, name: string, 
/**
 * Model ids a persona may name; empty: only the agent's usual one.
 */
models: Array<string>, };

export type VoiceOffer = { id: string, name: string, 
/**
 * Voice names; empty: only the usual one.
 */
voices: Array<string>, };

export type ToolOffer = { name: string, description: string, input_schema: unknown, };

export type McpOffer = { id: string, name: string, tools: Array<ToolOffer>, 
/**
 * Why its tools could not be listed.
 */
error?: string, };

/**
 * A group of the room's own tools a persona may have.
 */
export type ToolGroup = { id: string, label: string, };

export type Offers = { agents: Array<AgentOffer>, voices: Array<VoiceOffer>, mcp: Array<McpOffer>, room_tools: Array<ToolGroup>, };

export type AgentPick = { 
/**
 * The person key id of whoever offers it.
 */
owner: string, offer: string, model?: string, };

export type VoicePick = { owner: string, offer: string, voice?: string, };

export type McpPick = { owner: string, offer: string, tools: Array<string>, };

export type Persona = { id: string, 
/**
 * Raised by every edit; the higher one wins between the players' copies.
 */
rev: number, name: string, instructions: string, agent: AgentPick, voice?: VoicePick, 
/**
 * Ids of [`ToolGroup`]s.
 */
room_tools: Array<string>, mcp: Array<McpPick>, };

/**
 * The other player, as the page has made them prove it.
 */
export type Person = { key: string, name: string, };

/**
 * One yes of this bridge's owner.
 */
export type Grant = { persona_id: string, persona_name: string, 
/**
 * The revision it was given for.
 */
rev: number, digest: string, 
/**
 * A person key id, or `self`.
 */
peer: string, peer_name: string, 
/**
 * Forgotten when the session ends.
 */
session: boolean, };

export type PromptKind = "persona" | "call";

/**
 * What the owner is asked, in words made by their own bridge.
 */
export type Prompt = { id: number, kind: PromptKind, title: string, lines: Array<string>, 
/**
 * The persona's instructions in full, or the call's arguments.
 */
detail: string, warnings: Array<string>, };

export type RunningPersona = { id: string, name: string, rev: number, 
/**
 * The `key` of the hosted agent's conversation it is, once that is open.
 */
convo?: string, };

/**
 * Something of the other owner's that a persona uses.
 */
export type LendCall = { "kind": "speak", offer: string, voice?: string, text: string, } | { "kind": "tool", offer: string, tool: string, args: unknown, };

export type Lent = { req: string, ok: boolean, audio_b64?: string, mime?: string, text?: string, error?: string, };

/**
 * What there is to choose from, and what was chosen.
 */
export type VoiceState = { 
/**
 * A puppet can be given a voice of its own here, and a sample can be asked for.
 */
available: boolean, 
/**
 * The names the player listed (`tts.voices`), the usual one first if it has a name. Empty:
 * none are listed.
 */
voices: Array<string>, 
/**
 * The voice of whoever has none of their own, if it has a name.
 */
usual?: string, 
/**
 * The puppets that have a voice of their own, by id. Kept while the bridge runs.
 */
puppets: { [key in string]: string }, 
/**
 * Why the last `voice.set` was not taken, in words for the player.
 */
problem?: string, };

/**
 * Something to read.
 */
export type BridgeFact = { label: string, value: string, };

export type SettingOption = { value: string, name: string, };

/**
 * Something the player may change, to one of its `options`.
 */
export type BridgeSetting = { key: string, label: string, 
/**
 * The `value` of the option in effect.
 */
value: string, options: Array<SettingOption>, };

/**
 * What the page says to the persona host.
 */
export type PageMessage =
  | { "type": "persona.people", self: string, peer?: Person, }
  | { "type": "persona.ask", persona: Persona, for_friend: boolean, }
  | { "type": "persona.answer", id: number, allow: boolean, session: boolean, }
  | { "type": "persona.revoke", persona_id: string, digest: string, peer: string, }
  | { "type": "persona.start", persona: Persona, }
  | { "type": "persona.stop", persona_id: string, }
  | { "type": "persona.say", persona_id: string, text: string, }
  | { "type": "persona.lend", req: string, persona: Persona, call: LendCall, }
  | { "type": "persona.borrowed", lent: Lent, }
  /** A photo the friend's page sent to a persona that runs here; it stays inside the page. */
  | { "type": "persona.photo", persona_id: string, photo: Photo, };

export type StreamState = "idle" | "starting" | "live" | "error";

export type VideoSource = { id: string, label: string, width: number, height: number, fps: number, state: StreamState, 
/**
 * Whether `video.pointer` moves the mouse of the computer that is shown.
 */
pointer: boolean, 
/**
 * Whether `video.keyboard` types on it. A bridge from before it does not say.
 */
keyboard: boolean, };

export type LinkContentKind = "markdown" | "html" | "text" | "video" | "image";

/**
 * What the persona host says to the page.
 */
export type BridgeMessage =
  | { "type": "persona.offers", offers: Offers, }
  | { "type": "persona.state", running: Array<RunningPersona>, approvals: Array<Grant>, }
  | { "type": "persona.prompt", prompt: Prompt | null, }
  | { "type": "persona.borrow", req: string, persona: Persona, call: LendCall, }
  | { "type": "persona.lent", lent: Lent, }
  | { "type": "persona.notice", text: string, };

/**
 * Client → server.
 */
export type ListenControl = { "type": "Finalize" } | { "type": "CloseStream" } | { "type": "KeepAlive" };

export type Alternative = { transcript: string, confidence: number, };

export type Channel = { alternatives: Array<Alternative>, };

/**
 * Server → client.
 */
export type ListenEvent = { "type": "Results", start: number, duration: number, 
/**
 * False: a partial that the next one replaces.
 */
is_final: boolean, speech_final: boolean, from_finalize: boolean, channel: Channel, } | { "type": "Error", code: string, message: string, };
