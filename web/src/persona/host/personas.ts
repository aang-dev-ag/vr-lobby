/**
 * Personas for the Minimal Bridge (docs/PERSONAS.md, docs/MINIMAL-BRIDGE-PLAN.md). The bridge
 * only forwards, so this page is the persona host: it keeps the
 * owner's approvals of what runs on their computer and what they lend, stands instances of personas on the stage and
 * relays what one player's persona borrows from the other.
 *
 * It speaks the `persona.*` frames (agents/linkFrames.ts) with `persona/controller.ts`, which the panel,
 * the peer messages and the approval windows are built on. What it cannot do by itself (run an agent, make a voice,
 * call a tool) is handed in as `PersonaStage` and `PersonaLender`.
 */
import { CLASSIFIER_MODE, confirmWords, permissionKind, type PermissionChoice } from '../../agentUi/permissionModes.ts';
import { ASSISTANT_ID } from '../instances.ts';
import type { AnswerFrame, ApprovalPromptExt, AssistantFrame, ModeGrant, DeleteFrame, ForgetFrame, MoveGrant, MoveQuestion, AdoptFrame, RenameFrame, PutAway, ResetFrame, SayFrame, SetPermissionsFrame, StartFrame, StartWish, StateMessage, StopFrame } from '../instances.ts';
import { type GuestLine, type GuestState, isEffort, type LendCall, type Lent, line, MAX_INSTRUCTIONS, MAX_NAME, type Offers, type Persona, type ToolGroup, type ToolOffer } from '../messages.ts';
import type { GuestFrame } from '../guestInstances.ts';
import { createGuestInstances } from './guestInstances.ts';
import { services, type ServiceStore } from '../../services/store.ts';
import { normalizePersonaColor } from '../colors.ts';
import type { BridgeMessage, Grant, PageMessage, Person, Prompt } from '../../agents/linkFrames.ts';
import type { Photo } from '../../photos/channel.ts';
import type { Told } from '../friendTalk.ts';
import type { McpToolDefinition, McpToolResult, MinimalStorage, PersonaCallbacks, PersonaHost, StoredApproval } from '../../minimalBridge/contracts.ts';
import { COMEBACK_WAIT_MS } from '../../agents/host/acp/comeback.ts';
import type { MemoryStore } from '../../agents/host/mcp/memory.ts';
import { createMoveGate, type MoveGate } from '../../agents/host/moveGate.ts';
import { MAX_SPOKEN_CHARS, utf16Prefix } from '../../speech/spokenText.ts';
import type { PlayerSide } from '../../ui/guest.ts';

/** The person key of the owner themself, in an approval. */
export const SELF = 'self';
export const BORROW_TIMEOUT_MS = 90_000;
export const PROMPT_TIMEOUT_MS = 80_000;
const MAX_PROMPTS = 4;
const MAX_GRANTS = 200;
const MAX_SAY_TEXT = 4000;
const MAX_LENT_TEXT = 64 * 1024;
const MAX_PICKS = 16;
const MAX_TOOLS = 64;
/** Between the name of an offer and the name of its tool. */
const SEPARATOR = '__';

/** The groups the room's own tools are picked in. `help_read`, `chat_say`, `voice_set`, `conversation_*` and the `room_*` tools are part of every persona. */
const GROUPS: ReadonlyArray<ToolGroup & { prefixes: readonly string[] }> = [
  { id: 'world', label: 'Change the room', prefixes: ['world_', 'asset_'] },
  { id: 'rules', label: 'Rules and games', prefixes: ['rules_', 'behavior_'] },
  { id: 'windows', label: 'Windows', prefixes: ['window_'] },
  { id: 'puppets', label: 'Puppets', prefixes: ['puppet_'] },
  { id: 'panel', label: 'Its panel', prefixes: ['panel_'] },
  { id: 'screenshot', label: 'Pictures of the room', prefixes: ['picture_'] },
  { id: 'files', label: 'Share files', prefixes: ['file_'] },
];

export const roomToolGroups = (): ToolGroup[] => GROUPS.map(({ id, label }) => ({ id, label }));

/** Whether a persona with these groups has the room's tool `name`. */
export function hasRoomTool(picked: readonly string[], name: string): boolean {
  const group = GROUPS.find((g) => g.prefixes.some((p) => name.startsWith(p)));
  return group ? picked.includes(group.id) : true;
}

// --- What a persona has to be, and the digest an approval is for.

const plain = (v: string, max: number): boolean => v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);

/** Why the persona is refused, or null. Nothing is silently cut, as the owner approves what they read. */
export function checkPersona(p: Persona): string | null {
  if (!plain(p.id, 24) || p.id !== p.id.toLowerCase()) return "the persona's id is not one";
  if (p.name === '' || line(p.name, MAX_NAME) !== p.name) return `its name must be 1 to ${MAX_NAME} characters`;
  if ([...p.instructions].length > MAX_INSTRUCTIONS || /[^\P{Cc}\n\t]/u.test(p.instructions)) {
    return `its instructions must be text of at most ${MAX_INSTRUCTIONS} characters`;
  }
  const { agent, voice } = p;
  if (!plain(agent.owner, 44) || !plain(agent.offer, 24)) return 'it names nothing to run on';
  if (agent.model !== undefined && (agent.model === '' || agent.model.length > 160 || /\p{Cc}/u.test(agent.model))) return 'its model is not one';
  if (agent.effort !== undefined && !isEffort(agent.effort)) return 'its effort is not one';
  if (p.color !== undefined && normalizePersonaColor(p.color) === undefined) return 'its colour is not one';
  if (voice && (!plain(voice.owner, 44) || !plain(voice.offer, 24) || (voice.voice !== undefined && !plain(voice.voice, 64)))) {
    return 'its voice is not one';
  }
  const badPick = p.mcp.some((m) => !plain(m.owner, 44) || !plain(m.offer, 24) || m.tools.length > MAX_TOOLS || !m.tools.every((t) => plain(t, 64)));
  if (p.room_tools.length > GROUPS.length * 2 || !p.room_tools.every((g) => plain(g, 24)) || p.mcp.length > MAX_PICKS || badPick) {
    return 'its tools are not a list of tools';
  }
  return null;
}

/** By code units, the same on every computer, unlike a locale's order. */
const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sortedSet = (list: readonly string[]): string[] => [...new Set(list)].sort(order);

/** JSON with the keys of every object in order, and without what is `undefined`. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value);
  const entries = Object.entries(value)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => order(a, b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

/** SHA-256 of everything in the persona but its revision, in one order. An approval is for this. */
export async function personaDigest(p: Persona): Promise<string> {
  const color = normalizePersonaColor(p.color);
  const same = {
    id: p.id,
    name: p.name,
    instructions: p.instructions,
    agent: {
      owner: p.agent.owner,
      offer: p.agent.offer,
      ...(p.agent.model !== undefined ? { model: p.agent.model } : {}),
      ...(p.agent.effort !== undefined ? { effort: p.agent.effort } : {}),
    },
    ...(color !== undefined ? { color } : {}),
    voice: p.voice,
    room_tools: sortedSet(p.room_tools),
    mcp: p.mcp
      .map((m) => ({ owner: m.owner, offer: m.offer, tools: sortedSet(m.tools) }))
      .sort((a, b) => order(a.owner, b.owner) || order(a.offer, b.offer)),
    // A recipe once had a switch of this name. It is gone, and stays here as it was when off, so that every
    // approval given before still stands. The permission mode is on the approval (`StoredApproval.mode`).
    auto_approve: false,
  };
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(same)));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The version an approval and an instance are for. The Assistant's leaves out its model and effort: they are
 * its owner's setting on its page, as its voice is theirs, and changing them does not ask again.
 */
export const versionOf = (p: Persona): Promise<string> =>
  personaDigest(p.id === ASSISTANT_ID ? { ...p, agent: { owner: p.agent.owner, offer: p.agent.offer } } : p);

// --- What the personas need from the rest of the page.

export interface RunningRecipe {
  persona: Persona;
  digest: string;
}

/** The hosted agent's conversations. Each instance of a persona has one. */
export interface PersonaStage {
  /**
   * Stands up an instance and gives the `key` of its conversation. With `front`, the player is taken to it.
   * Rejects when it cannot, or when there is no room for one more.
   */
  start(running: RunningRecipe, front: boolean, wish: StartWish): Promise<string>;
  /** Called once a started instance is registered and state has been published. */
  ready?(convo: string): void;
  /** Puts it away. */
  stop(convo: string): void;
  /** Words from the friend's page, never a voice command of this lobby. `from` is the friend's name; without it they are this player's own. */
  say(convo: string, text: string, from?: string): void;
  /** Deletes the instance of `convo` for good, or without one every instance and conversation. */
  forget?(convo?: string): void;
  /** What an approval allows has changed: the instances that run follow it. */
  syncModes?(): void;
  /** What the one in the room is called. */
  nameOf?(convo: string): string | undefined;
  /** What was said to and by it, the oldest first, and what it is doing. */
  history?(convo: string): GuestLine[];
  state?(convo: string): GuestState | undefined;
  /** The instances that can be brought back; without it, the page hears nothing of instances. */
  putAway?(): PutAway[];
  rename?(convo: string, name: string): void;
  /** The offers whose conversations are of no persona yet, and giving them one. */
  plain?(): string[];
  adopt?(offer: string, persona: Persona, digest: string): void;
  /**
   * One that stands takes another model and effort. True where its agent took them as it runs; false where it
   * takes them when it next starts.
   */
  retune?(convo: string, pick: { model?: string | undefined; effort?: string | undefined }): Promise<boolean>;
}

/** What this player's computer makes and calls, for its own personas and the friend's. */
export interface PersonaLender {
  speak(offer: string, voice: string | undefined, text: string): Promise<{ audio_b64: string; mime: string }>;
  /** Rejects with the reason when the tool fails. */
  tool(offer: string, tool: string, args: Record<string, unknown>): Promise<string>;
  /** Whether the owner set this tool to run for the friend without being asked each time. */
  unasked?(offer: string, tool: string): boolean;
}

export interface PersonaHostOptions {
  storage: MinimalStorage;
  callbacks: PersonaCallbacks;
  /** What this player can lend; the room's tool groups are added here. */
  offers?: () => Pick<Offers, 'agents' | 'voices' | 'mcp'>;
  /** The default assistant on the agent in use; null while there is none. */
  assistant?: (roomTools: Persona['room_tools']) => Persona | null;
  /**
   * Whether the Assistant, as it would be started, says only what this page itself wrote. Only such a one comes
   * without its owner's yes when they speak to an empty room; one with other words is asked about as ever.
   */
  builtIn?: (assistant: Persona) => boolean;
  /** Keeps what the owner chose for the Assistant to run on. What is not on offer is left out. */
  setAssistant?: (pick: AssistantFrame['agent']) => Promise<void>;
  stage?: PersonaStage;
  lender?: PersonaLender;
  /** A photo of the friend's for a persona that runs here (photoShare.ts). */
  photo?: (persona: string, photo: Photo) => void;
  /** What a persona of the friend's said to one that runs here (agents/host/personaTalk.ts). */
  told?: (to: { id: string; instance?: string }, told: Told) => void;
  /** The notes of the instances, for their owner to read and delete. */
  memory?: Pick<MemoryStore, 'all' | 'remove' | 'onChange'>;
  /** What the player shares (services/store.ts). */
  shares?: ServiceStore;
  /** The permission modes of one of this player's agents, by its offer, for the owner to choose among. */
  modesOf?: (offer: string) => PermissionChoice[];
  now?: () => number;
}

/**
 * What became of calling the Assistant: `wait` while those that stood in the room are still coming back, `why`
 * it cannot come, or `up`, which settles once somebody stands (null) or with why nobody does.
 */
export type Summoned = { wait: true } | { why: string } | { up: Promise<string | null> };

export interface MinimalPersonaHost extends PersonaHost {
  /** Tells the page again, after what is offered changed. */
  refresh(): void;
  /**
   * Stands the Assistant in the room because its owner spoke to an empty one. It is the caller's to make sure of
   * that (assistant/summon.ts): nothing but the owner's own words on their own page may call this. `waitedMs`:
   * how long the words have waited for those that are coming back.
   */
  summon(waitedMs: number): Promise<Summoned>;
  /** Whether one may move another agent's body: the owner is asked (moveGate.ts). */
  moves: MoveGate;
  /** The persona of a conversation, or null when it is not one's. */
  of(convo: string): RunningRecipe | null;
  /** The offer of this player's that its persona's voice is from; null when it has none of this player's. */
  voiceOffer(convo: string): string | null;
  /** Whether this conversation's persona has a voice of its own (local or borrowed) for this choice. */
  hasVoice(convo: string, voice?: string): boolean;
  /**
   * What it says in its own voice; null when it has none, and the usual one is meant. `voice` takes the
   * place of the persona's name in it, which only this player's own offer allows.
   */
  speak(convo: string, text: string, voice?: string): Promise<Lent> | null;
  /** The tools of its MCP picks, the friend's ones named `f_…`. */
  tools(convo: string): McpToolDefinition[];
  /** Null when `name` is not one of those tools. */
  callTool(convo: string, name: string, args: Record<string, unknown>): Promise<McpToolResult> | null;
  /** The permission mode the owner's approvals allow this running instance in its active turn; null: it asks. */
  modeOf(convo: string): string | null;
  /** Marks who triggered the current turn (`SELF` when omitted, e.g. on turn end). */
  setTurnBy(convo: string, player?: PlayerSide): void;
}

/** As kept in the `approvals` store: what the frozen record has, and what the panel shows. */
/** The mode of an approval; one from before modes were chosen stands for the agent's `auto` mode. */
const modeOfGrant = (g: Pick<StoredApproval, 'mode' | 'auto_approve'> | undefined): string | null => g?.mode ?? (g?.auto_approve === true ? CLASSIFIER_MODE : null);

interface Approval extends StoredApproval {
  persona_name?: string;
  rev?: number;
  peer_name?: string;
}

type Waits =
  | { kind: 'persona'; persona: Persona; digest: string; peer: Person; wish: StartWish }
  | { kind: 'call'; answer: (allow: boolean, session: boolean) => void };

/** What the grant for moving other agents' bodies is kept under, beside the persona's own. */
const movesDigest = (version: string): string => `moves:${version}`;

/** One instance on the stage. */
interface Running extends RunningRecipe {
  convo?: string;
  /** Settles when it stands, or was taken off again. */
  up?: Promise<void>;
}

const approvalKey = (peer: string, id: string, digest: string): string => JSON.stringify([peer, id, digest]);
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 500);
const friendName = (friend: Person): string => `${line(friend.name, 40)} (key ${friend.key.slice(0, 6)})`;

function toolName(borrowed: boolean, offer: string, tool: string): string | null {
  const name = `${borrowed ? 'f_' : ''}${offer}${SEPARATOR}${tool}`;
  return name.length <= 64 ? name : null;
}

export function createPersonaHost(opts: PersonaHostOptions): MinimalPersonaHost {
  const now = opts.now ?? (() => Date.now());
  const shares = opts.shares ?? services;
  let own = '';
  let friend: Person | null = null;
  let serial = 0;
  let disposed = false;
  const prompts: Array<{ prompt: Prompt & ApprovalPromptExt; waits: Waits }> = [];
  const running: Running[] = [];
  const grants = new Map<string, Approval & { session: boolean }>();
  const borrows = new Map<string, (lent: Lent) => void>();
  const turnBy = new Map<string, string>();

  const emit = (message: BridgeMessage): void => {
    if (!disposed) opts.callbacks.onPersona?.(message);
  };
  const notice = (text: string): void => emit({ type: 'persona.notice', text });
  const ours = (owner: string): boolean => owner === own || owner === SELF;
  const offered = (): Offers => ({
    ...(opts.offers?.() ?? { agents: [], voices: [], mcp: [] }),
    room_tools: roomToolGroups(),
  });

  const assistant = (): Persona | null => opts.assistant?.(roomToolGroups().map((g) => g.id)) ?? null;
  /**
   * Whatever a frame says the assistant is, it is this page's own: nobody else words what it does. One that is
   * brought back (`instance`) stays on the agent it was on, which has its conversation.
   */
  const ownRecipe = (persona: Persona, instance?: string): Persona | null => {
    if (persona.id !== ASSISTANT_ID) return persona;
    const own = assistant();
    // On the same agent it takes the model and effort chosen since, as any that is started now.
    return own && instance !== undefined && persona.agent.offer !== own.agent.offer ? { ...own, agent: persona.agent } : own;
  };

  /** Whether everything of this player's that the persona uses is shared with the friend. */
  const covered = (p: Persona): boolean =>
    (!ours(p.agent.owner) || shares.isShared('agent', p.agent.offer)) &&
    (p.voice === undefined || !ours(p.voice.owner) || shares.isShared('tts', p.voice.offer)) &&
    p.mcp.every((m) => !ours(m.owner) || shares.isShared('tool', m.offer));

  // --- Approvals.

  const allows = (id: string, digest: string, peer: string): boolean => grants.has(approvalKey(peer, id, digest));
  const allowedHere = (id: string, digest: string): boolean => allows(id, digest, SELF) || (friend !== null && allows(id, digest, friend.key));

  const stored = async (work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (err) {
      console.warn('[vr-lobby] the approvals could not be written:', err);
    }
  };

  const grant = async (
    persona: Pick<Persona, 'id' | 'name' | 'rev'>,
    digest: string,
    peer: Person,
    session: boolean,
    mode: string | null = null,
  ): Promise<void> => {
    const approval: Approval = {
      peer_key: peer.key,
      persona_id: persona.id,
      digest,
      at_ms: now(),
      persona_name: persona.name,
      rev: persona.rev,
      peer_name: line(peer.name, 40),
      ...(mode !== null && !digest.startsWith(movesDigest('')) ? { mode } : {}),
    };
    const key = approvalKey(peer.key, persona.id, digest);
    grants.delete(key);
    grants.set(key, { ...approval, session });
    // A session's yes must not leave an older lasting one in storage.
    await stored(() => (session ? opts.storage.delete('approvals', key) : opts.storage.put('approvals', key, approval)));
    for (const oldest of [...grants.keys()].slice(0, Math.max(0, grants.size - MAX_GRANTS))) {
      grants.delete(oldest);
      await stored(() => opts.storage.delete('approvals', oldest));
    }
  };

  /** The other player's visit ends. Moving bodies is between the owner and their own agents, so that stays. */
  const endSession = (): void => {
    for (const [key, g] of grants) if (g.session && !g.digest.startsWith(movesDigest(''))) grants.delete(key);
  };

  // --- Moving other agents' bodies.

  const moves = createMoveGate({
    always: (who) => allows(who.id, movesDigest(who.version), SELF),
    async remember(who) {
      await grant({ id: who.id, name: who.persona, rev: who.rev }, movesDigest(who.version), { key: SELF, name: 'you' }, who.guest);
      tellState();
    },
    ask: (prompt) => askCall(prompt),
    now,
  });

  // --- Telling the page.

  /** What the page was last told could be brought back. */
  let toldPutAway = '';
  /** Why an instance could not be brought back by itself, by its conversation. */
  const held = new Map<string, string>();
  /** And which assistant: there is none until an agent is within reach. */
  let toldAssistant = 'null';

  /** Said of an instance that is the friend's: their page lists it. */
  const forWhom = (convo: string | undefined): { for?: string } => {
    const key = guests.of(convo);
    return key === undefined ? {} : { for: key };
  };

  /** The version of the Assistant as it would be started now, which is worked out a moment after it changes. */
  let helperVersion: { of: string; digest: string } | null = null;

  const tellState = (): void => {
    const putAway = opts.stage?.putAway?.();
    toldPutAway = JSON.stringify(putAway ?? []);
    const helper = assistant();
    toldAssistant = JSON.stringify(helper);
    if (helper && helperVersion?.of !== toldAssistant) {
      const of = toldAssistant;
      void versionOf(helper).then((digest) => {
        helperVersion = { of, digest };
        if (toldAssistant === of && !disposed) tellState();
      });
    }
    const helperMode = helperVersion?.of === toldAssistant ? modeOfGrant(grants.get(approvalKey(SELF, ASSISTANT_ID, helperVersion.digest))) : null;
    const modes = Object.fromEntries(offered().agents.map((a) => [a.id, opts.modesOf?.(a.id) ?? []] as const).filter(([, list]) => list.length > 0));
    const state: StateMessage = {
      type: 'persona.state',
      ...(helper ? { assistant: helper, ...(helperMode !== null ? { assistant_mode: helperMode } : {}) } : {}),
      ...(Object.keys(modes).length > 0 ? { modes } : {}),
      running: running.map((r) => ({
        id: r.persona.id,
        name: (r.convo === undefined ? undefined : opts.stage?.nameOf?.(r.convo)) ?? r.persona.name,
        rev: r.persona.rev,
        ...(r.convo !== undefined ? { convo: r.convo } : {}),
        ...forWhom(r.convo),
      })),
      ...(putAway ? { put_away: putAway.map((p) => ({ ...p, ...forWhom(p.instance), ...(held.has(p.instance) ? { why: held.get(p.instance)! } : {}) })) } : {}),
      ...(opts.stage?.plain?.().length ? { plain: opts.stage.plain() } : {}),
      ...(opts.memory ? { memories: opts.memory.all().map((m) => ({ instance: m.convo, name: m.name, notes: m.notes })) } : {}),
      approvals: [...grants.values()].map(
        (g): Grant & MoveGrant & ModeGrant => ({
          persona_id: g.persona_id,
          persona_name: g.persona_name ?? g.persona_id,
          rev: g.rev ?? 0,
          digest: g.digest,
          peer: g.peer_key,
          peer_name: g.peer_name ?? g.peer_key.slice(0, 6),
          session: g.session,
          ...(g.digest.startsWith(movesDigest('')) ? { moves: true as const } : {}),
          ...(modeOfGrant(g) !== null ? { mode: modeOfGrant(g)! } : {}),
        }),
      ),
    };
    emit(state);
  };
  const tellPrompt = (): void => emit({ type: 'persona.prompt', prompt: prompts[0]?.prompt ?? null });
  const tellOffers = (): void => emit({ type: 'persona.offers', offers: offered() });

  // --- The stage.

  /** One that is still coming up is put away as soon as it is up (`place`). */
  const takeOff = (entry: Running): void => {
    const at = running.indexOf(entry);
    if (at < 0) return;
    running.splice(at, 1);
    if (entry.convo !== undefined) opts.stage?.stop(entry.convo);
  };

  const stopUnallowed = (): void => {
    for (const r of [...running]) if (!allowedHere(r.persona.id, r.digest) && !(friend !== null && covered(r.persona))) takeOff(r);
  };

  /** `replaced`: the one in the room that `entry` is the successor of. */
  const place = async (entry: Running, front: boolean, wish: StartWish, stage: PersonaStage, replaced?: Running): Promise<void> => {
    let started: string | undefined;
    try {
      // Asked for no instance in particular, it stands in for those of its persona that could not come back.
      const anyOne = wish.instance === undefined && !wish.fresh && wish.refresh === undefined;
      const instead = anyOne ? (stage.putAway?.() ?? []).filter((p) => held.has(p.instance) && p.persona.id === entry.persona.id).map((p) => p.instance) : [];
      const convo = await stage.start({ persona: entry.persona, digest: entry.digest }, front, instead.length > 0 ? { ...wish, instead } : wish);
      for (const instance of instead) held.delete(instance);
      if (!running.includes(entry)) stage.stop(convo);
      // Brought back twice over: it stands once.
      else if (running.some((r) => r.convo === convo)) running.splice(running.indexOf(entry), 1);
      else {
        entry.convo = convo;
        started = convo;
      }
      if (wish.for !== undefined) shares.serve(convo, wish.for);
    } catch (err) {
      if (!running.includes(entry)) return;
      takeOff(entry);
      // Refused before it took its predecessor's place: that one goes on.
      if (replaced?.convo !== undefined && stage.nameOf?.(replaced.convo) !== undefined) running.push(replaced);
      refused(wish, `Not started: ${reason(err)}.`);
    }
    tellState();
    if (started !== undefined) stage.ready?.(started);
  };

  /** Why the Assistant that was called by speaking did not come: whoever called says it, with the words that were lost. */
  let notCome: string | null = null;

  /** Says why nothing was started; one the room tried by itself keeps it instead, on its row. */
  const refused = (wish: StartWish, text: string): void => {
    if (wish.summoned) return void (notCome = text);
    if (!wish.quiet || wish.instance === undefined) return notice(text);
    held.set(wish.instance, text);
    tellState();
  };

  const start = async (wanted: Persona, front: boolean, wish: StartWish = {}): Promise<void> => {
    if (wish.instance !== undefined) held.delete(wish.instance);
    const persona = ownRecipe(wanted, wish.instance);
    if (!persona) return refused(wish, 'Not started: turn AI personas on first, under All settings, Personas.');
    const why = checkPersona(persona);
    if (why !== null) return refused(wish, `Not started: ${why}.`);
    const digest = await versionOf(persona);
    if (!ours(persona.agent.owner)) return refused(wish, "Its agent is the other player's: their lobby starts it.");
    // Asked for no instance in particular, one of this version that stands already will do.
    const there =
      wish.instance !== undefined ? running.some((r) => r.convo === wish.instance) : !wish.fresh && wish.refresh === undefined && running.some((r) => r.persona.id === persona.id && r.digest === digest);
    if (there) return;
    // Shared with the friend: they ask for it, or it comes back, without a question.
    const bySharing = friend !== null && covered(persona) && (wish.shared === true || wish.instance !== undefined);
    if (!allowedHere(persona.id, digest) && !bySharing) return wish.quiet ? refused(wish, 'Needs your OK') : ask(persona, false, wish);
    const offer = offered().agents.find((a) => a.id === persona.agent.offer);
    const { model, effort } = persona.agent;
    if (!offer || (model !== undefined && !offer.models.includes(model))) return refused(wish, 'Not started: what it runs on, or its model, is not offered.');
    if (effort !== undefined && offer.efforts && offer.efforts.length > 0 && !offer.efforts.includes(effort)) {
      return refused(wish, 'Not started: that effort is not offered.');
    }
    if (!opts.stage) return refused(wish, 'Not started: this bridge can run no persona.');
    const replaced = wish.refresh === undefined ? undefined : running.find((r) => r.convo === wish.refresh);
    // Gone by now, as after a second press: there is nothing to succeed.
    if (wish.refresh !== undefined && !replaced && !opts.stage.putAway?.().some((p) => p.instance === wish.refresh)) return refused(wish, 'Not refreshed: that one is not here any more.');
    const entry: Running = { persona, digest };
    if (replaced) running.splice(running.indexOf(replaced), 1);
    running.push(entry);
    entry.up = place(entry, front, wish, opts.stage, replaced);
    tellState();
  };

  // --- The Assistant comes when its owner speaks to an empty room.

  /**
   * Whether somebody who stood in the room is still on the way back into it (acp/comeback.ts): one that is being
   * started, or, for a while after the page was loaded, one that was there and has not been asked for yet.
   */
  const comingBack = (waitedMs: number): boolean =>
    running.some((r) => r.convo === undefined) ||
    (waitedMs < COMEBACK_WAIT_MS && (opts.stage?.putAway?.() ?? []).some((p) => p.live === true && !held.has(p.instance)));

  /** What `summon` of the host does, in turn with the frames. */
  const summon = async (waitedMs: number): Promise<Summoned> => {
    if (comingBack(waitedMs)) return { wait: true };
    // Somebody stands after all: what was said is theirs.
    if (running.length > 0) return { up: Promise.resolve(null) };
    const helper = assistant();
    if (!helper) return { why: 'Nobody is in the room to hear you, and your Assistant has nothing to run on: your bridge offers no agent.' };
    const why = checkPersona(helper);
    if (why !== null) return { why: `Your Assistant cannot come: ${why}.` };
    const digest = await versionOf(helper);
    if (!allows(helper.id, digest, SELF)) {
      // One whose words are not the page's own, or that was allowed as something else before (its instructions or
      // its agent changed since), is asked about like any persona, and has not heard yet.
      const before = [...grants.values()].some((g) => g.persona_id === ASSISTANT_ID && g.peer_key === SELF);
      if (before || opts.builtIn?.(helper) !== true) {
        await ask(helper, false);
        return { why: 'Your Assistant changed since you allowed it, so it needs your OK before it comes. Allow it, then say it again.' };
      }
      // The lobby's own Assistant, called by its owner's own words: that is their yes to it, kept and shown like one
      // they pressed, without leave to act unasked.
      await grant(helper, digest, { key: SELF, name: 'you' }, false);
    }
    notCome = null;
    await start(helper, true, { summoned: true });
    const entry = running.find((r) => r.persona.id === ASSISTANT_ID && r.digest === digest);
    const failed = (): string => notCome ?? 'Your Assistant could not be started.';
    if (!entry) return { why: failed() };
    return { up: (entry.up ?? Promise.resolve()).then(() => (running.includes(entry) && entry.convo !== undefined ? null : failed())) };
  };

  // --- Asking the owner.

  const usesOurs = (p: Persona): boolean => ours(p.agent.owner) || (p.voice !== undefined && ours(p.voice.owner)) || p.mcp.some((m) => ours(m.owner));

  /** What the owner reads before they allow it, made from the persona and the offers alone. Throws why not. */
  const describe = (persona: Persona, peer: Person): Prompt & ApprovalPromptExt => {
    const offers = offered();
    const lines = [peer.key === SELF ? 'For: you.' : ours(persona.agent.owner) ? `For: ${friendName(peer)}, when they talk to it.` : `For: the persona of ${friendName(peer)}.`];
    const warnings: string[] = [];
    const canChoosePermissions = ours(persona.agent.owner);
    if (canChoosePermissions) {
      const offer = offers.agents.find((a) => a.id === persona.agent.offer);
      if (!offer) throw new Error('this bridge does not offer what it runs on');
      const { model, effort } = persona.agent;
      if (model !== undefined && !offer.models.includes(model)) throw new Error('that model is not offered');
      if (effort !== undefined && offer.efforts && offer.efforts.length > 0 && !offer.efforts.includes(effort)) {
        throw new Error('that effort is not offered');
      }
      const effortText = effort !== undefined ? ` (effort: ${effort})` : '';
      lines.push(`Runs: ${line(offer.name, 80)} with ${model ?? 'its usual model'}${effortText}.`);
      const color = normalizePersonaColor(persona.color);
      if (color) lines.push(`Colour: ${color}.`);
      const groups = GROUPS.filter((g) => persona.room_tools.includes(g.id)).map((g) => g.label.toLowerCase());
      lines.push(groups.length === 0 ? 'Room tools: none but talking.' : `Room tools: ${groups.join(', ')}.`);
      warnings.push('Its own shell and file tools are held back only as far as it asks permission: how much it asks is the permission mode you choose below.');
      if (persona.id === ASSISTANT_ID) warnings.push('Its model and effort are yours to change on its page, without being asked again.');
    }
    const voice = persona.voice;
    if (voice && ours(voice.owner)) {
      const found = offers.voices.find((v) => v.id === voice.offer);
      if (!found) throw new Error('this bridge does not offer that voice');
      if (voice.voice !== undefined && !found.voices.includes(voice.voice)) throw new Error('that voice is not offered');
      lines.push(`Speaks with: ${line(found.name, 80)}.`);
    }
    for (const pick of persona.mcp.filter((m) => ours(m.owner))) {
      const found = offers.mcp.find((m) => m.id === pick.offer);
      if (!found) throw new Error('this bridge does not offer those tools');
      const missing = pick.tools.find((t) => !found.tools.some((o) => o.name === t));
      // A source that does not answer (its program is closed) lists nothing: what is allowed is the names picked, so
      // it can be asked for all the same. A call still goes only to a tool the source lists then.
      if (missing !== undefined && !found.error) throw new Error(`${missing} is not on offer from ${found.name}`);
      if (missing !== undefined) warnings.push(`${found.name} does not answer now (${line(found.error!, 120)}). Its tools work once it runs.`);
      lines.push(`Tools of ${line(found.name, 80)}: ${pick.tools.join(', ')}.`);
    }
    return {
      id: 0,
      kind: 'persona',
      title: `Allow the persona "${persona.name}"?`,
      lines,
      detail: persona.instructions,
      warnings,
      ...(canChoosePermissions ? { can_choose_mode: true as const, modes: opts.modesOf?.(persona.agent.offer) ?? [] } : {}),
    };
  };

  const pushPrompt = (prompt: Prompt, waits: Waits): number => {
    if (prompts.length >= MAX_PROMPTS) throw new Error('there are too many questions waiting already');
    const id = ++serial;
    prompts.push({ prompt: { ...prompt, id }, waits });
    return id;
  };

  /** Dropping what waits for a button answers it with no. */
  const dropPrompts = (keepMoves = false): void => {
    for (const dropped of prompts.splice(0)) {
      if (keepMoves && (dropped.prompt as Prompt & MoveQuestion).moves) prompts.push(dropped);
      else if (dropped.waits.kind === 'call') dropped.waits.answer(false, false);
    }
  };

  async function ask(wanted: Persona, forFriend: boolean, asked: StartWish = {}): Promise<void> {
    // Whose instance it becomes is noted when it stands.
    const wish: StartWish = forFriend && friend ? { ...asked, for: friend.key } : asked;
    try {
      // The other player talks to it all the same; it asks its owner before each command.
      if (forFriend && wanted.id === ASSISTANT_ID) throw new Error('your assistant asks you itself');
      const persona = ownRecipe(wanted, wish.instance);
      if (!persona) throw new Error('turn Personas on first');
      const why = checkPersona(persona);
      if (why !== null) throw new Error(why);
      const digest = await versionOf(persona);
      // Without a friend there is nobody to lend to.
      const peer: Person | null = forFriend ? friend : { key: SELF, name: 'you' };
      if (!peer) throw new Error('the other player is not here');
      if (!usesOurs(persona)) throw new Error('it uses nothing of yours');
      if (forFriend && !ours(persona.agent.owner) && !covered(persona)) throw new Error('you do not share that with them');
      const bySharing = forFriend && covered(persona);
      if (bySharing || allows(persona.id, digest, peer.key)) {
        if (ours(persona.agent.owner)) await start(persona, !forFriend, bySharing ? { ...wish, shared: true } : wish);
      } else if (!prompts.some(({ waits }) => waits.kind === 'persona' && waits.peer.key === peer.key && waits.digest === digest)) {
        // Asked once, however often the button is pressed.
        pushPrompt(describe(persona, peer), { kind: 'persona', persona, digest, peer, wish });
      }
    } catch (err) {
      notice(`Not asked: ${reason(err)}.`);
    }
    tellState();
    tellPrompt();
  }

  const answer = async (id: number, allow: boolean, session: boolean, mode: string | null = null): Promise<void> => {
    // Only the one that is shown: a press that was meant for another does nothing.
    if (prompts[0]?.prompt.id !== id) {
      tellState();
      return tellPrompt();
    }
    const { waits } = prompts.shift()!;
    if (waits.kind === 'call') waits.answer(allow, session);
    else if (allow) {
      // Only one of the modes its agent has: the window that was answered is where it was chosen.
      const known = mode !== null && ours(waits.persona.agent.owner) && (opts.modesOf?.(waits.persona.agent.offer) ?? []).some((m) => m.id === mode);
      await grant(waits.persona, waits.digest, waits.peer, session, known ? mode : null);
      if (ours(waits.persona.agent.owner)) await start(waits.persona, waits.peer.key === SELF, waits.wish);
    }
    tellState();
    tellPrompt();
  };

  const modeQuestion = (name: string, whom: string, choice: PermissionChoice): Prompt => ({
    id: 0,
    kind: 'call',
    title: `Let "${name}" run in the mode "${choice.name}"?`,
    lines: [`For: ${whom}.`],
    detail: confirmWords(choice, 'this persona').replace(/ Turn it on\?$/, ''),
    warnings: ['Change it any time under Personas, on its Allowed tab.'],
  });

  /** The mode of that id among those the persona's agent has; null where it has none such. */
  const choiceOf = (personaId: string, mode: string, on?: string): PermissionChoice | null => {
    const persona = personaId === ASSISTANT_ID ? assistant() : running.find((r) => r.persona.id === personaId)?.persona;
    const offer = on ?? persona?.agent.offer;
    return (offer === undefined ? undefined : opts.modesOf?.(offer).find((m) => m.id === mode)) ?? null;
  };

  /**
   * The switch on the Assistant's own page is for what it is now. Where that was not allowed yet, the owner's
   * yes to the question allows it as well: it is asked in the window only they can press.
   */
  const setAssistantMode = async (on: boolean, mode: string): Promise<void> => {
    const helper = assistant();
    if (!helper || checkPersona(helper) !== null) return;
    const digest = await versionOf(helper);
    if (grants.has(approvalKey(SELF, ASSISTANT_ID, digest))) return setGrantMode({ type: 'persona.permissions', persona_id: ASSISTANT_ID, digest, peer: SELF, on, mode });
    const choice = on ? choiceOf(ASSISTANT_ID, mode) : null;
    if (!choice || !(await askCall(modeQuestion(helper.name, 'you', choice))).allow) return;
    await grant(helper, digest, { key: SELF, name: 'you' }, false, choice.id);
    opts.stage?.syncModes?.();
    tellState();
  };

  const setGrantMode = async (frame: SetPermissionsFrame): Promise<void> => {
    const wanted = frame.mode ?? CLASSIFIER_MODE;
    if (frame.persona_id === ASSISTANT_ID && frame.digest === '') return setAssistantMode(frame.on, wanted);
    const key = approvalKey(frame.peer, frame.persona_id, frame.digest);
    const existing = grants.get(key);
    if (!existing || existing.digest.startsWith(movesDigest(''))) return;
    const apply = async (mode: string | null): Promise<void> => {
      const current = grants.get(key);
      if (!current) return;
      const { auto_approve: _old, mode: _prev, ...rest } = current;
      const updated = mode !== null ? { ...rest, mode } : rest;
      grants.set(key, updated);
      if (!updated.session) {
        const { session: _session, ...record } = updated;
        await stored(() => opts.storage.put('approvals', key, record));
      }
      // The one that runs follows it now, not at its next turn.
      opts.stage?.syncModes?.();
      tellState();
    };
    if (!frame.on) return apply(null);
    const choice = choiceOf(frame.persona_id, wanted, frame.offer);
    if (!choice) return;
    // One that asks about everything, or only plans, needs no question.
    if (!choice.confirm) return apply(permissionKind(choice.id) === 'plans' ? choice.id : null);
    const whom = existing.peer_key === SELF ? 'you' : (existing.peer_name ?? existing.peer_key.slice(0, 6));
    if ((await askCall(modeQuestion(existing.persona_name ?? existing.persona_id, whom, choice))).allow) await apply(choice.id);
  };

  // --- What the Assistant runs on.

  const pickOf = (raw: AssistantFrame['agent']): AssistantFrame['agent'] | null => {
    const { offer, model, effort } = (raw ?? {}) as Partial<AssistantFrame['agent']>;
    if (typeof offer !== 'string' || !plain(offer, 24)) return null;
    if (model !== undefined && (typeof model !== 'string' || model === '' || model.length > 160 || /\p{Cc}/u.test(model))) return null;
    if (effort !== undefined && !isEffort(effort)) return null;
    return { offer, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) };
  };

  /**
   * The owner chose what their Assistant runs on. It is kept for the next one that is started; one that stands
   * on the same agent takes the model and effort now, where its agent can change them as it runs.
   */
  const retune = async (raw: AssistantFrame['agent']): Promise<void> => {
    const pick = pickOf(raw);
    if (!pick || !opts.setAssistant) return;
    await opts.setAssistant(pick);
    const to: Persona['agent'] | undefined = assistant()?.agent;
    const asked: Array<Promise<boolean>> = [];
    for (const r of running) {
      const { offer, model, effort } = r.persona.agent;
      if (!to || r.persona.id !== ASSISTANT_ID || r.convo === undefined || offer !== to.offer) continue;
      if (model === to.model && effort === to.effort) continue;
      asked.push(opts.stage?.retune?.(r.convo, { model: to.model, effort: to.effort }) ?? Promise.resolve(false));
      r.persona = { ...r.persona, agent: to };
    }
    // Shown as chosen at once: one that is in a turn answers only when the turn has ended, and takes it then.
    tellOffers();
    tellState();
    if ((await Promise.all(asked)).includes(false)) notice('The Assistant in the room takes that when it next starts: its agent cannot change it while it runs.');
  };

  const people = (self: string, peer: Person | undefined): void => {
    const next = peer && peer.key !== self && peer.key !== SELF ? peer : null;
    const left = friend !== null && next?.key !== friend.key;
    own = self;
    friend = next;
    if (left) {
      endSession();
      dropPrompts(true);
      for (const [req, done] of borrows) done({ req, ok: false, error: 'the other player left' });
    }
    stopUnallowed();
    tellState();
    tellPrompt();
  };

  const say = (id: string, raw: string, instance?: string, own?: boolean): void => {
    const text = raw.trim().slice(0, MAX_SAY_TEXT);
    if (text === '') return;
    // Whatever stands in the room hears both players. The other one names the persona, and the instance they spoke to if
    // they did; else one of their own, else the one that has stood longest.
    const those = running.filter((r) => r.persona.id === id);
    const found = those.find((r) => r.convo === instance) ?? (own ? undefined : those.find((r) => guests.of(r.convo) !== undefined)) ?? those[0];
    if (!found || !friend) return notice(`What ${own ? 'you' : 'the other player'} said to a persona was not passed on: it is not in the room any more.`);
    // Whose turn it is, is noted when the turn begins (`setTurnBy`): this may wait behind the owner's.
    if (found.convo !== undefined) opts.stage?.say(found.convo, text, own ? undefined : line(friend.name, 40));
  };

  // --- What the friend's persona borrows from here.

  /** Waits for the owner's press on a call's question; no press in time is a no. */
  const askCall = async (prompt: Prompt): Promise<{ allow: boolean; session: boolean }> => {
    let done: (allow: boolean, session: boolean) => void = () => {};
    const answered = new Promise<{ allow: boolean; session: boolean }>((resolve) => (done = (allow, session) => resolve({ allow, session })));
    const id = pushPrompt(prompt, { kind: 'call', answer: done });
    const timer = setTimeout(() => done(false, false), PROMPT_TIMEOUT_MS);
    tellPrompt();
    const allowed = await answered;
    clearTimeout(timer);
    const at = prompts.findIndex((p) => p.prompt.id === id);
    if (at >= 0) prompts.splice(at, 1);
    tellPrompt();
    return allowed;
  };

  const lendChecked = async (persona: Persona, call: LendCall): Promise<Omit<Lent, 'req' | 'ok'>> => {
    const why = checkPersona(persona);
    if (why !== null) throw new Error(why);
    const to = friend;
    if (!to) throw new Error('they do not know you there');
    /** Asked again after every wait: it may be taken back or the friend gone meanwhile. */
    const kind = call.kind === 'speak' ? 'tts' : 'tool';
    const stillAllowed = (): void => {
      if (friend?.key !== to.key || !shares.isShared(kind, call.offer)) throw new Error('its owner does not share that');
    };
    stillAllowed();
    const lender = opts.lender;
    if (!lender) throw new Error('nothing is offered there');
    if (call.kind === 'speak') {
      const pick = persona.voice;
      if (!pick || !ours(pick.owner) || pick.offer !== call.offer || pick.voice !== call.voice) throw new Error('the persona does not speak with that');
      if (!offered().voices.some((v) => v.id === call.offer)) throw new Error('that voice is not offered');
      return lender.speak(call.offer, call.voice, utf16Prefix(call.text, MAX_SPOKEN_CHARS));
    }
    const { offer, tool, args } = call;
    if (!persona.mcp.some((m) => ours(m.owner) && m.offer === offer && m.tools.includes(tool))) throw new Error('the persona does not have that tool');
    if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Error('the arguments are not an object');
    const source = offered().mcp.find((m) => m.id === offer && m.tools.some((t) => t.name === tool));
    if (!source) throw new Error('that tool is not on offer');
    if (!shares.runsUnasked('friend', 'tool', offer) && lender.unasked?.(offer, tool) !== true) {
      const { allow } = await askCall({
        id: 0,
        kind: 'call',
        title: `Let "${persona.name}" use ${tool}?`,
        lines: [`Of ${line(source.name, 80)}, asked for by the persona of ${friendName(to)}.`],
        detail: JSON.stringify(args, null, 2).slice(0, 2000),
        warnings: [],
      });
      if (!allow) throw new Error('the owner of the tool did not allow it');
      stillAllowed();
    }
    return { text: (await lender.tool(offer, tool, args as Record<string, unknown>)).slice(0, MAX_LENT_TEXT) };
  };

  const lend = async (req: string, persona: Persona, call: LendCall): Promise<void> => {
    let lent: Lent;
    try {
      lent = { ...(await lendChecked(persona, call)), req, ok: true };
    } catch (err) {
      lent = { req, ok: false, error: reason(err) };
    }
    emit({ type: 'persona.lent', lent });
  };

  // --- What the personas that run here have.

  /** Asks the friend's page, through our own. */
  const borrow = (persona: Persona, call: LendCall): Promise<Lent> =>
    new Promise((resolve, reject) => {
      if (!friend || disposed) return reject(new Error('the player who offers it is not here'));
      const req = `b${++serial}`;
      const done = (lent: Lent): void => {
        clearTimeout(timer);
        borrows.delete(req);
        if (lent.ok) resolve(lent);
        else reject(new Error(lent.error?.slice(0, 500) ?? 'it was refused'));
      };
      const timer = setTimeout(() => done({ req, ok: false, error: "the other player's bridge did not answer" }), BORROW_TIMEOUT_MS);
      borrows.set(req, done);
      emit({ type: 'persona.borrow', req, persona, call });
    });

  const of = (convo: string): Running | null => running.find((r) => r.convo === convo) ?? null;

  const picked = (persona: Persona): Array<{ name: string; borrowed: boolean; offer: string; tool: string }> =>
    persona.mcp.flatMap((pick) =>
      sortedSet(pick.tools).flatMap((tool) => {
        const borrowed = !ours(pick.owner);
        const name = toolName(borrowed, pick.offer, tool);
        return name === null ? [] : [{ name, borrowed, offer: pick.offer, tool }];
      }),
    );

  const failed = (err: unknown): McpToolResult => ({ content: [{ type: 'text', text: reason(err) }], isError: true });
  const succeeded = (text: string): McpToolResult => ({ content: [{ type: 'text', text }] });

  /** A persona's instance is given a name, or older conversations are given to a persona. */
  const relabel = async (frame: RenameFrame | AdoptFrame): Promise<void> => {
    if (frame.type === 'persona.rename') opts.stage?.rename?.(frame.instance, line(frame.name, MAX_NAME));
    else {
      const persona = ownRecipe(frame.persona);
      if (persona && checkPersona(persona) === null) opts.stage?.adopt?.(persona.agent.offer, persona, await versionOf(persona));
    }
    tellState();
  };

  const handle = async (frame: PageMessage): Promise<void> => {
    if (disposed) return;
    // Only this page's own window sends it: it is not among the `persona.*` frames of linkFrames.ts.
    const raw = frame as unknown as ForgetFrame | SetPermissionsFrame;
    if (raw.type === 'persona.forget') {
      // Gone already is as good: the notes' change tells the page.
      if (opts.memory?.all().some((m) => m.convo === raw.instance && m.notes.some((n) => n.name === raw.note))) opts.memory.remove(raw.instance, raw.note);
      return;
    }
    const gone = frame as unknown as DeleteFrame | ResetFrame;
    if (gone.type === 'persona.delete' || gone.type === 'persona.reset') {
      const only = gone.type === 'persona.delete' ? gone.instance : undefined;
      // Deleted first: one that is put away first is closed, and so no longer known to have a body or a place.
      opts.stage?.forget?.(only);
      for (const r of [...running]) if (only === undefined || r.convo === only) takeOff(r);
      return tellState();
    }
    const guest = frame as unknown as GuestFrame;
    if (guest.type === 'persona.guest') return guests.handle(guest);
    const own = frame as unknown as RenameFrame | AdoptFrame;
    if (own.type === 'persona.rename' || own.type === 'persona.adopt') return relabel(own);
    const runsOn = frame as unknown as AssistantFrame;
    if (runsOn.type === 'persona.assistant') return retune(runsOn.agent);
    if (raw.type === 'persona.permissions') {
      // Not awaited: turning it on waits for a press that arrives as a later frame on this queue.
      void setGrantMode(raw);
      return;
    }
    switch (frame.type) {
      case 'persona.people':
        return people(frame.self, frame.peer);
      case 'persona.ask':
        return ask(frame.persona, frame.for_friend);
      case 'persona.answer':
        return answer(frame.id, frame.allow, frame.session, (frame as AnswerFrame).mode ?? null);
      case 'persona.revoke': {
        const key = approvalKey(frame.peer, frame.persona_id, frame.digest);
        grants.delete(key);
        stopUnallowed();
        tellState();
        return stored(() => opts.storage.delete('approvals', key));
      }
      case 'persona.start': {
        const { fresh, instance, refresh, bring, quiet } = frame as StartFrame;
        const wish: StartWish = { ...(fresh ? { fresh } : {}), ...(instance !== undefined ? { instance } : {}), ...(quiet ? { quiet } : {}) };
        // A successor is a new conversation, whatever else was asked.
        return start(frame.persona, true, refresh === undefined ? wish : { fresh: true, refresh, ...(bring ? { bring } : {}) });
      }
      case 'persona.stop': {
        const { persona_id: id, instance } = frame as StopFrame;
        for (const r of running.filter((r) => r.persona.id === id && (instance === undefined || r.convo === instance))) takeOff(r);
        return tellState();
      }
      case 'persona.say':
        return say(frame.persona_id, frame.text, (frame as SayFrame).instance, (frame as SayFrame).own);
      case 'persona.lend':
        // Not awaited: it may wait for a press, which arrives as a later frame.
        void lend(frame.req, frame.persona, frame.call);
        return;
      case 'persona.borrowed':
        borrows.get(frame.lent.req)?.(frame.lent);
        return;
      default:
        return;
    }
  };

  const guests = createGuestInstances({
    shares,
    stage: opts.stage,
    friend: () => friend,
    ask: (persona, wish) => ask(persona, true, wish),
    takeOff: (convo) => {
      for (const r of running.filter((r) => r.convo === convo)) takeOff(r);
    },
    tellState,
    emit: (message) => emit(message as unknown as BridgeMessage),
  });

  const load = async (): Promise<void> => {
    try {
      for (const a of (await opts.storage.list('approvals')) as Approval[]) {
        grants.set(approvalKey(a.peer_key, a.persona_id, a.digest), { ...a, session: false });
      }
    } catch (err) {
      console.warn('[vr-lobby] the approvals cannot be read, so nothing is allowed yet:', err);
    }
    if (disposed) return;
    opts.callbacks.onPersonaBridge?.(true);
    tellOffers();
    tellState();
  };

  const unwatch = opts.memory?.onChange(() => tellState());

  // A service that is no longer shared stops what only that share allowed.
  const unshare = shares.subscribe(() => {
    stopUnallowed();
    // "Decides routine things itself" of an agent may have been switched.
    opts.stage?.syncModes?.();
    tellState();
  });

  /** Frames are taken one after another, after the approvals are read. */
  let queue = load();

  return {
    sendPersona(frame) {
      if (disposed || !frame.type.startsWith('persona.')) return false;
      // A photo and a persona's words wait for nothing that is under way.
      if (frame.type === 'persona.photo') opts.photo?.(frame.persona_id, frame.photo);
      else if (frame.type === 'persona.told') opts.told?.(frame.to, frame.told);
      else queue = queue.then(() => handle(frame)).catch((err: unknown) => console.warn('[vr-lobby] a persona frame failed:', err));
      return true;
    },

    moves,

    summon(waitedMs) {
      if (disposed) return Promise.resolve({ why: 'The bridge is gone.' });
      const asked = queue.then(() => summon(waitedMs));
      queue = asked.then(() => undefined).catch((err: unknown) => console.warn('[vr-lobby] the Assistant could not be called:', err));
      return asked;
    },

    refresh() {
      tellOffers();
      // The conversations may have been read only now. Told only then: this is asked for often.
      if (JSON.stringify(opts.stage?.putAway?.() ?? []) !== toldPutAway || JSON.stringify(assistant()) !== toldAssistant) tellState();
    },

    of(convo) {
      const found = of(convo);
      return found ? { persona: found.persona, digest: found.digest } : null;
    },

    voiceOffer(convo) {
      const pick = of(convo)?.persona.voice;
      return pick && ours(pick.owner) ? pick.offer : null;
    },

    hasVoice(convo, voice) {
      const pick = of(convo)?.persona.voice;
      return Boolean(pick && (ours(pick.owner) || voice === undefined));
    },

    speak(convo, text, voice) {
      const persona = of(convo)?.persona;
      const pick = persona?.voice;
      if (!persona || !pick) return null;
      if (!ours(pick.owner)) {
        // Its owner makes only the voice they allowed, so another one is this player's usual source.
        if (voice !== undefined) return null;
        return borrow(persona, { kind: 'speak', offer: pick.offer, ...(pick.voice !== undefined ? { voice: pick.voice } : {}), text });
      }
      const lender = opts.lender;
      if (!lender) return Promise.reject(new Error('that voice is not offered'));
      return lender.speak(pick.offer, voice ?? pick.voice, text).then((sound) => ({ ...sound, req: '', ok: true }));
    },

    tools(convo) {
      const persona = of(convo)?.persona;
      if (!persona) return [];
      const offers = offered();
      return picked(persona).flatMap(({ name, borrowed, offer, tool }): McpToolDefinition[] => {
        if (borrowed) {
          return [{ name, description: "A tool of the other player's. Its owner may be asked before it runs.", inputSchema: { type: 'object' } }];
        }
        const source = offers.mcp.find((m) => m.id === offer);
        const found: ToolOffer | undefined = source?.tools.find((t) => t.name === tool);
        if (!source || !found) return [];
        return [{ name, description: `(${source.name}) ${found.description}`, inputSchema: found.input_schema as Record<string, unknown> }];
      });
    },

    callTool(convo, name, args) {
      if (!name.includes(SEPARATOR)) return null;
      const persona = of(convo)?.persona;
      const found = persona && picked(persona).find((p) => p.name === name);
      if (!persona || !found) return Promise.resolve(failed('this persona does not have that tool'));
      const { borrowed, offer, tool } = found;
      if (borrowed) {
        return borrow(persona, { kind: 'tool', offer, tool, args }).then((lent) => succeeded(lent.text ?? ''), failed);
      }
      const lender = opts.lender;
      if (!lender || !offered().mcp.some((m) => m.id === offer && m.tools.some((t) => t.name === tool))) {
        return Promise.resolve(failed('that tool is not on offer'));
      }
      return lender.tool(offer, tool, args).then(succeeded, failed);
    },

    modeOf(convo) {
      const entry = of(convo);
      if (!entry) return null;
      const speaker = turnBy.get(convo) ?? SELF;
      // The agent's switch under All settings, Services: its `auto` mode, where it has one.
      if (shares.runsUnasked(speaker === SELF ? 'mine' : 'friend', 'agent', entry.persona.agent.offer)) return CLASSIFIER_MODE;
      const own = modeOfGrant(grants.get(approvalKey(SELF, entry.persona.id, entry.digest)));
      if (own === null || speaker === SELF) return own;
      // A turn of the friend's: only where the owner chose a mode for them as well as for themselves.
      return modeOfGrant(grants.get(approvalKey(speaker, entry.persona.id, entry.digest)));
    },

    setTurnBy(convo, player) {
      // A friend who has left again has no grant here: their turn asks.
      if (player === 'friend') turnBy.set(convo, friend?.key ?? 'friend');
      else turnBy.delete(convo);
    },

    dispose() {
      if (disposed) return;
      unwatch?.();
      unshare();
      dropPrompts();
      for (const [req, done] of borrows) done({ req, ok: false, error: 'the bridge is gone' });
      // Left in the room, not put away: they stand again for the next page.
      running.length = 0;
      endSession();
      emit({ type: 'persona.prompt', prompt: null });
      disposed = true;
      opts.callbacks.onPersonaBridge?.(false);
    },
  };
}
