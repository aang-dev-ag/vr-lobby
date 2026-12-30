/**
 * The personas and their instances as two plain lists, for the wrist menu (xr/menu/rosterPage.ts), and what a
 * press on one of them does. The windows (view/) show the same, one at a time.
 */
import type { Roster, RosterInstance, RosterPersona } from '../xr/menu/types.ts';
import { ACTIVITY_PAGE } from './view/activity.ts';
import { AGENT_PREFIX, THREAD_PREFIX } from './threadPuppets.ts';
import type { PanelActions, PanelModel, Screen } from './view/model.ts';

export function rosterOf(m: PanelModel): Roster {
  const named = (id: string): string => id.startsWith(THREAD_PREFIX) ? 'a T3 Code thread' : id.startsWith(AGENT_PREFIX) ? 'an agent that connected' : m.personas.find((p) => p.id === id)?.name ?? (m.assistant?.id === id ? m.assistant.name : 'a deleted persona');
  const rev = (id: string): number | undefined => m.personas.find((p) => p.id === id)?.rev;
  const older = (id: string, made: number): { older?: true } => ((rev(id) ?? made) !== made ? { older: true } : {});
  const instances: RosterInstance[] = [
    // A bridge that runs each persona once knows its instance by the persona alone.
    ...m.running.map((r): RosterInstance => ({ id: r.convo ?? r.id, name: r.name, persona: named(r.id), state: 'room', ...older(r.id, r.rev) })),
    ...m.friendRunning.map((r): RosterInstance => ({ id: `theirs:${r.id}:${r.name}`, name: r.name, persona: named(r.id), state: 'theirs', ...(r.id.startsWith(THREAD_PREFIX) ? { thread: true as const } : {}) })),
    ...(m.putAway ?? []).map((x): RosterInstance => ({ id: x.instance, name: x.name, persona: x.persona.name, state: 'away', ...(x.title ? { about: x.title } : {}), ...(x.why ? { why: x.why } : {}), ...older(x.persona.id, x.persona.rev) })),
  ];
  const count = (id: string, state: RosterInstance['state']): number =>
    state === 'away' ? (m.putAway?.filter((x) => x.persona.id === id).length ?? 0) : (state === 'room' ? m.running : m.friendRunning).filter((r) => r.id === id).length;
  const row = (p: PanelModel['personas'][number], fixed: boolean): RosterPersona => {
    const theirs = m.friend !== null && p.agent.owner === m.friend.key;
    const here = count(p.id, theirs ? 'theirs' : 'room');
    const away = count(p.id, 'away');
    const counts = [here ? `${here} in the room` : '', away ? `${away} put away` : ''].filter(Boolean).join(' · ') || 'no instances yet';
    return {
      id: p.id,
      name: p.name,
      about: theirs ? `${counts} · only ${m.friend!.name} can add one` : counts,
      shared: theirs,
      // The assistant is every player's own, whatever its recipe calls its owner.
      add: (fixed || p.agent.owner === m.me) && !(m.putAway === null && m.running.some((r) => r.id === p.id)),
      fixed,
    };
  };
  const assistant = m.assistant ? row(m.assistant, true) : null;
  return {
    instances,
    ...(assistant?.add && !m.running.some((r) => r.id === assistant.id) ? { missing: assistant } : {}),
    personas: [...(assistant ? [assistant] : []), ...m.personas.map((p) => row(p, false))],
    friend: m.friend?.name ?? null,
    keeps: m.putAway !== null,
  };
}

export type RosterVerb = 'add' | 'edit' | 'drop' | 'open' | 'away' | 'back' | 'delete' | 'new' | 'activity';

/** `ids`: of personas for `add`, `edit`, `drop` and `new` (the template), of instances for the rest. */
export function pressRoster(verb: RosterVerb, ids: readonly string[], m: PanelModel, a: PanelActions, show: (screen: Screen) => void): void {
  const persona = (id: string) => m.personas.find((p) => p.id === id) ?? (m.assistant?.id === id ? m.assistant : undefined);
  if (verb === 'activity') return show({ at: 'activity', show: 'all', limit: ACTIVITY_PAGE });
  if (verb === 'new') return ids[0] === 'guppi' ? a.createGuppi() : a.create();
  for (const id of ids) {
    const run = m.running.find((r) => (r.convo ?? r.id) === id);
    const away = m.putAway?.find((x) => x.instance === id);
    if (verb === 'add') {
      const p = persona(id);
      if (p) a.start(p, m.putAway === null ? {} : { fresh: true });
    } else if (verb === 'edit') show({ at: 'edit', id });
    else if (verb === 'drop') {
      if (persona(id)) a.remove(id);
    } else if (verb === 'open') {
      const of = run?.id ?? away?.persona.id;
      if (of !== undefined) show(m.putAway === null ? { at: 'edit', id: of } : { at: 'instance', id: of, convo: id, bring: { memory: true, history: false } });
    } else if (verb === 'away') {
      if (run) a.stop(run.id, run.convo);
    } else if (verb === 'back') {
      if (away) a.start(away.persona, { instance: away.instance });
    } else if (verb === 'delete') a.deleteInstance(id);
  }
}
