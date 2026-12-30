import { describe, expect, it, vi } from 'vitest';
import { chooseRow, createTalkCycle, sentText, talkMenuLabels, talkName, talkOptions, talkRows, type TalkLink } from './talkList.ts';
import type { AgentLink } from './agentLink.ts';

const standing = (key: string, name: string) => ({ key, id: key, name, title: '', state: 'ready' as const, canDesktop: false, persona: true as const });
const guest = { id: 'g1', name: 'Claude Code', listening: true };

function link(open: ReturnType<typeof standing>[], front: string | null = open[0]?.key ?? null): TalkLink & { front(): string | null } {
  let now = front;
  return {
    personasOnly: true,
    state: 'connected',
    agents: 1,
    agentList: [{ id: 'acp', name: 'Scout', listening: true }, guest],
    hostedAgent: null,
    get sessions() {
      return { sessions: [], current: null, can: true, open, front: now, archived: [], canArchive: false };
    },
    frontConvo: vi.fn((key: string) => ((now = key), true)),
    front: () => now,
  };
}

describe('whom the player addresses where there are only personas', () => {
  it('lists the instances in the room and the guests, and no agent', () => {
    const l = link([standing('c1', 'Scout'), standing('c2', 'Scout 2')]);
    expect(talkRows(l).map((a) => a.name)).toEqual(['Scout', 'Scout 2', 'Claude Code']);
    expect(talkOptions(l, null)).toEqual({
      options: [
        ['Scout · listening', 'convo:c1'],
        ['Scout 2 · listening', 'convo:c2'],
        ['Claude Code (guest) · listening', 'g1'],
      ],
      value: 'convo:c1',
    });
  });

  it('turns to an instance that is chosen, and keeps a guest as the target', () => {
    const l = link([standing('c1', 'Scout'), standing('c2', 'Scout 2')]);
    expect(chooseRow(l, 'convo:c2')).toBeNull();
    expect(l.front()).toBe('c2');
    expect(talkName(l, null)).toBe('Scout 2');
    expect(chooseRow(l, 'g1')).toEqual({ id: 'g1', name: 'Claude Code' });
    expect(sentText(l, null, '')).toBe('Sent to Scout 2');
  });

  it('names the Assistant while nobody stands in the room', () => {
    const l = link([]);
    expect(talkName(l, null)).toBe('Assistant');
    expect(talkOptions(l, null).options[0]).toEqual(['Assistant (comes when you speak)', '']);
  });

  it('steps through everyone from the wrist, and back to facing a puppet', () => {
    const l = link([standing('c1', 'Scout'), standing('c2', 'Scout 2')], 'c2');
    const cycle = createTalkCycle();
    const seen: string[] = [];
    let pick: 'puppet' | 'list' = 'puppet';
    let target = null as ReturnType<typeof cycle>['target'];
    for (let i = 0; i < 5; i++) {
      ({ pick, target } = cycle(l, pick, target));
      seen.push(pick === 'puppet' ? 'puppet' : talkName(l, target));
    }
    expect(seen).toEqual(['Scout 2', 'Scout', 'Scout 2', 'Claude Code', 'puppet']);
  });

  it('offers no new agent on the wrist', () => {
    expect(talkMenuLabels({ personasOnly: true } as AgentLink)).toEqual({ callLabel: 'Call over', newLabel: null, personasOnly: true });
  });
});
