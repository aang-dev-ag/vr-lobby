/**
 * Personas on the page (docs/PERSONAS.md): keeps the shared recipes, talks to the other player's page
 * and to the own bridge, and shows the windows. The bridge enforces every approval; this page only
 * carries the questions and the owner's answers, and an answer comes from a press on the prompt window
 * alone, which no agent can reach.
 */
import { UiWindows } from '../ui/windows.ts';
import type { BridgeMessage } from '../agents/linkFrames.ts';
import { type Persona, readOffers } from './messages.ts';
import { services } from '../services/store.ts';
import { createPanelActions } from './actions.ts';
import { createFields } from './fields.ts';
import { createFriendLink } from './friendLink.ts';
import type { HistoryMessage } from './guestInstances.ts';
import { createInspection } from './inspection.ts';
import { ASSISTANT_ID, type InstanceState } from './instances.ts';
import type { PersonaOptions } from './options.ts';
import type { PersonaChunk } from './peer.ts';
import { createApprovalPrompt } from './prompt.ts';
import { pressRoster, rosterOf, type RosterVerb } from './roster.ts';
import { PersonaStore } from './store.ts';
import { createTakeUp } from './takeUp.ts';
import { downgradePersonaV1 } from './types.ts';
import { personaPanel, type PanelModel } from './view.ts';
import { ACTIVITY_PAGE } from './view/activity.ts';

const PANEL = 'personas';

export function createPersonas(opts: PersonaOptions) {
  const now = opts.now ?? (() => performance.now());
  const store = new PersonaStore(opts.storage);
  // The player's own settings, stored keys included, so they show them to the friend by hand; the friend then uses
  // them too (ui/guest.ts). Reflowing Studio dashboard sized for side-by-side cards.
  const windows = new UiWindows(
    undefined,
    undefined,
    {
      widthPx: 1600,
      viewPx: 1100,
      fixedHeight: true,
      metresPerPx: 1.3 / 1600,
      resizable: 'reflow',
      limits: { width: [960, 2400], view: [400, 1600] },
      forBoth: true,
    },
    undefined,
    () => opts.field.ownerBusy(),
  );
  /** A set of its own: no agent's window op reaches it, and it takes the pointer first. */
  const prompts = new UiWindows(undefined, undefined, { frame: 'approval' });
  opts.scene.add(windows.group, prompts.group);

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
    refreshDialog: null,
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
    model.inspection = inspection.inspected();
    if (windows.holds(PANEL)) windows.show(PANEL, personaPanel(model, actions), { ...headNow(), onSelect: () => fields.commitField() });
  };

  const forBridge = (p: Persona): Persona => (model.putAway === null ? downgradePersonaV1(p) : p);

  const save = (persona: Persona): void => {
    // Stored first: with no friend there is nobody to send to, and `peer?.` skips its arguments too.
    const stored = store.put(persona);
    friend.sendDef(stored);
  };

  const note = (text: string): void => {
    model.notice = text;
    opts.say(text);
    render();
  };

  const openPanel = (): void => {
    windows.show(PANEL, personaPanel(model, actions), { ...headNow(), place: 'front', onClose: () => fields.commitField(), onSelect: () => fields.commitField() });
  };

  const prompt = createApprovalPrompt({ opts, prompts, headNow, now });
  const inspection = createInspection({ model, store, render, now });
  const fields = createFields({ model, store, opts, save, note, render });
  const friend = createFriendLink({ model, store, opts, forBridge, render, watching: () => windows.has(PANEL), now });
  const actions = createPanelActions({ model, store, opts, fields, friend, save, note, render, read: inspection.read, forBridge });
  const takeUp = createTakeUp({ model, store, save, forBridge, sendBridge: opts.sendBridge, start: (persona, wish) => actions.start(persona, wish) });

  const recipeOf = (id: string): Persona | undefined => (model.assistant?.id === id ? model.assistant : store.get(id) ?? undefined);

  const ready = opts.key.then((key) => {
    friend.identified(key);
    render();
  });
  // No WebCrypto (a page served over plain HTTP from another machine): no key, so no friend.
  ready.catch((err: unknown) => console.warn('[vr-lobby] no person key, so no personas with a friend:', err));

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
      friend.compare(on);
    },
    /** Whether the instance of `convo` was made from an earlier version of its persona. Asked every frame. */
    outdated(convo: string | undefined): boolean {
      if (convo === undefined) return false;
      for (const r of model.running) if (r.convo === convo) return (recipeOf(r.id)?.rev ?? r.rev) !== r.rev;
      return false;
    },
    personaOf(convo: string | undefined): { id: string; name: string; outdated: boolean; canRefresh: boolean } | null {
      if (convo === undefined) return null;
      const run = model.running.find((r) => r.convo === convo);
      if (!run) return null;
      const def = recipeOf(run.id);
      if (!def) return null;
      const outdated = def.rev !== run.rev;
      return { id: run.id, name: run.name, outdated, canRefresh: model.putAway !== null };
    },
    editFor(convo: string): void {
      const run = model.running.find((r) => r.convo === convo);
      if (!run || !recipeOf(run.id)) return;
      openPanel();
      actions.open({ at: 'edit', id: run.id, tab: run.id === ASSISTANT_ID ? 'brain' : 'identity' });
    },
    instancesFor(convo: string): void {
      const run = model.running.find((r) => r.convo === convo);
      if (!run || !recipeOf(run.id)) return;
      openPanel();
      actions.open({ at: 'edit', id: run.id, tab: 'instances' });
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
      const away = run ? undefined : model.putAway?.find((x) => x.instance === convo);
      const id = run?.id ?? away?.persona.id;
      if (id === undefined || !recipeOf(id) || model.putAway === null) return;
      openPanel();
      actions.openRefresh(id, convo);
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
      return friend.voice.hearing || friend.receiving;
    },
    /** The body here that the friend is speaking to at this moment; null when to none. Asked every frame. */
    get spokenTo(): string | null {
      return friend.voice.spokenTo;
    },
    friendsListener: friend.voice.friendsListener,
    probeVoice: friend.voice.probeVoice,
    model: model as Readonly<PanelModel>,
    actions,
    open(): void {
      openPanel();
    },
    /** The owner leaves their field; the friend's is not theirs to leave. */
    blur(): void {
      if (opts.field.guestLabel() === null) fields.commitField();
    },
    toggle(): void {
      if (windows.has(PANEL)) {
        fields.commitField();
        windows.close(PANEL);
      } else this.open();
    },

    // --- The other player. ---

    peerArrived(): void {
      friend.arrived();
    },
    peerLeft(): void {
      friend.left();
    },
    /** A `persona` control message of theirs. */
    async receive(chunk: PersonaChunk): Promise<void> {
      await ready;
      await friend.receive(chunk);
    },

    // --- The own bridge. ---

    /** It connected (and knows personas), or it is gone. */
    bridge(up: boolean): void {
      model.bridge = up;
      if (up) friend.tellPeople();
      else {
        model.mine = null;
        model.assistant = null;
        model.assistantMode = null;
        model.modes = {};
        model.running = [];
        model.putAway = null;
        model.memories = null;
        model.approvals = [];
        prompt.gone();
        friend.bridgeGone();
      }
      render();
    },
    frame(message: BridgeMessage): void {
      switch (message.type) {
        case 'persona.offers':
          model.mine = readOffers(message.offers);
          services.setMine(model.mine);
          friend.sendServices();
          takeUp.run();
          break;
        case 'persona.state':
          model.running = message.running;
          model.putAway = (message as InstanceState).put_away ?? null;
          model.memories = (message as InstanceState).memories ?? null;
          model.approvals = message.approvals;
          model.assistant = (message as InstanceState).assistant ?? null;
          model.assistantMode = (message as InstanceState).assistant_mode ?? null;
          model.modes = (message as InstanceState).modes ?? {};
          takeUp.told((message as InstanceState).plain ?? []);
          friend.tellState();
          takeUp.run();
          break;
        case 'persona.prompt':
          prompt.ask(message.prompt);
          return;
        case 'persona.borrow':
          friend.borrow(message.req, message.persona, message.call);
          return;
        case 'persona.lent':
          friend.lent(message.lent);
          return;
        case 'persona.notice':
          return note(message.text);
        default: {
          const told = message as unknown as HistoryMessage;
          if (told.type === 'persona.history') friend.guests.history(told);
          return;
        }
      }
      render();
    },
    /** A conversation was answered: a running persona's answer also goes to the friend. */
    answered(text: string, convo: string): void {
      friend.answered(text, convo);
    },

    update(): void {
      if (opts.field.guestIdle()) fields.commitField();
      inspection.update();
      friend.update();
      prompt.update();
      friend.guests.update();
      const { pos } = opts.head();
      windows.update(pos);
      prompts.update(pos);
    },
    dispose(): void {
      friend.dispose();
      inspection.stop();
      opts.field.close();
      windows.dispose();
      prompts.dispose();
    },
  };
}
export type Personas = ReturnType<typeof createPersonas>;
