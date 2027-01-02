/** What a press in the persona windows does (view/model.ts). */
import { agentSetup } from './agentSetup.ts';
import { readInstructions } from './character.ts';
import type { createFields } from './fields.ts';
import type { FriendLink } from './friendLink.ts';
import { applyGuppiTemplate, createGuppiPersona, GUPPI_DEFAULT_ROOM_TOOLS, isGuppiPersona, pickGuppiVoice } from './guppiTemplate.ts';
import { ASSISTANT_ID } from './instances.ts';
import type { AssistantFrame, DeleteFrame, ForgetFrame, ResetFrame, SetPermissionsFrame, StartFrame, StartWish, StopFrame } from './instances.ts';
import type { Persona } from './messages.ts';
import type { PersonaOptions } from './options.ts';
import type { PersonaStore } from './store.ts';
import type { Grant, PageMessage } from '../agents/linkFrames.ts';
import { personaDefaults } from '../services/peer.ts';
import { recipeOf, type PanelActions, type PanelModel } from './view/model.ts';
import { loadAssistantPage } from './view.ts';

const newId = (): string => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');

export function createPanelActions(deps: {
  model: PanelModel;
  store: PersonaStore;
  opts: PersonaOptions;
  fields: ReturnType<typeof createFields>;
  friend: FriendLink;
  save: (persona: Persona) => void;
  note: (text: string) => void;
  render: () => void;
  /** Reads what the screen now shows (inspection.ts). */
  read: () => void;
  forBridge: (persona: Persona) => Persona;
}): PanelActions {
  const { model, store, opts, fields, friend, save, note, render, read, forBridge } = deps;
  const { commitField, rewrite } = fields;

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
      const persona: Persona = {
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
      const existing = store.get(id);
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
          ? `Updated ${updated.name} from template${voiceNote}. Press Refresh on the running instance to apply.`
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
      if (gone) friend.sendDef(gone);
      if (model.running.some((r) => r.id === id)) opts.sendBridge({ type: 'persona.stop', persona_id: id });
      model.screen = { at: 'list' };
      render();
    },
    field: fields.field,
    clearField: fields.clearField,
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
    openRefresh(id, convo) {
      commitField();
      const recipe = recipeOf(model, id);
      const run = model.running.find((r) => r.id === id && r.convo === convo);
      const away = run ? undefined : model.putAway?.find((x) => x.persona.id === id && x.instance === convo);
      const name = run?.name ?? away?.name;
      if (!recipe || name === undefined || model.putAway === null) return;
      const outdated = run ? run.rev !== recipe.rev : away!.persona.rev !== recipe.rev;
      const memoryCount = model.memories?.find((mem) => mem.instance === convo)?.notes.length ?? 0;
      model.refreshDialog = { id, convo, name, outdated, memoryCount, bring: { memory: true, history: false } };
      render();
    },
    closeRefresh() {
      if (!model.refreshDialog) return;
      model.refreshDialog = null;
      render();
    },
    setRefreshBring(patch) {
      if (!model.refreshDialog) return;
      model.refreshDialog = { ...model.refreshDialog, bring: { ...model.refreshDialog.bring, ...patch } };
      render();
    },
    confirmRefresh() {
      const r = model.refreshDialog;
      if (!r) return;
      model.refreshDialog = null;
      const recipe = recipeOf(model, r.id);
      if (!recipe) return render();
      actions.start(recipe, { refresh: r.convo, bring: r.bring });
      render();
    },
    refreshAllOutdated() {
      commitField();
      for (const r of model.running) {
        if (r.convo === undefined) continue;
        const recipe = recipeOf(model, r.id);
        if (recipe && recipe.rev !== r.rev) {
          actions.start(recipe, { refresh: r.convo, bring: { memory: true, history: false } });
        }
      }
    },
    openChat(convo) {
      opts.windows?.().openChat(convo);
    },
    callHere(convo) {
      opts.windows?.().callHere(convo);
    },
    togglePause(convo) {
      const w = opts.windows?.();
      if (!w) return;
      if (w.isPaused(convo)) w.resume(convo);
      else w.stop(convo);
      render();
    },
    togglePanel(convo) {
      opts.windows?.().togglePanel(convo);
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
      friend.ask(persona);
    },
    theirs(op, of) {
      commitField();
      friend.guests.press(op, of);
    },
    send(persona, instance) {
      commitField();
      friend.say(persona, instance);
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
  return actions;
}
