/**
 * What the two pages say to each other about personas (docs/PERSONAS.md §5), each message described once: its type,
 * what is taken of it, and its entry in protocol/persona-messages.schema.json come from here. How a field is added is
 * in protocol/README.md. A persona also comes from browser storage, and is read by the same description.
 *
 * What cannot do without is refused with the whole message. The rest is made to fit: text is cut to its length, an
 * entry of a list that cannot be read is left out, and so is a field that is only a wish.
 */
import * as z from 'zod/mini';
import { maybe, onlyTrue } from '../protocol/parts.ts';
import { MAX_NOTE_CHARS } from '../photos/channel.ts';
import { PERSONA_COLOR_RE } from './colors.ts';

export const MAX_NAME = 24;
export const MAX_INSTRUCTIONS = 8000;
export const MAX_SAY = 4000;
export const MAX_GUEST_LINES = 30;
export const MAX_GUEST_LINE = 2000;
/** More than a bridge runs at once, for the list the other player's page sends. */
const MAX_RUNNING = 24;
/** Of a photo as base64: the room takes no picture over 4 MiB. */
const MAX_PHOTO_CHARS = 6 * 1024 * 1024;

/** One line of text. */
export const line = (v: string, max: number): string => v.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim().slice(0, max).trim();
/** Text with its line breaks. */
export const block = (v: string, max: number): string => v.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '').slice(0, max);

// --- Parts.

const plain = (max: number) => z.string().check(z.regex(new RegExp(`^[A-Za-z0-9_-]{1,${max}}$`)));
const fitted = (fit: (v: string) => string) => z.string().check(z.overwrite(fit));
const lineOf = (max: number, otherwise = '') => fitted((v) => line(v, max) || otherwise);
const blockOf = (max: number) => fitted((v) => block(v, max));
const short = (max: number) => z.string().check(z.minLength(1), z.maxLength(max));
/** An id that only has to match one that is known here. */
const cut = (max: number) => fitted((v) => v.slice(0, max));

/** An object in which a wish that could not be read is left out. */
const made = <T extends z.core.$ZodShape>(shape: T) =>
  z.object(shape).check(
    z.overwrite((v) => {
      const said = Object.entries(v);
      return said.some(([, field]) => field === undefined) ? (Object.fromEntries(said.filter(([, field]) => field !== undefined)) as typeof v) : v;
    }),
  );
/** A field of `made` that may be left out, and counts as left out when it cannot be read. */
const wish = <T extends z.ZodMiniType>(item: T) => maybe(z.catch(item, undefined as never));

/** The entries that can be read, `max` at most; none when it is no list. */
const those = <T extends z.ZodMiniType>(item: T, max: number, from: 'first' | 'last' = 'first') =>
  z._default(
    z.catch(
      z.pipe(
        z.array(z.nullable(z.catch(z.nullable(item), null))),
        z.transform((list) => {
          const read = list.filter((one): one is NonNullable<typeof one> => one !== null) as Array<z.output<T>>;
          return from === 'first' ? read.slice(0, max) : read.slice(-max);
        }),
      ),
      [],
    ),
    [],
  );

const offerId = plain(24);
/** The person key id of whoever offers something. */
const owner = plain(44);
const toolName = plain(64);
/** Raised by every edit; the higher one wins between the players' copies. */
const rev = z.int().check(z.gte(0));

// --- Personas and what they are made of.

/** How hard an agent thinks, by the agent's own word for it. */
const effort = z.string().check(z.regex(/^\P{Cc}{1,64}$/u), z.maxLength(64));
export const isEffort = (v: unknown): v is string => effort.safeParse(v).success;

const agentPick = made({ owner, offer: offerId, model: wish(short(160)), effort: wish(effort) });
const voicePick = made({ owner, offer: offerId, voice: wish(toolName) });
const mcpPick = z.object({ owner, offer: offerId, tools: z.array(toolName).check(z.maxLength(64)) });

// Of two copies with one revision the texts of both are compared, so the order of the fields stays.
const persona = made({
  id: offerId,
  rev,
  name: lineOf(MAX_NAME, 'Persona'),
  instructions: blockOf(MAX_INSTRUCTIONS),
  agent: agentPick,
  /** Ids of the room's groups of tools. */
  room_tools: z.array(offerId).check(z.maxLength(12)),
  mcp: z.array(mcpPick).check(z.maxLength(16)),
  color: wish(z.string().check(z.regex(PERSONA_COLOR_RE), z.toLowerCase())),
  voice: wish(voicePick),
});

const keptId = z.string().check(z.regex(/^[a-z0-9_-]{1,24}$/));
/** What is left of a persona that was deleted, so that the other copy goes too. */
const tombstone = z.object({ id: keptId, rev, deleted: z.literal(true) });
const entry = z.union([tombstone, persona.check(z.refine(({ id }) => keptId.safeParse(id).success))]);

/** Names and ids of an agent's choices. */
const choices = <T extends z.ZodMiniType>(item: T) => those(item, 256);
const named = { id: offerId, name: lineOf(80) };
const service = z.object(named);
const schemaOfInput = z.catch(z.record(z.string(), z.unknown()), { type: 'object' });

const offers = z.object({
  /** Without `models`, only the agent's usual one. */
  agents: those(
    made({ ...named, models: choices(z.string().check(z.maxLength(160))), efforts: wish(choices(effort).check(z.minLength(1))) }),
    16,
  ),
  /** Without `voices`, only the usual one. */
  voices: those(z.object({ ...named, voices: choices(toolName) }), 16),
  mcp: those(
    made({
      ...named,
      tools: those(z.object({ name: toolName, description: z._default(z.catch(lineOf(1000), ''), ''), input_schema: schemaOfInput }), 64),
      /** Why its tools could not be listed. */
      error: wish(lineOf(200)),
    }),
    16,
  ),
  room_tools: those(z.object({ id: offerId, label: lineOf(40) }), 16),
});

// --- Instances that run on one player's computer at the other's asking.

/** One of the other player's instances on the computer that runs it. `id`: the persona it is one of. */
const guestInstance = made({ id: short(24), convo: short(64), name: short(80), away: wish(onlyTrue) });
/** `add` names the persona, every other one the instance by its conversation. */
const guestOp = z.enum(['add', 'back', 'away', 'delete', 'read']);
const guestChat = {
  convo: short(64),
  lines: those(z.object({ from: z.catch(z.enum(['player', 'agent']), 'player'), text: cut(MAX_GUEST_LINE) }), MAX_GUEST_LINES, 'last'),
  state: wish(z.enum(['working', 'asking', 'starting', 'ready', 'error'])),
};

// --- The messages.

const hello = z.object({ t: z.literal('hello'), v: z.number(), key: z.string(), nonce: z.string() });
const proof = z.object({ t: z.literal('proof'), sig: z.string() });

/** What the sender's bridge offers; null: none. */
const offersMessage = z.object({ t: z.literal('offers'), offers: z.nullable(offers) });
/** The speech to text the sender shares. */
const servicesMessage = z.object({ t: z.literal('services'), stt: those(service, 16) });
const def = z.object({ t: z.literal('def'), persona: entry });

const state = made({
  t: z.literal('state'),
  /** `bodies`: the puppets it stands as, from a page that can hear the other player. */
  running: those(made({ id: z.string(), name: lineOf(MAX_NAME), rev: z.number(), bodies: wish(those(z.string(), 16)) }), MAX_RUNNING),
  granted: those(z.object({ id: z.string(), rev: z.number() }), 200),
  /** The receiver's instances on the sender's computer; a build that sends none cannot act on `instance`. */
  yours: wish(those(guestInstance, 32)),
  /**
   * The sender takes what is said to its personas while it is spoken (`voice-part`); a build that says nothing of it
   * takes a recording only whole (`voice`).
   */
  parts: wish(onlyTrue),
  /** The sender takes `photo`. */
  photos: wish(onlyTrue),
  /** The sender takes `tell`. */
  tells: wish(onlyTrue),
  /** The sender takes `tell` with `members`. */
  groups: wish(onlyTrue),
});

/** What the sender wants done with their instances on the receiver's computer. */
const instance = z.object({ t: z.literal('instance'), op: guestOp, persona: maybe(persona), convo: maybe(cut(64)) });
const chat = made({ t: z.literal('chat'), ...guestChat });
const ask = z.object({ t: z.literal('ask'), persona });

const say = made({
  t: z.literal('say'),
  id: cut(24),
  text: blockOf(MAX_SAY),
  /** The receiver pressed Send themselves, on their picture of the sender's window. */
  own: wish(onlyTrue),
  instance: wish(cut(64)),
});
const spoken = { req: z.string(), id: z.string(), body: z.string(), audio: z.string() };
/** What was said to one of its bodies, as sound for the owner's bridge to write down (voiceRelay.ts). */
const voice = z.object({ t: z.literal('voice'), ...spoken });
/**
 * The same while it is spoken: part `n` of the recording `req`, from 0 on. `end`: `said` with the last part, which
 * may be empty; `dropped` when the rest will not come, and no part is in it.
 */
const voicePart = made({ t: z.literal('voice-part'), ...spoken, n: z.int().check(z.gte(0)), end: wish(z.enum(['said', 'dropped'])) });
/** What it was written down as, or why not. `again`: its parts did not all arrive, and it is wanted whole. */
const heard = made({ t: z.literal('heard'), req: z.string(), text: wish(z.string()), error: wish(cut(200)), again: wish(onlyTrue) });
/** An answer of a persona, for the other player. */
const lineMessage = z.object({ t: z.literal('line'), id: cut(24), name: lineOf(MAX_NAME), text: blockOf(MAX_SAY) });

/**
 * A picture one of the sender's agents sends: to the receiver, or with `persona` to a persona that runs on their
 * computer. Sent only to a page whose `state` said `photos`.
 */
const photo = made({
  t: z.literal('photo'),
  mime: z.string().check(z.regex(/^image\/(png|jpeg|webp)$/)),
  data: z.string().check(z.maxLength(MAX_PHOTO_CHARS)),
  from: lineOf(MAX_NAME * 2, 'Your friend'),
  note: wish(lineOf(MAX_NOTE_CHARS)),
  persona: wish(cut(24)),
});

const speaker = { id: cut(24), instance: wish(cut(64)), name: lineOf(MAX_NAME, 'A persona') };
/**
 * What a persona of the sender's says to one that runs on the receiver's computer. An answer goes to `from`. Sent
 * only to a page whose `state` said `tells`.
 */
const tell = made({
  t: z.literal('tell'),
  id: cut(24),
  instance: wish(cut(64)),
  from: made(speaker),
  text: blockOf(MAX_SAY),
  /** The conversation it is said in, which both pages keep under this id. A page from before those leaves it out. */
  conversation: wish(cut(24)),
  /** It is the last line of the conversation. */
  end: wish(onlyTrue),
  /** The one who says it has nothing more to say: the conversation is over if the other has not either. */
  closing: wish(onlyTrue),
  /** Who says it is in another conversation, and comes back to this one later. */
  hold: wish(onlyTrue),
  /**
   * Who is in it from now on, where it has or had more than two; `yours`: one of the receiver's. Without text only this
   * changed. Sent only to a page whose `state` said `groups`.
   */
  members: wish(z.array(made({ ...speaker, yours: wish(onlyTrue) })).check(z.maxLength(8))),
  /** Places in `members`: who speaks next (none: whoever wants to), and who is invited with this line. */
  next: wish(z.int().check(z.gte(0))),
  joins: wish(z.int().check(z.gte(0))),
});

const lendCall = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('speak'), offer: z.string(), voice: maybe(z.string()), text: z.string() }),
  z.object({ kind: z.literal('tool'), offer: z.string(), tool: z.string(), args: z.optional(z.unknown()) }),
]);
/** Use the receiver's voice or tool for one sentence or call. */
const borrow = z.object({ t: z.literal('borrow'), req: z.string(), persona, call: lendCall });
const lent = z.object({
  t: z.literal('lent'),
  req: z.string(),
  ok: z.boolean(),
  audio_b64: maybe(z.string()),
  mime: maybe(z.string()),
  text: maybe(z.string()),
  error: maybe(z.string()),
});

/** By the names they have in protocol/persona-messages.schema.json. A message that is not here is dropped. */
export const PERSONA_SCHEMAS = {
  PersonaHello: hello,
  PersonaProof: proof,
  PersonaOffers: offersMessage,
  PersonaServices: servicesMessage,
  PersonaDef: def,
  PersonaState: state,
  PersonaInstance: instance,
  PersonaChat: chat,
  PersonaAsk: ask,
  PersonaSay: say,
  PersonaVoice: voice,
  PersonaVoicePart: voicePart,
  PersonaHeard: heard,
  PersonaLine: lineMessage,
  PersonaPhoto: photo,
  PersonaTell: tell,
  PersonaBorrow: borrow,
  PersonaLent: lent,
};
/** What several of them carry, by its name there. */
export const PERSONA_PARTS = { PersonaRecipe: persona, PersonaTombstone: tombstone };

const peerMessage = z.discriminatedUnion('t', [
  hello, proof, offersMessage, servicesMessage, def, state, instance, chat, ask, say, voice, voicePart, heard, lineMessage, photo, tell, borrow, lent,
]);

export type PeerMessage = z.infer<typeof peerMessage>;
export type PeerMessageOf<T extends PeerMessage['t']> = Extract<PeerMessage, { t: T }>;
export type Persona = z.infer<typeof persona>;
export type AgentPick = Persona['agent'];
export type VoicePick = NonNullable<Persona['voice']>;
export type Offers = z.infer<typeof offers>;
export type AgentOffer = Offers['agents'][number];
export type Tombstone = z.infer<typeof tombstone>;
export type Entry = Persona | Tombstone;
export type ToolGroup = Offers['room_tools'][number];
export type VoiceOffer = Offers['voices'][number];
export type McpOffer = Offers['mcp'][number];
export type ToolOffer = McpOffer['tools'][number];
export type LendCall = z.infer<typeof lendCall>;
export type Lent = Omit<z.infer<typeof lent>, 't'>;
export type GuestInstance = z.infer<typeof guestInstance>;
export type GuestOp = z.infer<typeof guestOp>;
export type GuestChat = Omit<z.infer<typeof chat>, 't'>;
export type GuestState = NonNullable<GuestChat['state']>;
export type GuestLine = GuestChat['lines'][number];

const reader = <T extends z.ZodMiniType>(schema: T) => (v: unknown): z.output<T> | null => {
  const read = schema.safeParse(v);
  return read.success ? read.data : null;
};
/** A message of the friend's page, or null for one this page does not know or cannot read. */
export const readPeerMessage = reader(peerMessage);
export const readPersona = reader(persona);
export const readEntry: (v: unknown) => Entry | null = reader(entry);
export const readOffers = reader(offers);
