import { describe, expect, it } from 'vitest';
import { createMoveGate, moverOf, ONCE_MS, REFUSED_MS, type Mover } from './moveGate.ts';

const scout: Mover = { id: 'scout', version: 'v1', rev: 1, persona: 'Scout', name: 'Scout 2', guest: false };
const builder = { id: 'p3', name: 'Builder' };

function setup() {
  const asked: string[] = [];
  const kept = new Set<string>();
  let answer: (a: { allow: boolean; session: boolean }) => void = () => {};
  let time = 0;
  const gate = createMoveGate({
    always: (who) => kept.has(who.id),
    remember: async (who) => void kept.add(who.id),
    ask: (prompt) => {
      asked.push(prompt.title);
      return new Promise((resolve) => (answer = resolve));
    },
    now: () => time,
  });
  const press = async (allow: boolean, session = true): Promise<void> => {
    answer({ allow, session });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { gate, asked, press, later: (ms: number) => (time += ms) };
}

describe('moving another agent', () => {
  it('is asked once however often it is tried, and "once" is for one answer', async () => {
    const { gate, asked, press } = setup();
    const first = gate.wait(scout, builder);
    const second = gate.wait(scout, builder);
    await press(true);
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(asked).toEqual(['Let "Scout 2" move "Builder"?']);
    void gate.wait(scout, builder);
    expect(asked).toHaveLength(2);
  });

  it('is not asked again after "always"', async () => {
    const { gate, asked, press } = setup();
    const first = gate.wait(scout, builder);
    await press(true, false);
    expect(await first).toBe(true);
    expect(await gate.wait({ ...scout, name: 'Scout' }, { id: 'p9', name: 'Other' })).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it('is not asked again for a while after a no', async () => {
    const { gate, asked, press, later } = setup();
    const first = gate.wait(scout, builder);
    await press(false);
    expect(await first).toBe(false);
    expect(await gate.wait(scout, builder)).toBe(false);
    expect(gate.now(scout, builder)).toBe(false);
    expect(asked).toHaveLength(1);
    later(REFUSED_MS);
    void gate.wait(scout, builder);
    expect(asked).toHaveLength(2);
  });

  it('gives a script its "once" at its next try, and only then', async () => {
    const { gate, asked, press, later } = setup();
    expect(gate.now(scout, builder)).toBe(false);
    expect(gate.now(scout, builder)).toBe(false);
    expect(asked).toHaveLength(1);
    await press(true);
    expect(gate.now(scout, builder)).toBe(true);
    expect(gate.now(scout, builder)).toBe(false);
    await press(true);
    later(ONCE_MS + 1);
    expect(gate.now(scout, builder)).toBe(false);
  });
});

describe('who the gate asks about', () => {
  const instance = { id: 'scout', version: 'v1', rev: 2, persona: 'Scout', name: 'Scout 2' };
  const instanceOf = (convo: string) => (convo === 'c1' ? instance : null);
  const agents = [{ id: 'acp', name: 'Claude' }, { id: 'a1', name: 'Builder' }];

  it('is the instance behind a conversation, or a guest by its name', () => {
    expect(moverOf({ by: 'acp', convo: 'c1' }, instanceOf, agents)).toEqual({ ...instance, guest: false });
    expect(moverOf({ by: 'a1' }, instanceOf, agents)).toEqual({ id: 'guest:a1', version: '', rev: 0, persona: 'Builder', name: 'Builder', guest: true });
  });

  it('is nobody for a closed conversation, an agent that left or the friend\'s script', () => {
    expect(moverOf({ by: 'acp', convo: 'c2' }, instanceOf, agents)).toBeNull();
    expect(moverOf({ by: 'a7' }, instanceOf, agents)).toBeNull();
    expect(moverOf({ by: 'acp' }, instanceOf, agents)).toBeNull();
    expect(moverOf({ friend: true }, instanceOf, agents)).toBeNull();
  });
});
