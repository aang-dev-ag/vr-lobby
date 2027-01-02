/**
 * The personas and their instances as plain lists, for the wrist menu (xr/menu/rosterPage.ts), and what a
 * press on one of them does. The windows (view/) show the same, one at a time.
 */
import type { Roster, RosterInstance, RosterPersona } from '../xr/menu/types.ts';
import { CHARACTER_PRESETS, readInstructions } from './character.ts';
import type { ModeGrant } from './instances.ts';
import type { Persona } from './messages.ts';
import { ACTIVITY_PAGE } from './view/activity.ts';
import { AGENT_PREFIX, THREAD_PREFIX } from './threadPuppets.ts';
import { offered, TAB_LABELS, type PanelActions, type PanelModel, type Screen, type Tab } from './view/model.ts';
import { modeNow, modesToChoose } from './view/permissions.ts';

const isTheirs = (m: PanelModel, p: Persona): boolean => m.friend !== null && p.agent.owner === m.friend.key;

function voiceOf(m: PanelModel, p: Persona): string {
  const { voice } = p;
  if (!voice) return 'The usual voice';
  return voice.voice ?? offered(m, 'voices').find((o) => o.owner === voice.owner && o.offer.id === voice.offer)?.offer.name ?? 'One that is not here now';
}

function characterOf(p: Persona): string {
  const { presets, own } = readInstructions(p.instructions);
  const words = [...CHARACTER_PRESETS.filter((c) => presets.includes(c.id)).map((c) => c.label), ...(own ? [own] : [])].join(', ');
  return words || (p.instructions ? 'Only its instructions' : 'None yet');
}

function brainOf(m: PanelModel, p: Persona, fixed: boolean): string {
  // The assistant is every player's own, whatever its recipe calls its owner.
  const agent = offered(m, 'agents').find((o) => (fixed ? o.owner === m.me : o.owner === p.agent.owner) && o.offer.id === p.agent.offer);
  if (!agent) return 'Nothing that is here now';
  return [agent.whose === 'yours' ? agent.offer.name : `${agent.offer.name} (${agent.whose})`, p.agent.model ?? 'usual model'].join(', ');
}

function toolsOf(p: Persona): string {
  const words = [...(p.room_tools.length > 0 ? ['Room'] : []), ...(p.mcp.length > 0 ? [`${p.mcp.length} ${p.mcp.length === 1 ? 'other' : 'others'}`] : [])];
  return words.join(', ') || 'None';
}

/** How much it does on its owner's computer without asking. */
function actsOf(m: PanelModel, p: Persona, fixed: boolean): string {
  if (isTheirs(m, p)) return `${m.friend!.name} decides`;
  const grant = m.approvals.find((g) => g.persona_id === p.id && g.peer === 'self') as ({ mode?: string } & ModeGrant) | undefined;
  const chosen = fixed ? m.assistantMode : (grant?.mode ?? null);
  const now = modeNow(modesToChoose(m.modes[p.agent.offer], chosen), chosen);
  return now.confirm ? now.name : 'Asks you first';
}

export function rosterOf(m: PanelModel): Roster {
  const named = (id: string): string => id.startsWith(THREAD_PREFIX) ? 'a T3 Code thread' : id.startsWith(AGENT_PREFIX) ? 'an agent that connected' : m.personas.find((p) => p.id === id)?.name ?? (m.assistant?.id === id ? m.assistant.name : 'a deleted persona');
  const rev = (id: string): number | undefined => m.personas.find((p) => p.id === id)?.rev;
  const older = (id: string, made: number): { older?: true } => ((rev(id) ?? made) !== made ? { older: true } : {});
  const instances: RosterInstance[] = [
    // A bridge that runs each persona once knows its instance by the persona alone.
    ...m.running.map((r): RosterInstance => ({ id: r.convo ?? r.id, name: r.name, persona: named(r.id), of: r.id, state: 'room', ...older(r.id, r.rev) })),
    ...m.friendRunning.map((r): RosterInstance => ({ id: `theirs:${r.id}:${r.name}`, name: r.name, persona: named(r.id), of: r.id, state: 'theirs', ...(r.id.startsWith(THREAD_PREFIX) ? { thread: true as const } : {}) })),
    ...(m.putAway ?? []).map((x): RosterInstance => ({ id: x.instance, name: x.name, persona: x.persona.name, of: x.persona.id, state: 'away', ...(x.title ? { about: x.title } : {}), ...(x.why ? { why: x.why } : {}), ...older(x.persona.id, x.persona.rev) })),
  ];
  const row = (p: Persona, fixed: boolean): RosterPersona => {
    const shared = isTheirs(m, p);
    const count = (state: RosterInstance['state']): number => instances.filter((i) => i.of === p.id && i.state === state).length;
    const here = count(shared ? 'theirs' : 'room');
    const away = count('away');
    return {
      id: p.id,
      name: p.name,
      shared,
      add: (fixed || p.agent.owner === m.me) && !(m.putAway === null && m.running.some((r) => r.id === p.id)),
      fixed,
      set: {
        voice: voiceOf(m, p),
        character: characterOf(p),
        brain: brainOf(m, p, fixed),
        tools: toolsOf(p),
        allowed: actsOf(m, p, fixed),
        room: [here ? `${here} here` : '', away ? `${away} away` : ''].filter(Boolean).join(', ') || 'None yet',
      },
    };
  };
  return {
    instances,
    personas: [...(m.assistant ? [row(m.assistant, true)] : []), ...m.personas.map((p) => row(p, false))],
    friend: m.friend?.name ?? null,
    keeps: m.putAway !== null,
  };
}

/** A tab of a persona's window is a verb too: it opens there. */
export type RosterVerb = Tab | 'on' | 'off' | 'add' | 'edit' | 'drop' | 'open' | 'away' | 'back' | 'delete' | 'new' | 'activity' | 'cleanup';

const isTab = (verb: RosterVerb): verb is Tab => Object.hasOwn(TAB_LABELS, verb);

/** `ids`: of instances for `open`, `away`, `back` and `delete`, of personas for the rest; for `new` the template. */
export function pressRoster(verb: RosterVerb, ids: readonly string[], m: PanelModel, a: PanelActions, show: (screen: Screen) => void): void {
  const persona = (id: string) => m.personas.find((p) => p.id === id) ?? (m.assistant?.id === id ? m.assistant : undefined);
  const add = (p: Persona): void => a.start(p, m.putAway === null ? {} : { fresh: true });
  if (verb === 'activity') return show({ at: 'activity', show: 'all', limit: ACTIVITY_PAGE });
  if (verb === 'cleanup') return show({ at: 'cleanup', keepTemplates: true });
  if (verb === 'new') return ids[0] === 'guppi' ? a.createGuppi() : a.create();
  for (const id of ids) {
    if (isTab(verb)) {
      show({ at: 'edit', id, tab: verb });
      continue;
    }
    const run = m.running.find((r) => (r.convo ?? r.id) === id);
    const away = m.putAway?.find((x) => x.instance === id);
    const p = persona(id);
    switch (verb) {
      case 'on': {
        // The one that was here last comes back, with what it knows; else a new one.
        const last = m.putAway?.find((x) => x.persona.id === id);
        if (last) a.start(last.persona, { instance: last.instance });
        else if (p) add(p);
        break;
      }
      case 'off':
        for (const r of m.running.filter((one) => one.id === id)) a.stop(r.id, m.putAway === null ? undefined : r.convo);
        break;
      case 'add':
        if (p) add(p);
        break;
      case 'edit':
        show({ at: 'edit', id });
        break;
      case 'drop':
        if (p) a.remove(id);
        break;
      case 'open': {
        const of = run?.id ?? away?.persona.id;
        if (of !== undefined) show(m.putAway === null ? { at: 'edit', id: of } : { at: 'instance', id: of, convo: id, bring: { memory: true, history: false } });
        break;
      }
      case 'away':
        if (run) a.stop(run.id, run.convo);
        break;
      case 'back':
        if (away) a.start(away.persona, { instance: away.instance });
        break;
      case 'delete':
        a.deleteInstance(id);
        break;
    }
  }
}
