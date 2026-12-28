import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createDesktop } from '../src/acp/desktop.js';

const ID = '892fb04b-40d1-49c1-9f5b-77eb4320f406';
const OTHER = '11111111-2222-4333-8444-555555555555';
const home = mkdtempSync(join(tmpdir(), 'lobby-desktop-test-'));
after(() => rmSync(home, { recursive: true, force: true }));
mkdirSync(join(home, 'sessions'));
mkdirSync(join(home, 'projects', 'C--work'), { recursive: true });
writeFileSync(join(home, 'projects', 'C--work', `${ID}.jsonl`), '{}\n');

/** @param {string} name @param {object} entry */
const running = (name, entry) => writeFileSync(join(home, 'sessions', name), JSON.stringify(entry));

test('a conversation is known by its file, whatever folder it was started in', () => {
  const desktop = createDesktop({ home });
  assert.equal(desktop.has(ID), true);
  assert.equal(desktop.has(OTHER), false);
  assert.equal(desktop.has('../C--work/x'), false);
  assert.equal(createDesktop({ home: join(home, 'nowhere') }).has(ID), false);
});

test('the app has a conversation while a process of its own that is alive is listed for it', () => {
  const desktop = createDesktop({ home });
  assert.equal(desktop.holds(ID), false);
  // The agent's own process, and one of the app that has ended, do not count.
  running('1.json', { pid: process.pid, sessionId: ID, entrypoint: 'sdk-ts' });
  running('2.json', { pid: 2 ** 30, sessionId: ID, entrypoint: 'claude-desktop' });
  running('3.json', { pid: process.pid, sessionId: OTHER, entrypoint: 'claude-desktop' });
  writeFileSync(join(home, 'sessions', '4.json'), `{ "sessionId": "${ID}", half`);
  assert.equal(desktop.holds(ID), false);
  assert.equal(desktop.holds(OTHER), true);
  running('5.json', { pid: process.pid, sessionId: ID, entrypoint: 'claude-desktop' });
  assert.equal(desktop.holds(ID), true);
  assert.equal(desktop.holds('not an id'), false);
});

test('opening asks the command once, and says what came of it', async () => {
  /** @type {Array<[string, string]>} */
  const ran = [];
  /** @type {number | null} */
  let code = 0;
  const desktop = createDesktop({ home, run: async (id, cwd) => (ran.push([id, cwd]), code) });
  assert.deepEqual(await desktop.open(ID, 'C:/work'), { ok: true }, 'the app has it already');
  const unknown = await desktop.open('22222222-2222-4333-8444-555555555555', 'C:/work');
  assert.equal(unknown.ok, false);
  assert.deepEqual(ran, []);

  rmSync(join(home, 'sessions', '5.json'));
  assert.deepEqual(await desktop.open(ID, 'C:/work'), { ok: true });
  assert.deepEqual(ran, [[ID, 'C:/work']]);
  code = 1;
  const refused = await desktop.open(ID, 'C:/work');
  assert.ok(!refused.ok && /did not take/.test(refused.message));
  code = null;
  const missing = await desktop.open(ID, 'C:/work');
  assert.ok(!missing.ok && /claude/.test(missing.message));
});
