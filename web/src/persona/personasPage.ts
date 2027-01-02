/**
 * What the wrist menu's Personas page (xr/menu/rosterPage.ts) is given and what its presses do, with whom the
 * player talks to among it.
 */
import type { RosterVerb } from './roster.ts';
import type { InstanceWindowControls } from './options.ts';
import type { MenuActions } from '../xr/menu/wiring.ts';
import type { MenuState, Roster, RosterInstance } from '../xr/menu/types.ts';
import type { Talkable } from '../agents/body/agentBodies.ts';
import { talkTargetName, type AgentInfo, type AgentRef } from '../agents/agentChat.ts';
import { nextTalkPick, type TalkPick } from '../agents/talk/talkAim.ts';

type Link = Pick<import('../agents/agentLink.ts').AgentLink, 'state' | 'agents' | 'agentList'>;

export interface PersonasPageDeps {
  link(): Link;
  on(): boolean;
  paired(): boolean;
  talkable(): Talkable[];
  talkKey(): string | null;
  talkTo(key: string): void;
  pick(): TalkPick;
  setPick(pick: TalkPick): void;
  target(): AgentRef | null;
  setTarget(target: AgentRef | null): void;
  /** It stayed in another room than the players are in. */
  isElsewhere(key: string): boolean;
  /** Calls it from there. */
  bring(key: string): void;
  /** An instance that was put away is asked back: into the room the players are in. */
  comesBack(instance: string): void;
  /** Takes the body of one that connected by itself out of the room. */
  dismiss(key: string): void;
  /** Live conversation, puppet and panel controls for standing instances. */
  windows?: () => InstanceWindowControls;
  personas(): {
    roster(): Roster;
    press(verb: RosterVerb, ids: readonly string[]): void;
  };
}

type Presses = 'roster';

const STATUS = { idle: 'Waiting for you', working: 'Working', asking: 'Asks you something' } as const;

export function createPersonasPage(deps: PersonasPageDeps) {
  const targetText = (): string => {
    const agents: readonly AgentInfo[] = deps.link().agentList;
    return talkTargetName(agents, deps.target());
  };

  /**
   * The talk control is for the puppet the player faces; a press here goes over to the list of before (anyone,
   * then each one in turn), and after the last one back to facing.
   */
  const cycle = (): void => {
    const agents = deps.link().agentList;
    const { pick, target } = nextTalkPick(deps.pick(), agents, deps.target()?.id ?? null);
    deps.setPick(pick);
    // Back to facing: who was talked to last stays the one that hears when no puppet is faced.
    if (pick === 'puppet') return deps.setTarget(deps.target());
    const next = agents.find((a) => a.id === target);
    deps.setTarget(next ? { id: next.id, name: next.name } : null);
  };

  const where = (t: Talkable): { elsewhere?: true } => (deps.isElsewhere(t.key) ? { elsewhere: true } : {});

  /** The personas' own list, with what each one in the room is doing, and those that connected by themselves. */
  const roster = (): Roster => {
    const listed = deps.personas().roster();
    const talkable = deps.talkable();
    const talking = deps.pick() === 'puppet' ? null : deps.talkKey();
    const w = deps.windows?.();
    const instances = listed.instances.map((i): RosterInstance => {
      const t = i.state === 'room' ? talkable.find((x) => x.convo === i.id) : undefined;
      const live = i.state === 'room' && w
        ? { paused: w.isPaused(i.id), chatOpen: w.isChatOpen(i.id), hasPanel: w.hasPanel(i.id) }
        : {};
      return t ? { ...i, talk: t.key, talking: t.key === talking, status: STATUS[t.state], ...live, ...where(t) } : { ...i, ...live };
    });
    const visitors = talkable
      .filter((t) => t.to !== undefined)
      .map((t): RosterInstance => ({
        id: t.key,
        name: t.name,
        persona: t.name,
        of: t.key,
        state: 'visitor',
        talk: t.key,
        talking: t.key === talking,
        ...(w ? { chatOpen: w.isChatOpen(t.key), hasPanel: w.hasPanel(t.key) } : {}),
        ...(t.thread ? { thread: true as const } : {}),
        ...where(t),
      }));
    return { ...listed, instances: [...instances, ...visitors] };
  };

  const actions: Pick<MenuActions, Presses> = {
    roster: (value) => {
      const colon = value.indexOf(':');
      const verb = colon < 0 ? value : value.slice(0, colon);
      const ids = colon < 0 ? [] : value.slice(colon + 1).split(',');
      if (verb === 'dismiss') return ids.forEach((id) => deps.dismiss(id));
      if (verb === 'come') return ids.forEach((id) => deps.bring(id));
      if (verb === 'back' || verb === 'on') {
        for (const i of deps.personas().roster().instances) if (i.state === 'away' && ids.includes(verb === 'back' ? i.id : i.of)) deps.comesBack(i.id);
      }
      if (verb === 'chat' || verb === 'call' || verb === 'pause' || verb === 'resume' || verb === 'panel') {
        const w = deps.windows?.();
        if (w) {
          for (const id of ids) {
            if (verb === 'chat') w.openChat(id);
            else if (verb === 'call') w.callHere(id);
            else if (verb === 'pause') w.stop(id);
            else if (verb === 'resume') w.resume(id);
            else w.togglePanel(id);
          }
          return;
        }
      }
      if (verb !== 'talk') return deps.personas().press(verb as RosterVerb, ids);
      const key = ids[0]!;
      // The one talked to, pressed again: whoever is faced hears, as before.
      if (deps.pick() !== 'puppet' && deps.talkKey() === key) return deps.setPick('puppet');
      // Chosen by name: facing another does not take it over.
      deps.setPick('list');
      deps.talkTo(key);
    },
  };

  const menu = (): Pick<MenuState, 'roster' | 'agent'> => {
    const link = deps.link();
    return { roster: roster(), agent: { on: deps.on(), paired: deps.paired(), link: link.state, count: link.agents } };
  };

  return { actions, menu, cycle, targetText };
}
