import { expect, it, vi } from 'vitest';
import { createAgentFileOps } from './agentOps.ts';
import type { ShareView } from './host.ts';

const share = (id: string, direction: 'out' | 'in', more: Partial<ShareView> = {}): ShareView => ({
  id, direction, kind: 'file', key: id, name: `${id}.txt`, about: '', files: [], state: 'offered', problem: '', received: 0, total: 7, ...more,
});

function setup(offer = vi.fn(async (_files: readonly File[], _about: string) => 'a1')) {
  const list = [share('a', 'out', { state: 'downloading', received: 3 }), share('b', 'in')];
  const files = { reachable: true, list: () => list, takeBack: vi.fn() };
  const say = vi.fn();
  return { offer, files, say, ops: createAgentFileOps({ files, offer, friendName: () => 'Mara', say }) };
}

it('offers a file under the name of the agent, and tells the player', async () => {
  const { ops, offer, say } = setup();
  const made = await ops.file_offer({ name: 'notes.md', blob: new Blob(['hello']), about: ' The plan ', agent: 'Billy' });
  expect(made).toEqual({ id: 'a1', name: 'notes.md', size_bytes: 5, from: 'mine', state: 'offered', friend_here: true });
  const [[file], about] = offer.mock.calls[0]!;
  expect([file!.name, await file!.text(), about]).toEqual(['notes.md', 'hello', 'From Billy: The plan']);
  expect(say).toHaveBeenCalledWith('Billy offers notes.md to Mara');
});

it('says why a file was not offered', async () => {
  const { ops, say } = setup(vi.fn(async () => Promise.reject(new Error('it is too large'))));
  await expect(ops.file_offer({ name: 'a', blob: new Blob(), agent: 'Billy' })).rejects.toMatchObject({ code: 'invalid', message: 'it is too large' });
  expect(say).not.toHaveBeenCalled();
});

it('lists what both offer, and takes back only what its player offers', async () => {
  const { ops, files } = setup();
  expect((await ops.file_offers({})).files).toEqual([
    { id: 'a', name: 'a.txt', size_bytes: 7, from: 'mine', state: 'downloading', received_bytes: 3 },
    { id: 'b', name: 'b.txt', size_bytes: 7, from: 'friend', state: 'offered' },
  ]);
  await expect(ops.file_offers({ take_back: 'b' })).rejects.toMatchObject({ code: 'not_found' });
  await ops.file_offers({ take_back: 'a' });
  expect(files.takeBack.mock.calls).toEqual([['a']]);
});
