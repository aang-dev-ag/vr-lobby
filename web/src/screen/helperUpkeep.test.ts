import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHelperUpkeep, type HelperUpkeepDeps } from './helperUpkeep.ts';

function upkeep(agent: Partial<HelperUpkeepDeps['agent']> = {}) {
  const said: string[] = [];
  const full = { state: 'ready' as const, enabled: true, outdated: false, shelfOutdated: false, requestUpdate: () => true, ...agent };
  const helper = createHelperUpkeep({
    agent: full,
    address: () => ({ url: 'ws://127.0.0.1:1', token: '' }),
    buttons: { download: {} as HTMLButtonElement, start: {} as HTMLButtonElement },
    line: () => {},
    say: (text) => said.push(text),
    optIn: () => {},
    needed: () => true,
    sync: () => {},
    gone: () => false,
  });
  return { helper, said, agent: full };
}

describe('keeping the desktop helper up to date', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('says that a current one is up to date and keeps no connection for it', async () => {
    const { helper } = upkeep();
    await helper.update();
    await vi.advanceTimersByTimeAsync(0);
    expect(helper.menuText()).toEqual({ helperLabel: 'Update helper', helperStatus: 'Up to date' });
    expect(helper.busy).toBe(false);
    expect(helper.wanted).toBe(false);
  });

  it('asks an outdated one to replace itself and gives up when it does not come back', async () => {
    const { helper } = upkeep({ outdated: true });
    await helper.update();
    expect(helper.menuText()).toEqual({ helperLabel: 'Updating helper', helperStatus: 'Updating…' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(helper.busy).toBe(false);
    expect(helper.menuText().helperStatus).toBe('It did not come back after the update');
  });

  it('reports a failure only for an update that is under way', async () => {
    const { helper, said } = upkeep({ outdated: true });
    helper.updateFailed('nothing ran');
    expect(said).toEqual([]);
    await helper.update();
    helper.updateFailed('no rights');
    expect(helper.menuText().helperStatus).toBe('Update failed: no rights');
  });
});
