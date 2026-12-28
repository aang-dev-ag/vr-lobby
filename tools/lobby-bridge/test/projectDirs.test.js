import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { decidePermission } from '../src/acp/permissions.js';
import { startBridge } from '../src/bridge.js';
import { loadBridgeConfig } from '../src/config.js';

const MOCK = fileURLToPath(new URL('./fixtures/acp-mock-agent.js', import.meta.url));
const ORIGIN = 'http://localhost:5173';
const base = mkdtempSync(join(tmpdir(), 'lobby-projects-'));
after(() => rmSync(base, { recursive: true, force: true }));
const project = join(base, 'project');
const workspace = join(base, 'agent');
const elsewhere = join(base, 'elsewhere');
for (const dir of [join(project, 'src'), join(workspace, 'ui'), elsewhere]) mkdirSync(dir, { recursive: true });
writeFileSync(join(project, 'src', 'main.js'), '// the player\'s\n');
writeFileSync(join(elsewhere, 'secret.txt'), 'no\n');

/** @type {Array<() => unknown>} */
let cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups = [];
});

test('a project folder is read without asking, and a change in it is asked', async () => {
  const options = [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }];
  /** @param {string} kind @param {string} path @param {string[]} [readDirs] */
  const decide = (kind, path, readDirs = [project]) =>
    decidePermission({ sessionId: 's', toolCall: { toolCallId: 't', kind, locations: [{ path }] }, options }, { cwd: workspace, uiDir: join(workspace, 'ui'), readDirs });
  assert.deepEqual(await decide('read', join(project, 'src', 'main.js')), { auto: 'yes' });
  assert.deepEqual(await decide('search', join(project, 'src')), { auto: 'yes' });
  assert.ok('ask' in (await decide('edit', join(project, 'src', 'main.js'))), 'a change is asked');
  assert.ok('ask' in (await decide('read', join(elsewhere, 'secret.txt'))), 'another folder is not the project');
  assert.ok('ask' in (await decide('read', `${project}/../elsewhere/secret.txt`)), 'nor is a way out of it');
  assert.ok('ask' in (await decide('read', join(project, 'src', 'main.js'), [])), 'without a project it is asked as before');
  assert.deepEqual(await decide('edit', join(workspace, 'ui', 'a.json')), { auto: 'yes' }, 'the panel is as before');
});

test('config.json names the project folders', () => {
  writeFileSync(join(base, 'config.json'), JSON.stringify({ projects: [project] }));
  assert.deepEqual(loadBridgeConfig({ configDir: base }).projects, [project]);
  for (const bad of [project, [1], ['a', 'b', 'c', 'd', 'e'], ['']]) {
    writeFileSync(join(base, 'config.json'), JSON.stringify({ projects: bad }));
    assert.throws(() => loadBridgeConfig({ configDir: base }), /config\.projects/);
  }
  rmSync(join(base, 'config.json'));
});

/** @param {string} flags @param {string[]} projectDirs  @returns {Promise<(text: string) => Promise<string>>}  Asks, and resolves with the answer. */
async function hosted(flags, projectDirs) {
  const bridge = await startBridge({
    port: 0, origins: [ORIGIN], token: 't', requestTimeoutMs: 1000, log: () => {},
    acp: { command: `"${process.execPath}" "${MOCK}" ${flags}`, name: 'Mock', workspaceDir: join(mkdtempSync(join(base, 'ws-')), 'agent'), killGraceMs: 300, stripEnv: ['NODE_TEST_CONTEXT'], desktop: null, projectDirs },
  });
  cleanups.push(() => bridge.close());
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/page?token=t`, { origin: ORIGIN });
  cleanups.push(() => ws.terminate());
  /** @type {any[]} */
  const frames = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    frames.push(msg);
    if (msg.op !== undefined) ws.send(JSON.stringify({ id: msg.id, ok: true, result: {} }));
  });
  await once(ws, 'message');
  /** @param {() => unknown} ready */
  const until = async (ready) => {
    for (const deadline = Date.now() + 10_000; !ready(); ) {
      assert.ok(Date.now() < deadline, 'timed out');
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  const done = () => frames.filter((f) => f.event === 'agent_reply' && f.done);
  await until(() => frames.filter((f) => f.event === 'agent').at(-1)?.agent.status === 'idle');
  return async (text) => {
    const before = done().length;
    ws.send(JSON.stringify({ event: 'request', request: { text, peer_id: 1, at_ms: 5 } }));
    await until(() => done().length > before);
    return done().at(-1).text;
  };
}

test('an agent that takes folders is given the project, and told of it', async () => {
  const ask = await hosted('--http --dirs', [project]);
  const first = await ask('echo');
  assert.ok(first.includes(`a project folder of theirs: ${project}. You may read there freely.`), first);
  assert.ok(first.endsWith("The player's first request:\n\necho"));
  assert.deepEqual(JSON.parse(await ask('session')).dirs, [project]);
});

test('an agent that does not take folders is not sent them, and one without a project is told nothing of it', async () => {
  const plain = await hosted('--http', [project]);
  await plain('echo');
  assert.equal(JSON.parse(await plain('session')).dirs, undefined);
  const none = await hosted('--http --dirs', []);
  assert.ok(!(await none('echo')).includes('project folder'));
  assert.equal(JSON.parse(await none('session')).dirs, undefined);
});
