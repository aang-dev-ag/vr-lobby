import type { RulesHost } from './types.ts';

/**
 * The list of rule sets in the AI Agent drawer: this player's own, each with a button that stops
 * it, and the names of the friend's. Names and reasons are written by agents: text, never HTML.
 *
 * A row stays the same element while its set is listed: a button that is replaced between press and
 * release gets no click, and the player has to be able to stop a set whatever agents load meanwhile.
 */
export function renderRulesPanel(container: HTMLElement, host: RulesHost): void {
  const before = new Map([...container.children].map((el) => [(el as HTMLElement).dataset.set, el as HTMLElement]));
  const rows = host.list().map((set): HTMLElement => {
    const row = before.get(set.name) ?? document.createElement('div');
    row.dataset.set = set.name;
    row.className = 'ai-row';
    const text = row.querySelector('span') ?? row.appendChild(document.createElement('span'));
    text.className = 'status';
    const kind = set.kind === 'table' ? 'rules' : 'script';
    text.textContent = `${set.name} · ${kind} · ${set.state === 'error' ? 'stopped by an error' : set.state}`;
    text.title = set.reason ?? '';
    const button = row.querySelector('button');
    if (set.state !== 'running') {
      button?.remove();
    } else if (!button) {
      const stop = document.createElement('button');
      stop.textContent = 'Stop';
      stop.title = `Stops "${set.name}" at once. Your agent can start it again.`;
      stop.onclick = () => host.stop(set.name);
      row.append(stop);
    }
    return row;
  });
  const friend = host.friendSets();
  if (friend.length > 0) {
    const line = document.createElement('span');
    line.className = 'status';
    line.textContent = `Your friend's agent runs: ${friend.join(', ')}`;
    rows.push(line);
  }
  for (const old of [...container.children]) if (!rows.includes(old as HTMLElement)) old.remove();
  rows.forEach((row, i) => {
    if (container.children[i] !== row) container.insertBefore(row, container.children[i] ?? null);
  });
  container.classList.toggle('hidden', rows.length === 0);
}
