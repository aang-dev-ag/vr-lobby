#!/usr/bin/env node
// Counts balls that enter the goal of 02-goal.json and writes the score on its board. Ctrl-C stops it.
import { api, wait } from './client.js';

/** Things in somebody's hand: carrying the ball through the goal does not count. */
const held = new Set();
let score = 0;

for (;;) {
  const { events } = await api('events?max=500');
  const before = score;
  for (const change of events) {
    if (change.kind !== 'event') continue; // a spawn, a removal, …
    const { name, id, other } = change.event;
    if (name === 'grab') held.add(id);
    else if (name === 'release') held.delete(id);
    else if (name === 'enter' && id === 'goal' && !held.has(other)) score++;
  }
  if (score !== before) await api('update', { id: 'score', patch: { label: { text: String(score), size: 0.2 } } });
  await wait(0.5);
}
