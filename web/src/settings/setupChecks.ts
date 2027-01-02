/**
 * How everything the lobby stands on is: this player's PC, what their personas use and the way to their friend, each
 * with the one thing to press about it. Plain data over plain facts; setupView.ts draws it and the wrist menu has its
 * first line. What is in the bridge's own file the page cannot change: those rows show how (setupGuides.ts).
 */
import type { AgentLinkState } from '../agents/agentLink.ts';
import type { NetSample } from '../diag/netStats.ts';
import type { Service } from '../services/catalog.ts';
import type { ServiceKind } from '../services/store.ts';

export interface SetupFacts {
  bridge: { paired: boolean; /** Personas are on, and with them the bridge is used. */ on: boolean; link: AgentLinkState; /** It has said what it offers. */ told: boolean };
  /** `known`: the player has used it. `note`: what the last press about it led to. `missing`: it was looked for and is not there. */
  helper: { known: boolean; ready: boolean; outdated: boolean; missing: boolean; note: string };
  mic: 'sending' | 'muted' | 'paused' | 'none';
  friend: { here: boolean; route: Pick<NetSample, 'path' | 'rttMs'> | null };
  services: readonly Service[];
}

/** What pressing a row's button does. `guide:` and `services:` are pages of the Setup tab itself. */
export type SetupAct = 'pair' | 'bridge_on' | 'check' | 'helper' | 'mic_ask' | 'mic_on' | `guide:${Guide}` | `services:${ServiceKind | 'all'}`;
export type Guide = 'bridge' | 'start' | 'agent' | 'stt' | 'tts';

export type SetupTone = 'good' | 'warn' | 'bad' | 'muted';

export interface SetupItem {
  id: 'bridge' | 'pair' | 'helper' | 'mic' | 'agent' | 'stt' | 'tts' | 'connection' | 'lent';
  name: string;
  /** What it is for. */
  what: string;
  state: string;
  tone: SetupTone;
  button?: { label: string; act: SetupAct };
}

export interface SetupView {
  /** For the wrist menu: what there is to do, in a few words. */
  line: string;
  calls: boolean;
  /** Over the rows. */
  intro: string;
  groups: ReadonlyArray<{ title: string; items: readonly SetupItem[] }>;
}

type Checked = SetupItem & { todo?: boolean };

const WAITS = 'Waits for the bridge';

function bridgeItems({ bridge }: SetupFacts): Checked[] {
  const at = { id: 'bridge' as const, name: 'Bridge', what: 'Shows your screens, runs your personas' };
  if (!bridge.paired) {
    return [
      { ...at, state: 'Not set up yet', tone: 'bad', button: { label: 'Get it', act: 'guide:bridge' }, todo: true },
      { id: 'pair', name: 'Pair it', what: 'Lets this page use your bridge', state: WAITS, tone: 'muted', button: { label: 'Paste link', act: 'pair' }, todo: true },
    ];
  }
  if (!bridge.on) return [{ ...at, state: 'Off, as personas are off', tone: 'muted', button: { label: 'Turn on', act: 'bridge_on' } }];
  switch (bridge.link) {
    case 'connected':
      return [{ ...at, state: 'Connected', tone: 'good' }];
    case 'unauthorized':
      return [{ ...at, state: 'Wants a new pairing link', tone: 'bad', button: { label: 'Paste link', act: 'pair' }, todo: true }];
    case 'unreachable':
      return [{ ...at, state: 'Not running on this PC', tone: 'bad', button: { label: 'Show how', act: 'guide:start' }, todo: true }];
    default:
      return [{ ...at, state: 'Connecting…', tone: 'muted' }];
  }
}

function helperItem({ helper, bridge }: SetupFacts): Checked {
  const at = { id: 'helper' as const, name: 'Windows helper', what: 'Moves your mouse, reads your games' };
  const get = { label: 'Get it', act: 'helper' as const };
  const update = { label: 'Update', act: 'helper' as const };
  if (helper.ready && helper.outdated) return { ...at, state: helper.note || 'A newer version is ready', tone: 'warn', button: update, todo: true };
  if (helper.note) return { ...at, state: helper.note, tone: helper.ready ? 'good' : 'muted', button: helper.missing ? get : update };
  if (helper.ready) return { ...at, state: 'Running', tone: 'good', button: update };
  if (helper.known) return { ...at, state: 'Starts when it is needed', tone: 'good', button: update };
  return { ...at, state: 'Not installed', tone: 'muted', button: get, todo: !bridge.paired };
}

function micItem({ mic }: SetupFacts): Checked {
  const at = { id: 'mic' as const, name: 'Microphone', what: 'Your friend and personas hear you' };
  if (mic === 'sending') return { ...at, state: 'Working', tone: 'good' };
  if (mic === 'muted') return { ...at, state: 'Muted by you', tone: 'muted', button: { label: 'Unmute', act: 'mic_on' } };
  if (mic === 'paused') return { ...at, state: 'Paused for your game', tone: 'muted' };
  return { ...at, state: 'Not in use yet', tone: 'muted', button: { label: 'Allow', act: 'mic_ask' } };
}

const USES = [
  { kind: 'agent', name: 'Agent', what: 'What your personas think with' },
  { kind: 'stt', name: 'Speech to text', what: 'Turns what you say into words' },
  { kind: 'tts', name: 'Voices', what: 'What your personas speak with' },
] as const;

/** What personas use: of this player's bridge, or lent by the friend. Only an agent is needed. */
function serviceItems(facts: SetupFacts): Checked[] {
  const { bridge } = facts;
  const connected = bridge.on && bridge.link === 'connected';
  return USES.map(({ kind, name, what }): Checked => {
    const at = { id: kind, name, what };
    const all = facts.services.filter((s) => s.kind === kind);
    const used = all.find((s) => s.isDefault) ?? all.find((s) => s.side === 'mine');
    if (used) return { ...at, state: used.side === 'friend' ? `${used.name}, lent to you` : used.name, tone: 'good', button: { label: 'Change', act: `services:${kind}` } };
    if (all.length > 0) return { ...at, state: 'Your friend lends one', tone: 'muted', button: { label: 'Choose', act: `services:${kind}` } };
    const how = { label: 'Show how', act: `guide:${kind}` } as const;
    if (!connected) return { ...at, state: WAITS, tone: 'muted', ...(bridge.paired ? {} : { button: how, todo: kind === 'agent' }) };
    if (!bridge.told) return { ...at, state: 'Asking your bridge…', tone: 'muted' };
    return { ...at, state: 'Not in your bridge’s file', tone: kind === 'agent' ? 'warn' : 'muted', button: how, todo: kind === 'agent' };
  });
}

const PATHS = { direct: 'Direct', internet: 'Direct', relay: 'Through a relay' } as const;

function friendItems({ friend, services }: SetupFacts): Checked[] {
  const { here, route } = friend;
  const words = [route?.path ? PATHS[route.path] : 'Connected', ...(route?.rttMs != null ? [`${Math.round(route.rttMs)} ms`] : [])].join(', ');
  const out: Checked[] = [{ id: 'connection', name: 'Connection', what: 'Voice, screens and the room', state: here ? words : 'Nobody is here yet', tone: here ? 'good' : 'muted' }];
  if (services.length > 0) {
    const mine = services.filter((s) => s.side === 'mine' && s.shared).length;
    const theirs = services.filter((s) => s.side === 'friend').length;
    out.push({ id: 'lent', name: 'Lent to each other', what: 'Agents, voices and tools', state: `You lend ${mine || 'none'}${here ? `, they lend ${theirs || 'none'}` : ''}`, tone: mine + theirs > 0 ? 'good' : 'muted', button: { label: 'Choose', act: 'services:all' } });
  }
  return out;
}

const plain = ({ id, name, what, state, tone, button }: Checked): SetupItem => ({ id, name, what, state, tone, ...(button ? { button } : {}) });

export function setupView(facts: SetupFacts): SetupView {
  const pc = [...bridgeItems(facts), helperItem(facts), micItem(facts)];
  const use = serviceItems(facts);
  const friend = friendItems(facts);
  const shown = (title: string, items: readonly Checked[]) => ({ title, items: items.map(plain) });
  const filled = (groups: Array<ReturnType<typeof shown>>) => groups.filter((g) => g.items.length > 0);

  if (!facts.bridge.paired) {
    // The first time: in the order it is done in. An agent is of use only on the bridge, and the helper without it too.
    const all = [...pc.filter((i) => i.id !== 'helper'), ...use, ...pc.filter((i) => i.id === 'helper'), ...friend];
    const steps = all.filter((i) => i.todo).map((i, at) => ({ ...i, name: `${at + 1}. ${i.name}` }));
    const rest = all.filter((i) => !i.todo);
    return {
      line: 'Start here: get your bridge',
      calls: true,
      intro: 'Do these in order. You can stop after any of them.',
      groups: filled([shown('To do', steps), shown('Works already', rest.filter((i) => i.tone === 'good')), shown('Optional', rest.filter((i) => i.tone !== 'good'))]),
    };
  }
  const all = [...pc, ...use, ...friend];
  const todo = all.filter((i) => i.todo);
  const rest = (items: readonly Checked[]): Checked[] => items.filter((i) => !i.todo);
  const fine = rest(all).every((i) => i.tone === 'good');
  const things = todo.length === 1 ? '1 thing to do' : `${todo.length} things to do`;
  return {
    line: todo.length === 0 ? 'Nothing to do' : todo.length === 1 ? `To do: ${todo[0]!.name}` : things,
    calls: todo.length > 0,
    intro: todo.length === 0 ? (fine ? 'Everything works.' : 'Nothing to do.') : `${things}.${fine ? ' Everything else works.' : ''}`,
    groups: filled([shown('To do', todo), shown('Your PC', rest(pc)), shown('What your personas use', rest(use)), shown('Your friend', rest(friend))]),
  };
}
