import type { RuleSetState, RulesHost } from './types.ts';

/**
 * The list of rule sets in the AI Agent drawer: this player's own, each with a button that stops
 * it, the names of the friend's, and those of the friend's that also run in this page (shared
 * scripts), which the player can stop here too. Names and reasons are written by agents: text, never HTML.
 *
 * A row stays the same element while its set is listed: a button that is replaced between press and
 * release gets no click, and the player has to be able to stop a set whatever agents load meanwhile.
 */
export function renderRulesPanel(container: HTMLElement, host: RulesHost): void {
  const before = new Map([...container.children].map((el) => [(el as HTMLElement).dataset.set, el as HTMLElement]));
  const row = (key: string, name: string, state: RuleSetState, reason: string | undefined, what: string, hint: string, stop: () => void): HTMLElement => {
    const el = before.get(key) ?? document.createElement('div');
    el.dataset.set = key;
    el.className = 'ai-row';
    const text = el.querySelector('span') ?? el.appendChild(document.createElement('span'));
    text.className = 'status';
    text.textContent = `${name} · ${what} · ${state === 'error' ? 'stopped by an error' : state}`;
    text.title = reason ?? '';
    const button = el.querySelector('button');
    if (state !== 'running') {
      button?.remove();
    } else if (!button) {
      const made = document.createElement('button');
      made.textContent = 'Stop';
      made.title = hint;
      made.onclick = stop;
      el.append(made);
    }
    return el;
  };
  // A set of this player's and a copy of the friend's may have the same name: the keys tell them apart.
  const rows = host.list().map((set) =>
    row(
      `own:${set.name}`, set.name, set.state, set.reason,
      set.kind === 'table' ? 'rules' : set.shared ? 'shared script' : 'script',
      `Stops "${set.name}" at once. Your agent can start it again.`,
      () => host.stop(set.name),
    ),
  );
  const friend = host.friendSets();
  if (friend.length > 0) {
    const line = document.createElement('span');
    line.className = 'status';
    line.textContent = `Your friend's agent runs: ${friend.join(', ')}`;
    rows.push(line);
  }
  for (const copy of host.copies()) {
    rows.push(
      row(
        `copy:${copy.name}`, copy.name, copy.state, copy.reason,
        'shared by your friend\'s agent, runs in your page too',
        `Stops the copy of "${copy.name}" in your page at once. Your friend's page goes on running it, and their agent can start the copy again.`,
        () => host.stopCopy(copy.name),
      ),
    );
  }
  for (const old of [...container.children]) if (!rows.includes(old as HTMLElement)) old.remove();
  rows.forEach((row, i) => {
    if (container.children[i] !== row) container.insertBefore(row, container.children[i] ?? null);
  });
  container.classList.toggle('hidden', rows.length === 0);
}
