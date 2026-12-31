import { describe, expect, it, vi } from 'vitest';
import { chooseRow, talkOptions, talkRows, type TalkLink } from './talkList.ts';

const standing = (key: string, name: string) => ({ key, id: key, name, title: '', state: 'ready' as const, canDesktop: false, persona: true as const });
const guest = { id: 'g1', name: 'Claude Code', listening: true };
const hosted = { id: 'acp', name: 'Scout', listening: true };

function link(open: ReturnType<typeof standing>[], front: string | null = open[0]?.key ?? null, agentList = [hosted, guest]): TalkLink & { front(): string | null } {
  let now = front;
  return {
    personasOnly: true,
    agentList,
    hostedAgent: null,
    get sessions() {
      return { sessions: [], current: null, can: true, open, front: now, archived: [], canArchive: false };
    },
    frontConvo: vi.fn((key: string) => ((now = key), true)),
    front: () => now,
  };
}

describe('the "To" list where there are only personas', () => {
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
    expect(chooseRow(l, 'g1')).toEqual({ id: 'g1', name: 'Claude Code' });
    expect(talkOptions(l, { id: 'g1', name: 'Claude Code' }).value).toBe('g1');
  });

  it('says who hears while no persona stands', () => {
    expect(talkOptions(link([], null, []), null)).toEqual({ options: [['Nobody yet: your Assistant comes when you speak', '']], value: '' });
    expect(talkOptions(link([], null, [guest]), null).options[0]).toEqual(['Any guest (whichever asks first)', '']);
  });

  it('stays the list of agents with the legacy bridge', () => {
    const l = { ...link([]), personasOnly: false };
    expect(talkOptions(l, null).options.map(([label]) => label)).toEqual(['Scout (unless you choose another)', 'Scout · listening', 'Claude Code · listening']);
  });
});
