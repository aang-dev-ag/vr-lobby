import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGE_MS, NearMessages } from './nearMessages.ts';

const at = (x: number): THREE.Vector3 => new THREE.Vector3(x, 1.5, 0);

function room() {
  const held = new Set<string>();
  const things: Record<string, number[]> = { saw: [0, 1, 0], pile: [10, 1, 0] };
  const messages = new NearMessages({ at: (id) => things[id] ?? null, holds: (id) => held.has(id) });
  return { messages, held };
}

describe('messages about things', () => {
  it('are seen only from near, and stay until the player is clearly away', () => {
    const { messages } = room();
    const seen = vi.fn();
    messages.post('Good cut', { things: ['saw'] }, 0, seen);
    messages.update(1, at(4));
    expect(messages.shown).toEqual([]);
    expect(seen).not.toHaveBeenCalled();
    messages.update(2, at(2));
    expect(messages.shown).toEqual(['Good cut']);
    messages.update(3, at(2.8));
    expect(messages.shown).toEqual(['Good cut']);
    messages.update(4, at(3.2));
    expect(messages.shown).toEqual([]);
    messages.update(5, at(1));
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('are near to whoever holds or has just pressed one of the set\'s things', () => {
    const { messages, held } = room();
    messages.post('It stands', { things: ['saw'], mine: ['pile'] }, 0);
    held.add('pile');
    messages.update(1, at(6));
    expect(messages.shown).toEqual(['It stands']);
    held.clear();
    messages.post('Later', { things: ['saw'] }, 20_000);
    messages.update(20_001, at(6));
    expect(messages.shown).toEqual([]);
    messages.touched('saw', 20_002);
    messages.update(20_003, at(6));
    expect(messages.shown).toEqual(['Later']);
  });

  it('go by themselves, seen or not, and only a few are kept', () => {
    const { messages } = room();
    for (const n of [1, 2, 3, 4, 5]) messages.post(`m${n}`, { things: ['saw'] }, 0);
    messages.update(1, at(0));
    expect(messages.shown).toEqual(['m2', 'm3', 'm4', 'm5']);
    messages.update(MESSAGE_MS, at(0));
    expect(messages.shown).toEqual([]);
    messages.post('nowhere', { things: ['gone'] }, 0);
    messages.update(1, at(0));
    expect(messages.shown).toEqual([]);
  });
});
