/**
 * Personas on the page (docs/PERSONAS.md): keeps the shared recipes, talks to the other player's page
 * and to the own bridge, and shows the windows. The bridge enforces every approval; this page only
 * carries the questions and the owner's answers, and an answer comes from a press on the prompt window
 * alone, which no agent can reach.
 */
import * as THREE from 'three';
import { asGuest, guestActing } from '../ui/guest.ts';
import { UiWindows } from '../ui/windows.ts';
import type { BridgeMessage, Grant, PageMessage, Persona, Prompt } from '../world/linkFrames.ts';
import { createGuestControl } from './guestControl.ts';
import type { GuestInstance, HistoryMessage } from './guestInstances.ts';
import { agentSetup } from './agentSetup.ts';
import { pressRoster, rosterOf, type RosterVerb } from './roster.ts';
import { ACTIVITY_PAGE } from './view/activity.ts';
import { MAX_OWN_CHARACTER, readInstructions, writeInstructions, type Instructions } from './character.ts';
import type { FieldInput } from './field.ts';
import { applyGuppiTemplate, createGuppiPersona, GUPPI_DEFAULT_ROOM_TOOLS, isGuppiPersona, pickGuppiVoice } from './guppiTemplate.ts';
import type { PersonKey } from './identity.ts';
import { ASSISTANT_ID } from './instances.ts';
import type {
  AdoptFrame,
  AnswerFrame,
  ApprovalPromptExt,
  AssistantFrame,
  DeleteFrame,
  ForgetFrame,
  InstanceState,
  PersonaV2,
  RenameFrame,
  ResetFrame,
  SayFrame,
  SetPermissionsFrame,
  StartFrame,
  StartWish,
  StopFrame,
} from './instances.ts';
import { PaceError, type Line } from './paced.ts';
import { createPersonaPeer, type PersonaChunk, type PersonaPeer } from './peer.ts';
import { PersonaStore, type Storage } from './store.ts';
import { shares } from '../store/sharing.ts';
import { block, downgradeOffersV1, downgradePersonaV1, line, MAX_INSTRUCTIONS, MAX_NAME, MAX_SAY, readEntry, readOffers, readPersona, type PeerMessage } from './types.ts';
import { CLIP_RATE } from '../audio/clip.ts';
import { threadOf, threadState, type ThreadPuppets } from './threadPuppets.ts';
import { createVoiceHearer, createVoiceSender, MAX_VOICE_SEC } from './voiceRelay.ts';
import type { TalkStream } from '../world/agentTalk.ts';
import type { FriendListener } from '../world/talkAim.ts';
import { services, sharedOffers, STT_PREFIX, type Named } from '../services/store.ts';
import { personaDefaults, readStt } from '../services/peer.ts';
import { approvalWindow, loadAssistantPage, personaPanel, type FieldId, type PanelActions, type PanelModel } from './view.ts';

/** The prompt's buttons work only after this long, so that a press that was on its way does nothing. */
export const ARM_MS = 1200;
const MAX_LINES = 6;
/** As long as a variable's value may be typed, and how far back a filtered log looks. */
const MAX_VARIABLE = 16_000;
const MAX_ACTIVITY_READ = 1000;
const FIELD_LABELS: Record<FieldId, string> = {
  name: "the persona's name",
  character: "the persona's character",
  instructions: "the persona's instructions",
  say: 'your words to the persona',
  instance_name: "this one's name",
  told_all: 'your instructions for all personas',
  told_program: 'your instructions for this program',
  var_name: "the variable's name",
  var_value: "the variable's value",
};
/** More than a bridge runs at once, for the list the other player's page sends. */
const MAX_THEIR_RUNNING = 24;
const PANEL = 'personas';
const PROMPT = 'approval';

export interface PersonaOptions {
  /** The puppet in the room that is the body of this conversation. */
  bodyOf?: (convo: string) => string | undefined;
  /** The puppets of this player's agents that are no personas, which the friend speaks to as well. */
  threads?: ThreadPuppets;
  /** The own bridge, writing down speech; null when it cannot. */
  listen?: (stt?: string) => TalkStream | null;
  /** This player's speech to text that the friend may use. */
  stt?: () => Named[];
  scene: THREE.Scene;
  head: () => { pos: THREE.Vector3; forward: THREE.Vector3 };
  key: Promise<PersonKey>;
  storage: Storage | null;
  field: FieldInput;
  /** Sends a control message to the other player. */
  sendPeer: (chunk: PersonaChunk) => void;
  /** The queue sendPeer goes into, so that what is large does not fill it. */
  peerLine?: Line;
  fingerprints: () => string[];
  /** The other player's name as the lobby knows it. */
  friendName: () => string;
  /** To the own bridge; false when it is not connected or does not know personas. */
  sendBridge: (frame: PageMessage) => boolean;
  /** Words for this player: a caption, also in VR. */
  say: (text: string) => void;
  /** What a persona of the friend's says: over its puppet, `body`, where it has one here. `named` says who it is from. */
  friendAgentSays: (body: string | undefined, text: string, named: string) => void;
  /** The approval question came up, or went: the page asks one question of its player at a time. */
  onQuestion?: (up: boolean) => void;
  /** Opens the Voice recorder window. */
  recordVoice?: () => void;
  now?: () => number;
}

const newId = (): string => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');

const clampRange = (text: string, range: readonly [number, number]): readonly [number, number] => {
  const len = text.length;
  const clamp = (n: number): number => Math.min(len, Math.max(0, Math.round(n)));
  const a = clamp(range[0]);
  const b = clamp(range[1]);
  return a <= b ? [a, b] : [b, a];
};

export function createPersonas(opts: PersonaOptions) {
  const now = opts.now ?? (() => performance.now());
  const store = new PersonaStore(opts.storage);
  // The player's own settings, stored keys included, so they show them to the friend by hand; the friend then uses
  // them too (ui/guest.ts).
  const windows = new UiWindows(undefined, undefined, undefined, undefined, () => opts.field.ownerBusy());
  /** A set of its own: no agent's window op reaches it, and it takes the pointer first. */
  const prompts = new UiWindows(undefined, undefined, { frame: 'approval' });
  opts.scene.add(windows.group, prompts.group);

  let me: PersonKey | null = null;
  let peer: PersonaPeer | null = null;
  let connected = false;
  let armedAt = Infinity;
  /** The friend's page compares what is kept with ours. */
  let compared = false;
  let prompt: (Prompt & ApprovalPromptExt) | null = null;
  /** The permission mode chosen in the approval window that is up; null: it asks. */
  let promptMode: string | null = null;
  const model: PanelModel = {
    screen: { at: 'list' },
    me: null,
    friend: null,
    bridge: false,
    mine: null,
    theirs: null,
    assistant: null,
    assistantMode: null,
    modes: {},
    personas: store.list(),
    running: [],
    putAway: null,
    memories: null,
    approvals: [],
    friendRunning: [],
    yours: null,
    theirChat: null,
    granted: [],
    field: null,
    say: '',
    lines: [],
    notice: '',
    inspection: null,
    activity: [],
    activityMore: false,
    wire: [],
    draft: { name: '', value: '' },
  };

  const headNow = () => {
    const { pos, forward } = opts.head();
    return { head: pos, forward };
  };

  const render = (): void => {
    model.personas = store.list();
    model.inspection = inspected();
    if (windows.has(PANEL)) windows.show(PANEL, personaPanel(model, actions), { ...headNow(), onSelect: () => commitField() });
  };

  /** How the persona on screen is set up, where the page hosts its agent itself. */
  const inspected = (): PanelModel['inspection'] => {
    const at = model.screen;
    if (at.at !== 'inspect') return null;
    const persona = store.get(at.id);
    return persona ? (agentSetup()?.inspect(persona, at.convo) ?? null) : null;
  };
  /** Reads what the screen shows that is not in memory, and then draws it again. */
  let readings = 0;
  let unheard: (() => void) | null = null;
  const read = (): void => {
    const setup = agentSetup();
    const at = model.screen;
    unheard?.();
    unheard = null;
    if (!setup || (at.at !== 'inspect' && at.at !== 'activity')) return;
    const reading = ++readings;
    const current = (): boolean => reading === readings && model.screen === at;
    if (at.at === 'inspect') {
      void setup.load().then(() => {
        if (current()) render();
      });
      return;
    }
    const fetch = (): void => {
      // One more than shown, to know whether there are older ones; of every kind, as a chip picks of them.
      const limit = at.show === 'all' ? at.limit + 1 : MAX_ACTIVITY_READ;
      void setup.activity(limit).then((lines) => {
        if (!current()) return;
        model.activity = lines;
        model.activityMore = at.show === 'all' && lines.length > at.limit;
        model.wire = [...setup.wire()];
        render();
      });
    };
    unheard = setup.onActivity(() => {
      activityDue = true;
    });
    refetch = fetch;
    fetch();
  };
  let refetch: () => void = () => {};
  let activityDue = false;
  let fetchedAt = 0;

  const forBridge = (p: PersonaV2): Persona => (model.putAway === null ? downgradePersonaV1(p) : p);
  const forPeer = (p: PersonaV2): PersonaV2 => (peer?.version === 1 ? downgradePersonaV1(p) : p);
  const forPeerOffers = () => {
    const offers = model.mine && sharedOffers(model.mine);
    return offers && peer?.version === 1 ? downgradeOffersV1(offers) : offers;
  };

  const renderPrompt = (fresh = false): void => {
    if (!prompt) return void prompts.close(PROMPT);
    const shown = prompt;
    const armed = now() >= armedAt;
    const modeControl = shown.can_choose_mode
      ? {
          modes: shown.modes,
          chosen: promptMode,
          set: (mode: string | null) => {
            if (!armed) return;
            promptMode = mode;
            renderPrompt();
          },
        }
      : undefined;
    const content = approvalWindow(shown, armed ? (allow, session) => answer(shown, allow, session) : undefined, modeControl);
    prompts.show(PROMPT, content, {
      ...headNow(),
      ...(fresh ? { place: 'front' as const } : {}),
      // The close button is a no.
      onClose: () => answer(shown, false, false),
    });
  };

  const answer = (to: Prompt & ApprovalPromptExt, allow: boolean, session: boolean): void => {
    if (prompt?.id !== to.id) return;
    // The close button is not held back: a no does no harm.
    if (allow && now() < armedAt) return;
    const frame: AnswerFrame = {
      type: 'persona.answer',
      id: to.id,
      allow,
      session,
      ...(allow && to.can_choose_mode && promptMode !== null ? { mode: promptMode } : {}),
    };
    opts.sendBridge(frame);
    prompt = null;
    promptMode = null;
    prompts.close(PROMPT);
    opts.onQuestion?.(false);
  };

  const tellPeople = (): void => {
    if (!me) return;
    opts.sendBridge({ type: 'persona.people', self: me.id, ...(model.friend ? { peer: model.friend } : {}) });
  };

  /** The puppets its instances stand as here, by which the friend knows whom they face. */
  const bodiesOf = (id: string): string[] =>
    model.running.flatMap((r) => {
      const body = r.id === id && r.convo !== undefined ? opts.bodyOf?.(r.convo) : undefined;
      return body === undefined ? [] : [body];
    });
  /**
   * Whether the friend's words reach a persona that runs here: they always do. Only a bridge that keeps the personas
   * itself, and so tells of no instances, takes them for those its owner allowed.
   */
  const hearsFriend = (id: string): boolean =>
    model.friend !== null && model.running.some((r) => r.id === id) && (model.putAway !== null || model.approvals.some((g) => g.persona_id === id && g.peer === model.friend!.key));
  let toldBodies = '';
  let bodiesAt = 0;
  const allBodies = (): string => `${model.running.map((r) => bodiesOf(r.id).join()).join(';')}|${threadState(opts.threads).key}`;

  const guests = createGuestControl({
    model,
    send: (message) => peer?.send(message),
    sendLarge: (message) => peer?.sendLarge(message),
    toHost: (frame) => void opts.sendBridge(frame as unknown as PageMessage),
    keep: (persona) => {
      if (persona.id !== ASSISTANT_ID && (!compared || !store.get(persona.id))) store.merge(persona);
    },
    forHost: (persona) => forBridge(persona),
    forPeer: (persona) => forPeer(store.get(persona.id) ?? persona),
    watching: () => windows.has(PANEL),
    render: () => render(),
    now: () => now(),
  });

  const yoursThere = (): { yours?: GuestInstance[] } => {
    const yours = guests.yours();
    return yours ? { yours } : {};
  };

  const tellFriendState = (): void => {
    if (!model.friend) return;
    toldBodies = allBodies();
    const threads = threadState(opts.threads);
    peer?.send({
      t: 'state',
      // Each persona once: the other player talks to a persona, and an older page knows no instances.
      running: model.running
        .filter((r, i) => model.running.findIndex((x) => x.id === r.id) === i)
        .map((r) => ({ ...r, bodies: bodiesOf(r.id) }))
        .concat(threads.running),
      // A page of before asks for the persona in its newest version, which may not be the one that runs.
      granted: model.running
        .filter((r) => hearsFriend(r.id))
        .flatMap((r) => [...new Set([r.rev, store.get(r.id)?.rev ?? r.rev])].map((rev) => ({ id: r.id, rev })))
        .concat(threads.granted),
      ...yoursThere(),
      parts: true,
    });
  };

  const sendServices = (): void => {
    peer?.send({ t: 'offers', offers: forPeerOffers() });
    peer?.send({ t: 'services', stt: opts.stt?.() ?? [] });
  };
  /** What the friend shares, for the settings menu and for dictation. */
  let theirStt: Named[] = [];
  const tellServices = (): void => {
    services.setFriend(model.friend ? { name: model.friend.name, offers: model.theirs, stt: theirStt } : null);
  };
  // Only a change of the choices is sent: the friend's own shares come through the same store.
  let toldChoices = JSON.stringify(services.choices);
  const unshare = services.subscribe(() => {
    const now = JSON.stringify(services.choices);
    if (now === toldChoices) return;
    toldChoices = now;
    sendServices();
    tellFriendState();
  });

  const sendEverything = (): void => {
    sendServices();
    for (const entry of shares('persona') ? store.all() : []) peer?.send({ t: 'def', persona: 'deleted' in entry ? entry : forPeer(entry) });
    tellFriendState();
  };

  const commitField = (silent = false): void => {
    const field = model.field;
    if (!field) return;
    model.field = null;
    opts.field.close();
    const screen = model.screen;
    const persona = screen.at === 'edit' ? store.get(screen.id) : null;
    if (field.id === 'instance_name' && screen.at === 'instance') {
      const frame: RenameFrame = { type: 'persona.rename', instance: screen.convo, name: line(field.value, MAX_NAME) };
      opts.sendBridge(frame as unknown as PageMessage);
    } else if (field.id === 'told_all' || field.id === 'told_program') {
      const program = model.inspection?.program ?? '';
      agentSetup()?.setInstruction(field.id === 'told_all' ? 'all' : 'program', program, block(field.value, MAX_INSTRUCTIONS));
    } else if (field.id === 'var_name') model.draft = { ...model.draft, name: field.value.replace(/[^A-Za-z0-9_]/g, '').slice(0, 128) };
    else if (field.id === 'var_value') model.draft = { ...model.draft, value: field.value };
    else if (field.id === 'say') model.say = line(block(field.value, MAX_SAY).replace(/\n/g, ' '), MAX_SAY);
    else if (persona && field.id === 'name') {
      const name = line(field.value, MAX_NAME) || persona.name;
      if (name !== persona.name) save({ ...persona, name });
    } else if (persona) {
      const typed = block(field.value, MAX_INSTRUCTIONS);
      rewrite(persona, field.id === 'character' ? { own: typed } : { task: typed });
    }
    if (!silent) render();
  };

  /** Changes a part of the instructions: the character or what it is there to do. */
  const rewrite = (persona: Persona, part: Partial<Instructions>): void => {
    const instructions = writeInstructions({ ...readInstructions(persona.instructions), ...part });
    if (instructions === persona.instructions) return;
    // Never cut short: the owner approves what they read.
    if (instructions.length > MAX_INSTRUCTIONS) return note('Its character and instructions are too long together. Shorten one of them.');
    save({ ...persona, instructions });
  };

  const save = (persona: PersonaV2): void => {
    // Stored first: with no friend there is nobody to send to, and `peer?.` skips its arguments too.
    const stored = store.put(persona);
    if (shares('persona')) peer?.send({ t: 'def', persona: forPeer(stored) });
  };

  /** How much the field of a part of the instructions takes: what the other part leaves of the whole. */
  const roomFor = (id: 'character' | 'instructions'): number => {
    const persona = model.screen.at === 'edit' ? store.get(model.screen.id) : null;
    const parts = readInstructions(persona?.instructions ?? '');
    // One letter of the part itself, so that what goes around it is counted too.
    const around = writeInstructions({ ...parts, [id === 'character' ? 'own' : 'task']: 'x' }).length - 1;
    const room = Math.max(0, MAX_INSTRUCTIONS - around);
    return id === 'character' ? Math.min(MAX_OWN_CHARACTER, room) : room;
  };

  /** Keeps the last few lines of each persona. */
  const addLine = (id: string, text: string): void => {
    const all = [...model.lines, { id, text }];
    model.lines = all.filter((l, i) => all.slice(i + 1).filter((later) => later.id === l.id).length < MAX_LINES);
  };

  const note = (text: string): void => {
    model.notice = text;
    opts.say(text);
    render();
  };

  const openPanel = (): void => {
    windows.show(PANEL, personaPanel(model, actions), { ...headNow(), place: 'front', onClose: () => commitField(), onSelect: () => commitField() });
  };

  /**
   * What the page's own host told of: conversations of no persona, which become instances of "Helper", and
   * instances that were in the room when the page was left, which come back.
   */
  /** The instances asked to come back, each with whether what it runs on was on offer then. */
  const restored = new Map<string, boolean>();
  const adopted = new Set<string>();
  let plain: readonly string[] = [];
  const takeUp = (): void => {
    // The host tells of them while the link is still coming up, when nothing can be sent to it. Asked then,
    // they would count as taken up and never come back; it tells again once the link is there.
    if (!model.bridge) return;
    for (const offer of plain) {
      if (adopted.has(offer) || !model.me || !model.mine?.agents.some((o) => o.id === offer)) continue;
      const id = `helper-${offer.toLowerCase().replace(/[^a-z0-9_-]/g, '')}`.slice(0, 24);
      let helper = store.get(id) as PersonaV2 | null;
      if (!helper) {
        if (store.full()) continue;
        save({ id, rev: 0, name: 'Helper', instructions: '', agent: { owner: model.me, offer }, room_tools: model.mine.room_tools.map((g) => g.id), mcp: [] });
        helper = store.get(id) as PersonaV2 | null;
      }
      if (!helper) continue;
      adopted.add(offer);
      const frame: AdoptFrame = { type: 'persona.adopt', persona: forBridge(helper) as PersonaV2 };
      opts.sendBridge(frame as unknown as PageMessage);
    }
    // In the order they were made, not the last changed first: what stands longest stays so (keys end in a number).
    const made = (instance: string): number => Number(instance.replace(/\D/g, '')) || 0;
    for (const x of [...(model.putAway ?? [])].sort((a, b) => made(a.instance) - made(b.instance))) {
      // A further bridge's agents are on offer only once it is reached, which may be after the first ask. That
      // one was refused then, so it is asked once more when the offer is there.
      const { offer, model: wanted } = x.persona.agent;
      const offered = model.mine?.agents.some((o) => o.id === offer && (wanted === undefined || o.models.includes(wanted))) ?? false;
      const askedWith = restored.get(x.instance);
      if (!x.live || askedWith === true || askedWith === offered) continue;
      restored.set(x.instance, offered);
      // Quietly: a reload is no time for a question or a notice.
      actions.start(x.persona, { instance: x.instance, quiet: true });
    }
  };

  const guppiDefaults = () => {
    const available = (model.mine ?? model.theirs)?.room_tools.map((g) => g.id) ?? [];
    const roomTools = available.length > 0 ? GUPPI_DEFAULT_ROOM_TOOLS.filter((g) => available.includes(g)) : [...GUPPI_DEFAULT_ROOM_TOOLS];
    const voiceSources = [
      ...(model.me && model.mine ? model.mine.voices.map((offer) => ({ owner: model.me!, offer })) : []),
      ...(model.friend && model.theirs ? model.theirs.voices.map((offer) => ({ owner: model.friend!.key, offer })) : []),
    ];
    return { roomTools, voice: pickGuppiVoice(voiceSources) };
  };

  const actions: PanelActions = {
    open(screen) {
      commitField();
      model.screen = screen;
      model.notice = '';
      render();
      read();
      if (screen.at === 'edit' && screen.id === ASSISTANT_ID) void loadAssistantPage().then(render);
    },
    create() {
      commitField();
      if (store.full()) return note('There are as many personas as there can be. Delete one first.');
      const { agent, voice } = personaDefaults({ me: model.me, mine: model.mine, friend: model.friend?.key ?? null, theirs: model.theirs });
      if (!agent) return note('Nothing to run it on yet: turn AI personas on under All settings, Personas.');
      const persona: PersonaV2 = {
        id: newId(),
        rev: 0,
        name: 'New persona',
        instructions: '',
        agent,
        ...(voice ? { voice } : {}),
        room_tools: (model.mine ?? model.theirs)?.room_tools.map((g) => g.id) ?? [],
        mcp: [],
      };
      save(persona);
      actions.open({ at: 'edit', id: persona.id });
    },
    createGuppi() {
      commitField();
      if (store.full()) return note('There are as many personas as there can be. Delete one first.');
      const chosen = personaDefaults({ me: model.me, mine: model.mine, friend: model.friend?.key ?? null, theirs: model.theirs });
      const { agent } = chosen;
      if (!agent) return note('Nothing to run it on yet: turn AI personas on under All settings, Personas.');
      const { roomTools, voice: guppiVoice } = guppiDefaults();
      const voice = chosen.voice ?? guppiVoice;
      const persona = createGuppiPersona({ id: newId(), agent, roomTools, ...(voice ? { voice } : {}) });
      save(persona);
      actions.open({ at: 'edit', id: persona.id });
    },
    updateFromGuppi(id) {
      commitField();
      const existing = store.get(id) as PersonaV2 | null;
      if (!existing) return;
      const { roomTools, voice } = guppiDefaults();
      const updated = applyGuppiTemplate(existing, { roomTools, ...(voice ? { voice } : {}) });
      const sameTools =
        updated.room_tools.length === existing.room_tools.length &&
        updated.room_tools.every((g, i) => g === existing.room_tools[i]);
      const sameVoice =
        updated.voice?.owner === existing.voice?.owner &&
        updated.voice?.offer === existing.voice?.offer &&
        updated.voice?.voice === existing.voice?.voice;
      if (
        updated.name === existing.name &&
        updated.instructions === existing.instructions &&
        updated.color === existing.color &&
        sameTools &&
        sameVoice
      ) {
        return note(`${existing.name} already matches the GUPPI template.`);
      }
      save(updated);
      const isRunning = model.running.some((r) => r.id === id);
      const voiceNote = updated.voice?.voice ? ` (voice: ${updated.voice.voice})` : '';
      note(
        isRunning
          ? `Updated ${updated.name} from template${voiceNote}. Press Refresh to apply to the running instance.`
          : `Updated ${updated.name} from template${voiceNote}.`,
      );
    },
    edit(persona) {
      // Of the Assistant only what it runs on is chosen, which its own host keeps: it is not among the personas.
      if (persona.id === ASSISTANT_ID) {
        const { owner: _owner, ...agent } = persona.agent;
        const frame: AssistantFrame = { type: 'persona.assistant', agent };
        return void opts.sendBridge(frame as unknown as PageMessage);
      }
      const before = store.get(persona.id);
      commitField();
      const now = store.get(persona.id);
      // `persona` was made from what was on screen, before the open field was written down: what that wrote stays.
      const typed =
        before && now ? { ...(now.name !== before.name ? { name: now.name } : {}), ...(now.instructions !== before.instructions ? { instructions: now.instructions } : {}) } : {};
      save({ ...persona, ...typed });
      render();
    },
    trait(id, preset, on) {
      commitField();
      const persona = store.get(id);
      if (!persona) return;
      const { presets } = readInstructions(persona.instructions);
      rewrite(persona, { presets: on ? [...presets, preset] : presets.filter((p) => p !== preset) });
      render();
    },
    remove(id) {
      commitField();
      const gone = store.remove(id);
      if (gone && shares('persona')) peer?.send({ t: 'def', persona: gone });
      if (model.running.some((r) => r.id === id)) opts.sendBridge({ type: 'persona.stop', persona_id: id });
      model.screen = { at: 'list' };
      render();
    },
    field(id: FieldId, value: string, selection?: readonly [number, number]) {
      // A field changes hands when the other of the two presses it: the owner takes it back, or the friend
      // gets one the owner left (the window holds their press off while the owner is at it).
      if (model.field && guestActing() === (opts.field.guestLabel() === null)) commitField();
      if (model.field?.id === id) {
        const next = clampRange(model.field.value, selection ?? [model.field.value.length, model.field.value.length]);
        const cur = model.field.selection;
        if (cur[0] === next[0] && cur[1] === next[1]) return;
        model.field = { ...model.field, selection: next };
        opts.field.setSelection(next[0], next[1]);
        render();
        return;
      }
      commitField(true);
      // Tapping Name selects the whole text so voice or keyboard typing replaces it cleanly.
      const initSel: readonly [number, number] = selection
        ? clampRange(value, selection)
        : id === 'name'
          ? [0, value.length]
          : [value.length, value.length];
      model.field = { id, value, selection: initSel };
      const max =
        id === 'name' || id === 'instance_name' ? MAX_NAME : id === 'say' ? MAX_SAY : id === 'var_name' ? 128 : id === 'var_value' ? MAX_VARIABLE
        : id === 'character' || id === 'instructions' ? roomFor(id) : MAX_INSTRUCTIONS;
      opts.field.open({
        value,
        max,
        label: FIELD_LABELS[id],
        selection: initSel,
        onChange: (next, sel) => {
          if (model.field?.id !== id) return;
          model.field = { id, value: next, selection: sel };
          render();
        },
        onSelection: (sel) => {
          if (model.field?.id !== id) return;
          const cur = model.field.selection;
          if (cur[0] === sel[0] && cur[1] === sel[1]) return;
          model.field = { ...model.field, selection: sel };
          render();
        },
        onDone: () => commitField(),
      });
      render();
    },
    clearField(id: FieldId) {
      if (model.field?.id !== id) return;
      model.field = { id, value: '', selection: [0, 0] };
      opts.field.clear();
      render();
    },
    doneField() {
      commitField();
    },
    start(persona, wish: StartWish = {}) {
      commitField();
      model.notice = '';
      // One that was put away comes back as it was; else the persona as it is now.
      const latest = wish.instance !== undefined ? persona : (store.get(persona.id) ?? persona);
      const frame: StartFrame = { type: 'persona.start', persona: forBridge(latest), ...wish };
      if (!opts.sendBridge(frame)) note('Your lobby bridge is not connected.');
    },
    stop(id, instance) {
      const frame: StopFrame = { type: 'persona.stop', persona_id: id, ...(instance !== undefined ? { instance } : {}) };
      opts.sendBridge(frame);
    },
    callAssistant() {
      const helper = model.assistant;
      if (helper && !model.running.some((r) => r.id === helper.id)) actions.start(helper);
    },
    ...(opts.recordVoice ? { recordVoice: opts.recordVoice } : {}),
    allowFriend(persona) {
      commitField();
      if (!opts.sendBridge({ type: 'persona.ask', persona: forBridge(store.get(persona.id) ?? persona), for_friend: true })) note('Your lobby bridge is not connected.');
    },
    askFriend(persona) {
      commitField();
      peer?.send({ t: 'ask', persona: forPeer(store.get(persona.id) ?? persona) });
      // In the window only: no caption for what the player just pressed.
      model.notice = `Asked ${model.friend?.name ?? 'your friend'}.`;
      render();
    },
    theirs(op, of) {
      commitField();
      guests.press(op, of);
    },
    send(persona, instance) {
      commitField();
      if (model.say === '') return;
      // The friend can press this on their picture of the window: their persona then hears its own player.
      const theirs = guestActing();
      peer?.send({ t: 'say', id: persona.id, text: model.say, ...(theirs ? { own: true as const } : {}), ...(instance === undefined ? {} : { instance }) });
      addLine(persona.id, `${theirs ? model.friend?.name : 'You'}: ${model.say}`);
      model.say = '';
      render();
    },
    revoke(grant: Grant) {
      opts.sendBridge({ type: 'persona.revoke', persona_id: grant.persona_id, digest: grant.digest, peer: grant.peer });
    },
    setPermissions(grant: Grant, mode: string | null, offer: string) {
      const frame: SetPermissionsFrame = { type: 'persona.permissions', persona_id: grant.persona_id, digest: grant.digest, peer: grant.peer, on: mode !== null, ...(mode !== null ? { mode } : {}), offer };
      opts.sendBridge(frame as unknown as PageMessage);
    },
    cleanUp(what, keepTemplates) {
      if (what === 'scratch') opts.sendBridge({ type: 'persona.reset' } satisfies ResetFrame as unknown as PageMessage);
      if (what === 'room') for (const id of new Set(model.running.map((r) => r.id))) actions.stop(id);
      if (what === 'personas') for (const p of store.list()) if (!keepTemplates || !isGuppiPersona(p)) actions.remove(p.id);
      if (what === 'approvals') for (const grant of model.approvals) actions.revoke(grant);
      actions.open({ at: 'cleanup', keepTemplates });
    },
    deleteInstance(instance) {
      const frame: DeleteFrame = { type: 'persona.delete', instance };
      // As `forget`: offered only where the page's own persona host told of instances.
      opts.sendBridge(frame as unknown as PageMessage);
    },
    draft(name, value) {
      commitField(true);
      model.draft = { name, value };
      render();
    },
    saveVariable(id) {
      commitField(true);
      const program = store.get(id) && model.inspection?.program;
      if (!program || model.draft.name === '') return render();
      agentSetup()?.setVariable(program, model.draft.name, model.draft.value);
      model.draft = { name: '', value: '' };
      render();
    },
    removeVariable(id, name) {
      commitField(true);
      const program = store.get(id) && model.inspection?.program;
      if (program) agentSetup()?.removeVariable(program, name);
      render();
    },
    forget(instance, note) {
      const frame: ForgetFrame = { type: 'persona.forget', instance, note };
      // Sent only where notes were told of, which the page's own persona host does and no bridge.
      opts.sendBridge(frame as unknown as PageMessage);
    },
  };

  /** Their page takes what is said to its personas while it is spoken; one that does not gets it whole. */
  let theyTakeParts = false;
  const voiceOut = createVoiceSender((message, signal) => {
    // Said as a dropped connection, which a recording for their persona waits out (voiceRelay.ts).
    if (!peer?.proven) throw new PaceError('dropped');
    return peer.sendLarge(message, signal);
  }, (signal) => (peer?.proven && theyTakeParts ? peer.sendLive(signal) : null));
  const voiceIn = createVoiceHearer({
    allowed: (id) => {
      if (id.startsWith(STT_PREFIX)) return model.friend !== null && services.isShared('stt', id.slice(STT_PREFIX.length));
      if (model.friend !== null && threadOf(opts.threads, id)) return true;
      return hearsFriend(id);
    },
    listen: (id) => opts.listen?.(id.startsWith(STT_PREFIX) ? id.slice(STT_PREFIX.length) : undefined) ?? null,
    say: (id, body, text) => {
      // Written down for their own dictation: it is nobody's here.
      if (id.startsWith(STT_PREFIX)) return;
      const thread = threadOf(opts.threads, id);
      // Only the friend comes this way: the request to the agent is signed as theirs.
      if (thread) return asGuest(() => opts.threads!.say(thread, text));
      // Which of several was spoken to is said only where instances are known of: an older bridge has one.
      const convo = model.putAway === null ? undefined : model.running.find((r) => r.id === id && r.convo !== undefined && opts.bodyOf?.(r.convo) === body)?.convo;
      const frame: SayFrame = { type: 'persona.say', persona_id: id, text: block(text, MAX_SAY), ...(convo === undefined ? {} : { instance: convo }) };
      opts.sendBridge(frame);
    },
    answer: (message) => peer?.send(message),
  });

  /** What was typed on their page, for a persona that runs here. */
  const passOnSaid = ({ id, text, own, instance }: Extract<PeerMessage, { t: 'say' }>): void => {
    if (typeof id !== 'string' || typeof text !== 'string') return;
    const frame: SayFrame = { type: 'persona.say', persona_id: id.slice(0, 24), text: block(text, MAX_SAY), ...(own === true ? { own } : {}), ...(typeof instance === 'string' ? { instance: instance.slice(0, 64) } : {}) };
    opts.sendBridge(frame);
  };

  const fromFriend = (message: PeerMessage): void => {
    switch (message.t) {
      case 'offers':
        model.theirs = message.offers === null ? null : readOffers(message.offers);
        tellServices();
        break;
      case 'services':
        theirStt = readStt(message.stt);
        tellServices();
        break;
      case 'def': {
        // A friend that compares what is kept says it that way (sync/), which keeps two edits apart.
        if (compared || !shares('persona')) break;
        const entry = readEntry(message.persona);
        if (entry && entry.id !== ASSISTANT_ID) store.merge(entry);
        break;
      }
      case 'state':
        model.friendRunning = Array.isArray(message.running)
          ? message.running.slice(0, MAX_THEIR_RUNNING).map((r) => ({
              id: String(r?.id),
              name: line(String(r?.name), MAX_NAME),
              rev: Number(r?.rev),
              // Said by a page that can hear the friend; an older one says none.
              ...(Array.isArray(r?.bodies) ? { bodies: r.bodies.slice(0, 16).map(String) } : {}),
            }))
          : [];
        model.granted = Array.isArray(message.granted)
          ? message.granted.slice(0, 200).map((g) => ({ id: String(g?.id), rev: Number(g?.rev) }))
          : [];
        guests.listed(message.yours);
        theyTakeParts = message.parts === true;
        break;
      case 'instance':
        return guests.wished(message);
      case 'chat':
        return guests.told(message);
      case 'ask': {
        const persona = readPersona(message.persona);
        if (!persona || persona.id === ASSISTANT_ID) return;
        if (!compared || !store.get(persona.id)) store.merge(persona);
        // The own bridge makes the question, from this persona: what is allowed is what is shown.
        opts.sendBridge({ type: 'persona.ask', persona: forBridge(persona), for_friend: true });
        break;
      }
      case 'say':
        return passOnSaid(message);
      case 'voice':
        void voiceIn.hear(message);
        return;
      case 'voice-part':
        voiceIn.part(message);
        return;
      case 'heard':
        voiceOut.answered(message);
        return;
      case 'line': {
        if (typeof message.text !== 'string' || typeof message.name !== 'string') return;
        const text = `${line(message.name, MAX_NAME)}: ${block(message.text, MAX_SAY)}`;
        const id = String(message.id).slice(0, 24);
        addLine(id, text);
        const body = model.friendRunning.find((r) => r.id === id)?.bodies?.[0];
        opts.friendAgentSays(body, block(message.text, MAX_SAY), text);
        break;
      }
      case 'borrow': {
        const persona = readPersona(message.persona);
        if (!persona || typeof message.req !== 'string') return;
        const sent = opts.sendBridge({ type: 'persona.lend', req: message.req, persona: forBridge(persona), call: message.call });
        if (!sent) peer?.send({ t: 'lent', req: message.req, ok: false, error: 'their lobby bridge is not connected' });
        return;
      }
      case 'lent': {
        const { t: _, ...lent } = message;
        opts.sendBridge({ type: 'persona.borrowed', lent });
        return;
      }
      default:
        return;
    }
    render();
  };

  const friendGone = (): void => {
    peer = null;
    voiceOut.drop();
    voiceIn.drop();
    theyTakeParts = false;
    services.setBorrow(null);
    theirStt = [];
    model.friend = null;
    model.theirs = null;
    model.friendRunning = [];
    guests.gone();
    model.granted = [];
    model.lines = [];
    tellServices();
    tellPeople();
    render();
  };

  const ready = opts.key.then((key) => {
    me = key;
    model.me = key.id;
    tellPeople();
    if (connected) startPeer();
    render();
  });
  // No WebCrypto (a page served over plain HTTP from another machine): no key, so no friend.
  ready.catch((err: unknown) => console.warn('[vr-lobby] no person key, so no personas with a friend:', err));

  const startPeer = (): void => {
    if (!me || peer) return;
    peer = createPersonaPeer({
      key: me,
      send: opts.sendPeer,
      ...(opts.peerLine ? { line: opts.peerLine } : {}),
      fingerprints: opts.fingerprints,
      onProven: (friend) => {
        model.friend = { key: friend.key, name: line(opts.friendName(), 40) || 'Your friend' };
        tellPeople();
        services.setBorrow((id) => voiceOut.stream(`${STT_PREFIX}${id}`, ''));
        // Their page is new, or was renewed: what was said to their persona and did not get there goes again,
        // and what its old one was saying to a persona here will not be ended.
        theyTakeParts = false;
        voiceIn.renewed();
        voiceOut.again();
        tellServices();
        sendEverything();
        render();
      },
      onMessage: fromFriend,
    });
    peer.hello();
  };

  return {
    ready,
    panel: windows,
    /** The stored personas were changed by the comparison with the friend's. */
    reload(): void {
      store.reload();
      render();
    },
    /** While set, what the friend's page says a persona is does not replace ours. */
    compare(on: boolean): void {
      compared = on;
    },
    /** Whether the instance of `convo` was made from an earlier version of its persona. Asked every frame. */
    outdated(convo: string | undefined): boolean {
      if (convo === undefined) return false;
      for (const r of model.running) if (r.convo === convo) return (store.get(r.id)?.rev ?? r.rev) !== r.rev;
      return false;
    },
    personaOf(convo: string | undefined): { id: string; name: string; outdated: boolean; canRefresh: boolean } | null {
      if (convo === undefined) return null;
      const run = model.running.find((r) => r.convo === convo);
      if (!run) return null;
      const def = store.get(run.id);
      if (!def) return null;
      const outdated = def.rev !== run.rev;
      return { id: run.id, name: run.name, outdated, canRefresh: model.putAway !== null && outdated };
    },
    editFor(convo: string): void {
      const run = model.running.find((r) => r.convo === convo);
      if (!run || !store.get(run.id)) return;
      commitField();
      // Where there are instances, this one; a bridge that runs each persona once has the persona alone.
      model.screen = model.putAway === null ? { at: 'edit', id: run.id } : { at: 'instance', id: run.id, convo, bring: { memory: true, history: false } };
      model.notice = '';
      openPanel();
    },
    show(screen: 'activity' | 'cleanup'): void {
      openPanel();
      actions.open(screen === 'activity' ? { at: 'activity', show: 'all', limit: ACTIVITY_PAGE } : { at: 'cleanup', keepTemplates: true });
    },
    roster: () => rosterOf(model),
    /** A press on the wrist menu's lists. */
    press(verb: RosterVerb, ids: readonly string[]): void {
      pressRoster(verb, ids, model, actions, (screen) => {
        openPanel();
        actions.open(screen);
      });
    },
    refreshFor(convo: string): void {
      const run = model.running.find((r) => r.convo === convo);
      const def = run ? store.get(run.id) : null;
      if (!run || !def || def.rev === run.rev || model.putAway === null) return;
      commitField();
      model.screen = { at: 'instance', id: run.id, convo, bring: { memory: true, history: false } };
      model.notice = '';
      openPanel();
    },
    /** The approval prompt: the scene points at it before anything else (scene/panelStack.ts). */
    question: prompts,
    /** What an agent's picture of the room leaves out. */
    groups: [windows.group, prompts.group] as const,
    store,
    /** The default assistant, for the wrist menu; null where there is none. */
    assistant: (): { running: boolean } | null =>
      model.assistant ? { running: model.running.some((r) => r.id === ASSISTANT_ID) } : null,
    /** Starts it, or takes the player to the one that stands. */
    callAssistant(front: (convo: string) => void): void {
      const there = model.running.find((r) => r.id === ASSISTANT_ID)?.convo;
      if (there !== undefined) front(there);
      else actions.callAssistant();
    },
    /** Something the friend said to a persona here is arriving or being written down: a swap of the page would lose it. */
    get hearing(): boolean {
      return voiceIn.busy || peer?.receiving === true;
    },
    /** The body here that the friend is speaking to at this moment; null when to none. Asked every frame. */
    get spokenTo(): string | null {
      return voiceIn.spokenTo;
    },
    /** Speaking to the friend's puppet `puppet`; null when it is no persona of theirs that can hear. */
    friendsListener(puppet: string): FriendListener | null {
      const run = model.friendRunning.find((r) => r.bodies?.includes(puppet));
      const friend = model.friend;
      if (!run || !friend) return null;
      // Said by an older page, or by one on the old bridge, which passes on only what its owner allowed.
      if (!model.granted.some((g) => g.id === run.id)) return { refuse: `${run.name} cannot hear you: ${friend.name}'s lobby is older, or uses the old bridge, where they allow it under Personas.` };
      return {
        name: run.name,
        body: puppet,
        listen: () => voiceOut.stream(run.id, puppet, true),
        sent: (text) => {
          addLine(run.id, `You: ${text}`);
          render();
        },
      };
    },
    /**
     * For diagnostics and scripts/check-two-peers.mjs: `seconds` of silence spoken at no persona of theirs.
     * Their page takes it whole and then refuses, so what comes back says that it arrived. `parts`: sent as it
     * would be while it is spoken, in real time, where their page takes that.
     */
    probeVoice(seconds: number): Promise<string> {
      const stream = voiceOut.stream('probe', 'probe', false, true);
      stream.push(new Float32Array(Math.round(Math.min(seconds, MAX_VOICE_SEC) * CLIP_RATE)));
      return stream.finish().catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    },
    model: model as Readonly<PanelModel>,
    actions,
    open(): void {
      openPanel();
    },
    /** The owner leaves their field; the friend's is not theirs to leave. */
    blur(): void {
      if (opts.field.guestLabel() === null) commitField();
    },
    toggle(): void {
      if (windows.has(PANEL)) {
        commitField();
        windows.close(PANEL);
      } else this.open();
    },

    // --- The other player. ---

    peerArrived(): void {
      connected = true;
      startPeer();
    },
    peerLeft(): void {
      connected = false;
      if (peer) friendGone();
    },
    /** A `persona` control message of theirs. */
    async receive(chunk: PersonaChunk): Promise<void> {
      await ready;
      connected = true;
      startPeer();
      await peer?.receive(chunk);
    },

    // --- The own bridge. ---

    /** It connected (and knows personas), or it is gone. */
    bridge(up: boolean): void {
      model.bridge = up;
      if (up) tellPeople();
      else {
        model.mine = null;
        model.assistant = null;
        model.assistantMode = null;
        model.modes = {};
        model.running = [];
        model.putAway = null;
        model.memories = null;
        model.approvals = [];
        prompt = null;
        prompts.close(PROMPT);
        opts.onQuestion?.(false);
        peer?.send({ t: 'offers', offers: null });
        tellFriendState();
      }
      render();
    },
    frame(message: BridgeMessage): void {
      switch (message.type) {
        case 'persona.offers':
          model.mine = readOffers(message.offers);
          services.setMine(model.mine);
          sendServices();
          takeUp();
          break;
        case 'persona.state':
          model.running = message.running;
          model.putAway = (message as InstanceState).put_away ?? null;
          model.memories = (message as InstanceState).memories ?? null;
          model.approvals = message.approvals;
          model.assistant = (message as InstanceState).assistant ?? null;
          model.assistantMode = (message as InstanceState).assistant_mode ?? null;
          model.modes = (message as InstanceState).modes ?? {};
          plain = (message as InstanceState).plain ?? [];
          tellFriendState();
          takeUp();
          break;
        case 'persona.prompt': {
          const next = message.prompt;
          const fresh = next !== null && next.id !== prompt?.id;
          const same = next !== null && !fresh;
          prompt = next;
          opts.onQuestion?.(next !== null);
          // Told again about the question that is up: making it again would drop a press that is under way.
          if (same) return;
          if (fresh) {
            armedAt = now() + ARM_MS;
            promptMode = null;
            opts.say(`Needs your OK: ${next.title}`);
          }
          renderPrompt(fresh);
          return;
        }
        case 'persona.borrow':
          if (model.friend) peer?.send({ t: 'borrow', req: message.req, persona: forPeer(message.persona), call: message.call });
          return;
        case 'persona.lent':
          // Sound is large: in pieces, as the line takes them.
          void peer?.sendLarge({ t: 'lent', ...message.lent }).catch((err: unknown) => console.warn('[vr-lobby] what was lent did not reach them:', err));
          return;
        case 'persona.notice':
          return note(message.text);
        default: {
          const told = message as unknown as HistoryMessage;
          if (told.type === 'persona.history') guests.history(told);
          return;
        }
      }
      render();
    },
    /** A conversation was answered: a running persona's answer also goes to the friend. */
    answered(text: string, convo: string): void {
      const running = model.running.find((r) => r.convo === convo);
      if (!running || !hearsFriend(running.id)) return;
      peer?.send({ t: 'line', id: running.id, name: running.name, text });
    },

    update(): void {
      if (opts.field.guestIdle()) commitField();
      // What is done shows in the log as it happens, a few times a second at most.
      if (activityDue && model.screen.at === 'activity' && now() - fetchedAt > 500) {
        activityDue = false;
        fetchedAt = now();
        refetch();
      }
      // A body comes a moment after its persona, and the friend is told which it is.
      if (model.friend && now() >= bodiesAt) {
        bodiesAt = now() + 500;
        if (allBodies() !== toldBodies) tellFriendState();
      }
      // The buttons arm: the window is made again once. Every making drops a press that is under way.
      if (prompt && Number.isFinite(armedAt) && now() >= armedAt) {
        armedAt = -Infinity;
        renderPrompt();
      }
      guests.update();
      const { pos } = opts.head();
      windows.update(pos);
      prompts.update(pos);
    },
    dispose(): void {
      unshare();
      services.setBorrow(null);
      services.setFriend(null);
      // A recording still going out is given up with it.
      unheard?.();
      voiceOut.drop();
      opts.field.close();
      windows.dispose();
      prompts.dispose();
    },
  };
}
export type Personas = ReturnType<typeof createPersonas>;
