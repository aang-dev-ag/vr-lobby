import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../agents/agentChat.ts';
import { ADDRESSED_MS, roomPresence } from './roomPresence.ts';

const chat: ChatMessage[] = [];
const presence = (headX: number, at = 0) =>
  roomPresence({
    puppets: () => ({ list: () => [{ id: 'p1' }], get: () => ({ pos: [0, 1.5, 0] }), holding: () => ({ right: 'brick' }) }),
    chat: () => chat,
    bodyOf: (by) => (by === 'a1' ? 'p1' : undefined),
    head: () => ({ x: headX, z: 0 }),
    isHeld: (id) => id !== 'sign',
    now: () => at,
  });

describe('who is where', () => {
  it('counts what a player holds, not what a puppet holds', () => {
    expect(presence(0).holds('stone')).toBe(true);
    expect(presence(0).holds('brick')).toBe(false);
    expect(presence(0).holds('sign')).toBe(false);
  });

  it('opens a window at the puppet of an agent that is far off and was not spoken to lately', () => {
    expect(presence(1).agentSpot('a1')).toBeNull();
    expect(presence(5).agentSpot('a1')).toEqual([0, 1.75, 0]);
    chat.push({ id: 1, at_ms: 0, from: 'player', text: 'show me', agent: { id: 'a1', name: 'Mason' } });
    expect(presence(5, 1000).agentSpot('a1')).toBeNull();
    expect(presence(5, ADDRESSED_MS).agentSpot('a1')).not.toBeNull();
  });
});
