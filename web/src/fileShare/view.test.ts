import { expect, it, vi } from 'vitest';
import type { ShareView } from './host.ts';
import { fileShareContent, sizeText, type FileShareModel } from './view.ts';

const share = (fields: Partial<ShareView>): ShareView & { question: string } => ({
  id: '1', direction: 'in', kind: 'file', key: 'k', name: 'film.mp4', about: '', files: [{ path: 'film.mp4', hash: '', size: 2_000_000 }], state: 'offered', problem: '', received: 0, total: 2_000_000, question: 'Download it?', ...fields,
});
const actions = { choose: vi.fn(), accept: vi.fn(), decline: vi.fn(), takeBack: vi.fn(), forget: vi.fn(), save: vi.fn() };
const shown = (model: Partial<FileShareModel>): string => JSON.stringify(fileShareContent({ note: '', friend: 'Ben', reachable: true, connected: true, inVR: false, shares: [], ...model }, actions));

it('asks about what the friend offers, and says how far everything is', () => {
  const asked = shown({ shares: [share({})] });
  for (const words of ['Download it?', '"Download"', 'No thanks', '2.0 MB']) expect(asked).toContain(words);
  expect(shown({ shares: [share({ state: 'downloading', received: 500_000 })] })).toContain('Downloading: 500 KB of 2.0 MB');
  expect(shown({ reachable: false, connected: false, shares: [share({ state: 'downloading', received: 500_000 })] })).toContain('Goes on when Ben is back');
  expect(shown({ shares: [share({ direction: 'out' })] })).toContain('Ben is asked whether');
  expect(shown({ reachable: false, connected: false, shares: [share({ direction: 'out' })] })).toContain('when they are here');
  expect(shown({ reachable: false })).toContain('has to be reloaded');
});

it('sizes in words', () => expect([12, 1500, 2_340_000, 34_000_000].map(sizeText)).toEqual(['12 bytes', '2 KB', '2.3 MB', '34 MB']));
