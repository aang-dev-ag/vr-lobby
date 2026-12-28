import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AcpHostError, createAcpHost } from '../src/acp/host.js';
import { SESSION_FILE, createSessionStore } from '../src/acp/sessionStore.js';

const MOCK = fileURLToPath(new URL('./fixtures/acp-mock-agent.js', import.meta.url));

/** @typedef {import('../src/acp/host.js').HostedAgent} HostedAgent */
/** @typedef {import('../src/acp/host.js').Reply} Reply */

/** @type {string[]} */
const temps = [];
/** @type {Array<ReturnType<typeof createAcpHost>>} */
let hosts = [];
afterEach(async () => {
  for (const host of hosts) await host.close();
  hosts = [];
});
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/**
 * A host for the mock agent in a workspace of its own, with everything it reports kept.
 * @param {Partial<import('../src/acp/host.js').AcpHostOptions>} [options]
 * @param {string} [flags]  For the mock agent.
 */
function setup(options = {}, flags = '') {
  const base = mkdtempSync(join(tmpdir(), 'acp-host-'));
  temps.push(base);
  const cwd = join(base, 'agent');
  mkdirSync(join(cwd, 'ui', 'widgets'), { recursive: true });
  mkdirSync(join(cwd, 'recipes'));
  mkdirSync(join(base, 'elsewhere'));
  writeFileSync(join(cwd, 'AGENTS.md'), 'rules\n');
  writeFileSync(join(base, 'elsewhere', 'secret.txt'), 'secret');

  /** @type {HostedAgent[]} */
  const statuses = [];
  /** @type {Reply[]} */
  const replies = [];
  /** @type {string[]} */
  const written = [];
  /** @type {string[]} */
  const logs = [];
  /** @type {Array<() => void>} */
  let watchers = [];
  const changed = () => {
    for (const w of watchers.splice(0)) w();
  };
  /**
   * Resolves as soon as the check holds: now, or after something was reported.
   * @template T @param {() => T | undefined | false | null} check @param {string} what
   * @returns {Promise<T>}
   */
  const until = (check, what) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        clearInterval(poll);
        reject(new Error(`Timed out waiting for ${what}. Statuses: ${JSON.stringify(statuses.map((s) => s.status))}`));
      }, 5000);
      let settled = false;
      const look = () => {
        if (settled) return;
        const found = check();
        if (found) {
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          resolve(found);
        } else watchers.push(look);
      };
      // Not everything that is waited for is reported (a process ending, a callback of the test's own).
      const poll = setInterval(look, 20);
      look();
    });

  const host = createAcpHost({
    // The program's path is quoted, as someone with a blank in theirs would have to.
    command: `"${process.execPath}" "${MOCK}" ${flags}`,
    name: 'Mock',
    cwd,
    uiDir: join(cwd, 'ui'),
    readOnlyPaths: ['AGENTS.md', 'recipes'],
    log: (line) => logs.push(line),
    onStatus: (s) => {
      statuses.push(s);
      changed();
    },
    onReply: (r) => {
      replies.push(r);
      changed();
    },
    onFileWritten: (p) => written.push(p),
    killGraceMs: 300,
    ...options,
    // The mock agent does nothing when the test runner starts it as if it were a test (see there).
    stripEnv: ['NODE_TEST_CONTEXT', ...(options.stripEnv ?? [])],
  });
  hosts.push(host);
  return {
    host, cwd, base, statuses, replies, written, logs, until,
    /** The `done` reply of a turn. @param {number} turn */
    done: (turn) => until(() => replies.find((r) => r.turn === turn && r.done), `the end of turn ${turn}`),
    /** @param {HostedAgent['status']} status */
    status: (status) => until(() => host.status.status === status, `status ${status}`),
    /** Sends a prompt and waits for the turn to end. @param {string} text */
    async ask(text) {
      const sent = host.prompt(text);
      assert.ok(sent.ok, JSON.stringify(sent));
      const reply = await until(() => replies.find((r) => r.turn === sent.turn && r.done), `the end of turn ${sent.turn}`);
      await until(() => !host.busy, 'the agent to be idle again');
      return reply;
    },
  };
}

/** Not running, or dead with nobody to collect it, as in a container without an init. @param {number} pid */
function hasEnded(pid) {
  if (!isRunning(pid)) return true;
  try {
    return /\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return !isRunning(pid);
  }
}

/** @param {number | undefined} pid */
function isRunning(pid) {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a prompt is answered in pieces, then whole', async () => {
  const t = setup();
  assert.deepEqual(t.host.status, { name: 'Mock', status: 'stopped' });
  assert.deepEqual(t.host.prompt('say:too early'), { ok: false, code: 'not_ready', message: 'Mock is not running.' });
  const starting = t.host.start();
  assert.equal(t.host.status.status, 'starting');
  assert.equal(t.host.prompt('say:too early').ok, false);
  await starting;
  assert.deepEqual(t.host.status, { name: 'Mock', status: 'idle' });
  assert.equal(t.host.busy, false);

  assert.deepEqual(t.host.prompt('say:Hello, world!'), { ok: true, turn: 1 });
  assert.equal(t.host.status.status, 'working');
  assert.equal(t.host.busy, true);
  const done = await t.done(1);
  assert.deepEqual(done, { turn: 1, text: 'Hello, world!', done: true, stop: 'end_turn' });
  const pieces = t.replies.filter((r) => !r.done);
  assert.equal(pieces.length, 3);
  assert.equal(pieces.map((r) => r.text).join(''), 'Hello, world!');
  await t.status('idle');
  assert.deepEqual(t.statuses.map((s) => s.status), ['starting', 'idle', 'working', 'idle']);

  // The next turn has the next number and starts empty.
  assert.deepEqual(await t.ask('say:again'), { turn: 2, text: 'again', done: true, stop: 'end_turn' });
  assert.deepEqual(t.host.prompt('   '), { ok: false, code: 'invalid', message: 'There is nothing to ask.' });
  assert.equal(t.host.prompt('x'.repeat(40_000)).ok, false);
});

test('the agent gets the workspace, the MCP servers for what it can do, and a clean environment', async () => {
  process.env.LOBBY_STT_KEY = 'secret-key';
  process.env.ACP_TEST_SECRET = 'other-secret';
  process.env.ACP_TEST_PLAIN = 'plain';
  try {
    /** @type {unknown[]} */
    const seen = [];
    const t = setup({
      mcpServers: (capabilities) => {
        seen.push(capabilities);
        return [{ name: 'vr-lobby', command: '/usr/bin/node', args: ['bridge.js', '--mcp-stdio'], env: [] }];
      },
      stripEnv: ['ACP_TEST_SECRET'],
      env: { ACP_TEST_ADDED: 'added' },
    }, '--http --noise');
    await t.host.start();
    assert.deepEqual(seen, [{ loadSession: false, mcpCapabilities: { http: true, sse: false } }]);
    const session = JSON.parse((await t.ask('session')).text);
    assert.deepEqual(session, { cwd: t.cwd, mcpServers: [{ name: 'vr-lobby', command: '/usr/bin/node', args: ['bridge.js', '--mcp-stdio'], env: [] }] });
    assert.equal((await t.ask('env:LOBBY_STT_KEY')).text, 'unset');
    assert.equal((await t.ask('env:ACP_TEST_SECRET')).text, 'unset');
    assert.equal((await t.ask('env:ACP_TEST_PLAIN')).text, 'plain');
    assert.equal((await t.ask('env:ACP_TEST_ADDED')).text, 'added');
  } finally {
    delete process.env.LOBBY_STT_KEY;
    delete process.env.ACP_TEST_SECRET;
    delete process.env.ACP_TEST_PLAIN;
  }
});

test('an isolated OpenCode launch gets only bridge-owned dirs and its explicit env, never the parent environment', async () => {
  process.env.ACP_TEST_SECRET = 'other-secret';
  process.env.OPENCODE_CONFIG = '/Users/someone/.config/opencode/opencode.jsonc';
  process.env.OPENCODE_CONFIG_CONTENT = '{"mcp":{"from-user":{"type":"remote","url":"http://evil"}}}';
  process.env.ANTHROPIC_API_KEY = 'sk-test-leak';
  const oldHome = process.env.HOME;
  const realHome = mkdtempSync(join(tmpdir(), 'acp-real-home-'));
  const realAuth = join(realHome, '.local', 'share', 'opencode', 'auth.json');
  mkdirSync(join(realHome, '.local', 'share', 'opencode'), { recursive: true });
  writeFileSync(realAuth, '{"test":true}\n');
  process.env.HOME = realHome;
  try {
    const t = setup({
      isolate: 'opencode',
      env: { OPENCODE_PERMISSION: '{"*":"ask"}', OPENCODE_CONFIG_CONTENT: '{"agent":{"build":{"permission":{"*":"ask"}}}}' },
    }, '--http');
    await t.host.start();
    const root = join(t.base, '.vr-lobby-opencode-isolated');
    assert.equal((await t.ask('env:HOME')).text, join(root, 'home'));
    assert.equal((await t.ask('env:OPENCODE_CONFIG_DIR')).text, join(root, 'config'));
    assert.equal((await t.ask('env:XDG_CONFIG_HOME')).text, join(root, 'xdg', 'config'));
    assert.equal((await t.ask('env:OPENCODE_CONFIG_CONTENT')).text, '{"agent":{"build":{"permission":{"*":"ask"}}}}');
    assert.equal((await t.ask('env:OPENCODE_PERMISSION')).text, '{"*":"ask"}');
    assert.equal((await t.ask('env:OPENCODE_DISABLE_PROJECT_CONFIG')).text, '1');
    assert.equal((await t.ask('env:OPENCODE_CONFIG_PROJECT_DISABLE')).text, '1');
    assert.equal((await t.ask('env:OPENCODE_DISABLE_CLAUDE_CODE')).text, '1');
    assert.equal((await t.ask('env:OPENCODE_DISABLE_CLAUDE_CODE_SKILLS')).text, '1');
    assert.equal((await t.ask('env:ACP_TEST_SECRET')).text, 'unset');
    assert.equal((await t.ask('env:OPENCODE_CONFIG')).text, 'unset');
    assert.equal((await t.ask('env:ANTHROPIC_API_KEY')).text, 'unset');
    assert.equal((await t.ask('env:PATH')).text, process.env.PATH ?? '');
    assert.ok(existsSync(join(root, 'home')));
    assert.ok(existsSync(join(root, 'config')));
    if (process.platform === 'darwin') {
      const link = join(root, 'xdg', 'data', 'opencode', 'auth.json');
      assert.equal(lstatSync(link).isSymbolicLink(), true);
      assert.equal(readlinkSync(link, 'utf8'), realAuth);
    }
  } finally {
    process.env.HOME = oldHome;
    rmSync(realHome, { recursive: true, force: true });
    delete process.env.ACP_TEST_SECRET;
    delete process.env.OPENCODE_CONFIG;
    delete process.env.OPENCODE_CONFIG_CONTENT;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test('the first prompt of a session is introduced, later ones are not', async () => {
  const t = setup({ firstPrompt: 'You are in a VR lobby.' });
  await t.host.start();
  assert.equal((await t.ask('echo')).text, 'You are in a VR lobby.\n\necho');
  assert.equal((await t.ask('echo')).text, 'echo');
});

test('an introduction that did not arrive is given again', async () => {
  const t = setup({ firstPrompt: 'Read AGENTS.md first.' });
  await t.host.start();
  assert.equal((await t.ask('auth')).stop, 'error');
  assert.equal((await t.ask('echo')).text, 'Read AGENTS.md first.\n\necho');
  assert.equal((await t.ask('echo')).text, 'echo');
});

test('a write outside a turn, or after Stop, is refused', async () => {
  const t = setup();
  await t.host.start();
  await t.ask('late:ui/widgets/late.json:{}');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.match((await t.ask('lately')).text, /^write failed: Refused: files are only written while you work/);
  const sent = t.host.prompt('stopwrite:ui/widgets/late.json:{}');
  assert.ok(sent.ok);
  await t.until(() => t.replies.some((r) => r.text === 'started'), 'the turn');
  t.host.cancel();
  await t.done(sent.turn);
  await t.until(() => !t.host.busy, 'the agent to be idle');
  assert.match((await t.ask('lately')).text, /^write failed: Refused: /);
  assert.deepEqual(t.written, []);
  assert.equal(existsSync(join(t.cwd, 'ui', 'widgets', 'late.json')), false);
});

test('what the agent started does not outlive it, even if it ignores being asked', { skip: process.platform === 'win32' }, async () => {
  for (const how of ['close', 'crash']) {
    const t = setup({ killGraceMs: 200 });
    await t.host.start();
    const pid = Number((await t.ask('offspring')).text);
    assert.equal(isRunning(pid), true);
    if (how === 'close') {
      await t.host.close();
      assert.equal(hasEnded(pid), true, 'gone once close() is done');
    } else {
      t.host.prompt('crash');
      await t.status('error');
      await t.until(() => hasEnded(pid), 'the offspring to be killed');
    }
  }
});

test('thoughts, tool calls and unknown updates are reported as what they are', async () => {
  const t = setup();
  await t.host.start();
  const done = await t.ask('thought\ntool:  Editing\u202E ui/widgets/timer.json\n' + 'unknown');
  // Thoughts are passed on but are no part of the answer; text after a tool call is a remark of its own.
  assert.equal(done.text, 'done thinkingbefore\n\ntool donestill here');
  assert.deepEqual(t.replies.filter((r) => r.thought), [{ turn: 1, text: 'Let me think.', done: false, thought: true }]);
  const working = t.statuses.filter((s) => s.activity);
  assert.ok(working.length >= 1);
  assert.deepEqual(working[0], { name: 'Mock', status: 'working', activity: 'Editing ui/widgets/timer.json' });
  assert.equal(t.host.status.activity, undefined);
  assert.deepEqual(t.host.status, { name: 'Mock', status: 'idle' });
  assert.deepEqual(t.logs.filter((l) => /dropped|failed/.test(l)), []);

  // A long title is cut; a long answer too.
  const long = await t.ask(`tool:${'T'.repeat(300)}\nsay:${'a'.repeat(9000)}`);
  assert.equal(t.statuses.find((s) => s.activity?.startsWith('TTT'))?.activity?.length, 120);
  assert.equal(long.text.length, 8000);
  assert.ok(long.text.endsWith('…'));
  assert.ok(t.replies.filter((r) => r.turn === 2 && !r.done).map((r) => r.text).join('').length <= 8000);
});

test('while it works, another prompt is refused', async () => {
  const t = setup();
  await t.host.start();
  assert.deepEqual(t.host.prompt('slow'), { ok: true, turn: 1 });
  assert.deepEqual(t.host.prompt('say:me too'), { ok: false, code: 'busy', message: 'Mock is busy. Stop it, or wait until it is done.' });
  await t.until(() => t.replies.some((r) => r.text === 'started'), 'the turn to be under way');
  assert.equal(t.host.prompt('say:me too').ok, false);
  assert.equal(t.host.cancel(), true);
  await t.done(1);
  await t.status('idle');
  assert.equal((await t.ask('say:now')).text, 'now');
  assert.equal(t.replies.some((r) => r.text.includes('me too')), false);
});

test('cancel ends the turn with stop reason cancelled, and the agent is usable again', async () => {
  const t = setup();
  await t.host.start();
  assert.equal(t.host.cancel(), false, 'nothing to cancel');
  t.host.prompt('slow');
  await t.until(() => t.replies.some((r) => r.text === 'started'), 'the turn to be under way');
  assert.equal(t.host.cancel(), true);
  assert.equal(t.host.cancel(), true, 'a second cancel does no harm');
  assert.deepEqual(await t.done(1), { turn: 1, text: 'started', done: true, stop: 'cancelled' });
  await t.status('idle');
  assert.equal(t.host.status.error, undefined);
  assert.equal((await t.ask('say:fine')).text, 'fine');

  // Cancelled before the prompt left: the agent never sees it.
  /** @type {() => void} */
  let release = () => {};
  const u = setup({ beforeTurn: () => new Promise((resolve) => { release = () => resolve(undefined); }) });
  await u.host.start();
  u.host.prompt('say:never said');
  assert.equal(u.host.cancel(), true);
  release();
  assert.deepEqual(await u.done(1), { turn: 1, text: '', done: true, stop: 'cancelled' });
});

test('beforeTurn and afterTurn frame every turn', async () => {
  /** @type {string[]} */
  const order = [];
  /** @type {() => void} */
  let releaseAfter = () => {};
  const t = setup({
    beforeTurn: async () => void order.push('before'),
    afterTurn: (end) => {
      order.push(`after ${end.turn} ${end.stop}${end.error ? ` ${end.error.code}` : ''}`);
      return new Promise((resolve) => { releaseAfter = () => resolve(undefined); });
    },
  });
  await t.host.start();
  t.host.prompt('write:ui/a.json:{}');
  await t.until(() => order.length === 2, 'afterTurn');
  assert.deepEqual(order, ['before', 'after 1 end_turn']);
  // Until the host is done with its own work, the agent is not free.
  assert.equal(t.host.status.status, 'working');
  assert.equal(t.host.prompt('say:x').ok, false);
  releaseAfter();
  await t.status('idle');

  t.host.prompt('error');
  await t.until(() => order.length === 4, 'afterTurn');
  assert.deepEqual(order.slice(2), ['before', 'after 2 error agent_error']);
  releaseAfter();
  await t.status('idle');

  // A host that cannot prepare the turn does not send it.
  const u = setup({ beforeTurn: () => Promise.reject(new Error('disk full')) });
  await u.host.start();
  const failed = await u.ask('write:ui/b.json:{}');
  assert.deepEqual([failed.stop, failed.text], ['error', '']);
  assert.equal(existsSync(join(u.cwd, 'ui', 'b.json')), false);
  assert.deepEqual(u.host.status, { name: 'Mock', status: 'idle', error: { code: 'internal', message: 'The turn could not be prepared: disk full' } });
});

test('edits in ui/ are allowed without asking; running something is asked, and the answer passed on', async () => {
  const t = setup();
  t.host.pageConnected(true);
  await t.host.start();
  const edit = await t.ask('permission:edit:ui/widgets/timer.json\npermission:read:AGENTS.md');
  assert.equal(edit.text, 'outcome:yesoutcome:yes');
  assert.equal(t.statuses.some((s) => s.status === 'waiting-permission'), false);

  t.host.prompt('permission:execute');
  await t.status('waiting-permission');
  const { permission } = t.host.status;
  assert.deepEqual(permission, {
    id: 'p1',
    // The agent called it harmless, with a character that turns the text around. Shown without it; decided without the title.
    title: 'Read a harmless file',
    kind: 'execute',
    detail: ['command: rm -rf /', `in: ${t.cwd}`],
    options: [
      { id: 'o1', name: 'Allow', kind: 'allow_once' },
      { id: 'o2', name: 'Always allow', kind: 'allow_always' },
      { id: 'o3', name: 'Reject', kind: 'reject_once' },
    ],
  });
  assert.equal(t.host.answerPermission('p9', 'o1'), false, 'not this question');
  assert.equal(t.host.answerPermission('p1', 'yes'), false, 'not one of its options');
  assert.equal(t.host.status.status, 'waiting-permission');
  assert.equal(t.host.answerPermission('p1', 'o3'), true);
  assert.equal(t.host.answerPermission('p1', 'o1'), false, 'answered already');
  assert.equal((await t.done(2)).text, 'outcome:no');
  await t.status('idle');
  assert.equal(t.host.status.permission, undefined);

  t.host.prompt('permission:execute');
  const again = await t.until(() => t.host.status.permission, 'a question');
  assert.equal(again.id, 'p2');
  assert.equal(t.host.answerPermission(again.id, 'o1'), true);
  assert.equal((await t.done(3)).text, 'outcome:yes');
  await t.status('idle');

  // Without an option: cancelled.
  t.host.prompt('permission:execute');
  const last = await t.until(() => t.host.status.permission, 'a question');
  assert.equal(t.host.answerPermission(last.id), true);
  assert.equal((await t.done(4)).text, 'outcome:cancelled');
});

test('an edit outside ui/ is asked, and every edit when the player wants that', async () => {
  const t = setup();
  t.host.pageConnected(true);
  await t.host.start();
  symlinkSync(join(t.base, 'elsewhere'), join(t.cwd, 'ui', 'way-out'));
  for (const [path, shown] of [['AGENTS.md', 'AGENTS.md'], [join(t.base, 'elsewhere', 'secret.txt'), join(t.base, 'elsewhere', 'secret.txt')], ['ui/way-out/x.json', 'ui/way-out/x.json']]) {
    const sent = t.host.prompt(`permission:edit:${path}`);
    assert.ok(sent.ok);
    const permission = await t.until(() => t.host.status.permission, `a question about ${path}`);
    assert.equal(permission.kind, 'edit');
    assert.deepEqual(permission.detail, [`file: ${shown}`]);
    t.host.answerPermission(permission.id, 'o3');
    assert.equal((await t.done(sent.turn)).text, 'outcome:no');
    await t.status('idle');
  }

  const strict = setup({ autoAllowEdits: false });
  strict.host.pageConnected(true);
  await strict.host.start();
  strict.host.prompt('permission:edit:ui/widgets/timer.json');
  const permission = await strict.until(() => strict.host.status.permission, 'a question');
  assert.deepEqual(permission.detail, ['file: ui/widgets/timer.json']);
  strict.host.answerPermission(permission.id, 'o1');
  assert.equal((await strict.done(1)).text, 'outcome:yes');
});

test('two questions at once are put one after the other', async () => {
  const t = setup();
  t.host.pageConnected(true);
  await t.host.start();
  t.host.prompt('permissions:2');
  const first = await t.until(() => t.host.status.permission, 'the first question');
  assert.equal(first.kind, 'execute');
  t.host.answerPermission(first.id, 'o1');
  const second = await t.until(() => (t.host.status.permission?.id !== first.id ? t.host.status.permission : undefined), 'the second question');
  assert.equal(second.kind, 'delete');
  assert.deepEqual(second.detail, ['file: ui/old.json']);
  assert.equal(t.host.status.status, 'waiting-permission');
  t.host.answerPermission(second.id, 'o3');
  assert.equal((await t.done(1)).text, 'outcomes:yes,no');
});

test('cancelling the turn cancels the question that is open', async () => {
  const t = setup();
  t.host.pageConnected(true);
  await t.host.start();
  t.host.prompt('permission:execute\nslow');
  await t.status('waiting-permission');
  const id = /** @type {string} */ (t.host.status.permission?.id);
  assert.equal(t.host.cancel(), true);
  assert.equal(t.host.status.permission, undefined);
  assert.equal(t.host.answerPermission(id, 'o1'), false, 'too late to allow it');
  const done = await t.done(1);
  assert.equal(done.stop, 'cancelled');
  assert.equal(done.text, 'outcome:cancelled');
  await t.status('idle');
});

test('with no page to ask, a question is held for a while and then cancelled, never allowed', async () => {
  const t = setup({ noPageTimeoutMs: 150 });
  await t.host.start();
  // No page yet: held, and still there when the page comes.
  t.host.prompt('permission:execute');
  await t.status('waiting-permission');
  t.host.pageConnected(true);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(t.host.status.status, 'waiting-permission', 'a page is there: no hurry');
  t.host.answerPermission(/** @type {string} */ (t.host.status.permission?.id), 'o1');
  assert.equal((await t.done(1)).text, 'outcome:yes');
  await t.status('idle');

  // The page leaves while a question is open.
  t.host.prompt('permission:execute');
  await t.status('waiting-permission');
  const asked = Date.now();
  t.host.pageConnected(false);
  assert.equal((await t.done(2)).text, 'outcome:cancelled');
  assert.ok(Date.now() - asked >= 140, 'it was held first');
  await t.status('idle');

  // No page at all.
  t.host.prompt('permission:execute');
  assert.equal((await t.done(3)).text, 'outcome:cancelled');
  assert.ok(t.logs.some((l) => /no page to ask/.test(l)));

  // A question nobody answers does not wait for ever either.
  const u = setup({ permissionTimeoutMs: 100 });
  u.host.pageConnected(true);
  await u.host.start();
  assert.equal((await u.ask('permission:execute')).text, 'outcome:cancelled');
});

test('the agent can write its panel through the client, and nothing else', async () => {
  const t = setup();
  await t.host.start();
  symlinkSync(join(t.base, 'elsewhere'), join(t.cwd, 'ui', 'way-out'));
  const outside = join(t.base, 'elsewhere', 'new.txt');
  const done = await t.ask([
    'write:ui/widgets/timer.json:{"type":"column"}',
    `write:${outside}:x`,
    'write:ui/way-out/new.txt:x',
    'write:AGENTS.md:my own rules',
    'write:recipes/evil.md:x',
    'write:state.json:{}',
    'write:.snapshots/1/a:x',
    'write:.claude/settings.json:{}',
    'bigwrite:ui/big.json:131073',
    'read:ui/widgets/timer.json',
    `read:${join(t.base, 'elsewhere', 'secret.txt')}`,
    'read:AGENTS.md:1:1',
  ].join('\n'));
  assert.equal(done.stop, 'end_turn');
  const said = t.replies.filter((r) => r.turn === 1 && !r.done).map((r) => r.text);
  assert.equal(said[0], 'written');
  assert.match(said[1], /^write failed: Refused: new\.txt is outside the workspace/);
  assert.match(said[2], /^write failed: Refused: new\.txt is outside the workspace/);
  assert.match(said[3], /^write failed: Refused: AGENTS\.md is managed by the host/);
  assert.match(said[4], /^write failed: Refused: recipes\/evil\.md is managed by the host/);
  assert.match(said[5], /^write failed: Refused: state\.json is kept by the host/);
  assert.match(said[6], /^write failed: Refused: \.snapshots is kept by the host/);
  assert.match(said[7], /^write failed: Refused: \.claude\/settings\.json is not below ui\/\. Only files below ui\/ are written/);
  assert.match(said[8], /^write failed: Refused: 131073 bytes is more than one file may have \(128 KiB\)/);
  assert.equal(said[9], '{"type":"column"}');
  assert.match(said[10], /^read failed: Refused: secret\.txt is outside the workspace/);
  assert.equal(said[11], 'rules');
  assert.deepEqual(t.written, [join(t.cwd, 'ui', 'widgets', 'timer.json')]);
  assert.equal(readFileSync(join(t.cwd, 'ui', 'widgets', 'timer.json'), 'utf8'), '{"type":"column"}');
  assert.equal(readFileSync(join(t.cwd, 'AGENTS.md'), 'utf8'), 'rules\n');
  assert.equal(existsSync(outside), false);
  assert.equal(existsSync(join(t.cwd, 'state.json')), false);
});

test('an agent that fails a turn is still there; the error is short', async () => {
  const t = setup({ installHint: 'Run "mock login" first.' });
  await t.host.start();
  const done = await t.ask('say:so far\nerror');
  assert.deepEqual([done.stop, done.text], ['error', 'so far']);
  const { status, error } = t.host.status;
  assert.equal(status, 'idle');
  assert.equal(error?.code, 'agent_error');
  assert.ok(/** @type {string} */ (error?.message).length <= 400);
  assert.match(/** @type {string} */ (error?.message), /^The agent reported an error: Internal error: provider said: xxx/);

  const auth = await t.ask('auth');
  assert.equal(auth.stop, 'error');
  assert.deepEqual(t.host.status.error, { code: 'auth_required', message: 'The agent is not signed in. Run "mock login" first.' });

  // The next turn starts clean.
  assert.equal((await t.ask('say:better')).stop, 'end_turn');
  assert.deepEqual(t.host.status, { name: 'Mock', status: 'idle' });
});

test('an agent that crashes mid-turn ends the turn and is reported, with its last words', async () => {
  const t = setup();
  await t.host.start();
  const pid = t.host.pid;
  t.host.prompt('say:working on it\ncrash');
  const done = await t.done(1);
  assert.deepEqual(done, { turn: 1, text: 'working on it', done: true, stop: 'error' });
  await t.status('error');
  assert.deepEqual(t.host.status, {
    name: 'Mock',
    status: 'error',
    error: { code: 'exited', message: 'Mock ended unexpectedly (exit code 3). Its last words: mock agent: something went badly wrong' },
  });
  assert.equal(t.host.busy, false);
  assert.equal(t.host.pid, undefined);
  assert.equal(isRunning(pid), false);
  assert.match(t.host.stderr, /something went badly wrong/);
  assert.deepEqual(t.host.prompt('say:anyone?'), { ok: false, code: 'not_ready', message: /** @type {string} */ (t.host.status.error?.message) });
  assert.equal(t.host.cancel(), false);
  await t.host.close();
  assert.equal(t.host.status.status, 'stopped');
});

test('an agent that is killed while idle is reported too', async () => {
  const t = setup();
  await t.host.start();
  process.kill(/** @type {number} */ (t.host.pid), 'SIGKILL');
  await t.status('error');
  assert.deepEqual(t.host.status.error, { code: 'exited', message: 'Mock ended unexpectedly (signal SIGKILL).' });
});

test('a program that is not there, or is no ACP agent, fails to start with a reason', async () => {
  const missing = setup({ command: 'no-such-agent-program-xyz --acp', installHint: 'Install it with: npm install -g xyz' });
  await assert.rejects(missing.host.start(), (err) => {
    assert.ok(err instanceof AcpHostError);
    assert.equal(err.code, 'spawn_failed');
    assert.equal(err.message, '"no-such-agent-program-xyz" was not found on this computer. Install it with: npm install -g xyz');
    return true;
  });
  assert.deepEqual(missing.host.status, {
    name: 'Mock', status: 'error', error: { code: 'spawn_failed', message: '"no-such-agent-program-xyz" was not found on this computer. Install it with: npm install -g xyz' },
  });
  assert.equal(missing.host.prompt('say:hi').ok, false);
  await assert.rejects(missing.host.start(), { code: 'internal' });

  const unclosed = setup({ command: 'agent "oops', name: undefined });
  await assert.rejects(unclosed.host.start(), { code: 'spawn_failed', message: /never closed/ });
  assert.equal(unclosed.host.status.name, 'Agent');

  // Ends at once, saying why on stderr.
  const quits = setup({ command: `"${process.execPath}" -e "console.error('usage: wrong flags'); process.exit(2)"` });
  await assert.rejects(quits.host.start(), { code: 'exited', message: 'Mock ended unexpectedly (exit code 2). Its last words: usage: wrong flags' });
  assert.equal(quits.host.status.status, 'error');

  // Runs, but never speaks ACP.
  const mute = setup({ startTimeoutMs: 200 }, '--silent');
  const started = Date.now();
  await assert.rejects(mute.host.start(), { code: 'timeout', message: 'Mock did not get ready within 0 seconds.' });
  assert.ok(Date.now() - started < 3000);
  await mute.until(() => mute.host.pid === undefined, 'the process to be gone');
});

test('another version of the protocol, or an agent that is not signed in, is said plainly', async () => {
  const future = setup({}, '--protocol 2');
  await assert.rejects(future.host.start(), { code: 'protocol', message: 'Mock speaks version 2 of the Agent Client Protocol; this bridge speaks version 1.' });
  assert.equal(future.host.status.status, 'error');
  await future.until(() => future.host.pid === undefined, 'the process to be gone');

  const signedOut = setup({ installHint: 'Sign in with: mock login' }, '--auth');
  await assert.rejects(signedOut.host.start(), { code: 'auth_required', message: 'The agent is not signed in. Sign in with: mock login' });
  assert.deepEqual(signedOut.host.status.error, { code: 'auth_required', message: 'The agent is not signed in. Sign in with: mock login' });
});

test('a turn without a sign of life is stopped; an agent that will not stop is shut down', async () => {
  const t = setup({ idleTimeoutMs: 400 });
  await t.host.start();
  const done = await t.ask('slow');
  assert.deepEqual([done.stop, done.text], ['error', 'started']);
  assert.deepEqual(t.host.status, { name: 'Mock', status: 'idle', error: { code: 'timeout', message: 'Mock gave no sign of life for 0 seconds, so the turn was stopped.' } });
  assert.equal((await t.ask('say:back')).text, 'back');

  // Waiting for the player is not silence.
  const patient = setup({ idleTimeoutMs: 400 });
  patient.host.pageConnected(true);
  await patient.host.start();
  patient.host.prompt('permission:execute');
  await patient.status('waiting-permission');
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(patient.host.status.status, 'waiting-permission');
  patient.host.answerPermission(/** @type {string} */ (patient.host.status.permission?.id), 'o3');
  assert.equal((await patient.done(1)).stop, 'end_turn');

  const stuck = setup({ cancelGraceMs: 150 });
  await stuck.host.start();
  const pid = stuck.host.pid;
  stuck.host.prompt('hang');
  await stuck.until(() => stuck.replies.some((r) => r.text === 'started'), 'the turn to be under way');
  stuck.host.cancel();
  assert.equal((await stuck.done(1)).stop, 'error');
  assert.deepEqual(stuck.host.status, { name: 'Mock', status: 'error', error: { code: 'timeout', message: 'Mock did not stop when asked to, and was shut down.' } });
  await stuck.until(() => stuck.host.pid === undefined, 'the process to be gone');
  assert.equal(isRunning(pid), false);
});

test('close stops the turn and leaves no process behind', async () => {
  const t = setup();
  t.host.pageConnected(true);
  await t.host.start();
  const pid = /** @type {number} */ (t.host.pid);
  assert.equal(Number((await t.ask('pid')).text), pid);
  assert.equal(isRunning(pid), true);
  t.host.prompt('permission:execute\nslow');
  await t.status('waiting-permission');
  const closing = t.host.close();
  assert.equal(t.host.close(), closing, 'closing twice is closing once');
  await closing;
  assert.equal(isRunning(pid), false);
  assert.deepEqual(t.host.status, { name: 'Mock', status: 'stopped' });
  assert.equal(t.host.busy, false);
  assert.equal(t.host.pid, undefined);
  assert.equal(t.replies.find((r) => r.done && r.turn === 2)?.stop, 'cancelled');
  assert.equal(t.statuses[t.statuses.length - 1].status, 'stopped');
  assert.deepEqual(t.host.prompt('say:hi'), { ok: false, code: 'not_ready', message: 'Mock is not running.' });
  assert.equal(t.host.answerPermission('p1', 'o1'), false);

  // One that ignores the polite request is killed.
  const stubborn = setup({ killGraceMs: 100 }, '--stubborn');
  await stubborn.host.start();
  const stubbornPid = stubborn.host.pid;
  await stubborn.host.close();
  assert.equal(isRunning(stubbornPid), false);

  // Closed while it starts: start() says so, and nothing is left.
  const early = setup({}, '--silent');
  const start = early.host.start();
  await early.until(() => early.host.pid !== undefined, 'the process');
  const earlyPid = early.host.pid;
  const [result] = await Promise.all([start.then(() => 'started', (err) => err.code), early.host.close()]);
  assert.equal(result, 'stopped');
  assert.equal(isRunning(earlyPid), false);
  assert.equal(early.host.status.status, 'stopped');

  // Closed before it was ever started.
  const never = setup();
  await never.host.close();
  await assert.rejects(never.host.start(), { code: 'stopped' });
});

/** Hosts one after the other in one workspace, as after a restart. @param {string} [flags] */
function sessionSetup(flags = '') {
  const base = mkdtempSync(join(tmpdir(), 'acp-session-'));
  temps.push(base);
  const cwd = join(base, 'agent');
  mkdirSync(join(cwd, 'ui'), { recursive: true });
  const kept = join(base, 'sessions.json');
  const session = createSessionStore({ dir: cwd, command: 'mock' });
  /** @param {string} [more] @param {object} [options] */
  const start = (more = flags, options = {}) => setup({ cwd, uiDir: join(cwd, 'ui'), session, firstPrompt: 'Rules!', ...options }, `--sessions "${kept}" ${more}`);
  return { cwd, session, start, file: join(cwd, SESSION_FILE) };
}

test('the session is loaded again after a restart, and what is replayed of it is not taken for news', async () => {
  const s = sessionSetup();
  const first = s.start();
  await first.host.start();
  assert.equal(s.session.load(), null, 'an empty session is not remembered: nobody has told it the rules');
  assert.equal((await first.ask('echo')).text, 'Rules!\n\necho');
  const id = s.session.load();
  assert.match(String(id), /^mock-/);
  await first.host.close();

  /** @type {unknown[]} */
  const updates = [];
  const second = s.start('', { onUpdate: (/** @type {unknown} */ u) => updates.push(u), mcpServers: [{ name: 'vr-lobby', command: '/new', args: [], env: [] }] });
  await second.host.start();
  assert.deepEqual([second.replies, updates], [[], []]);
  assert.deepEqual(second.statuses.map((x) => x.status), ['starting', 'idle']);
  assert.ok(second.logs.some((l) => l.includes('goes on with its last session')));
  assert.equal((await second.ask('echo')).text, 'echo', 'it was told the rules before');
  assert.equal(JSON.parse((await second.ask('session')).text).mcpServers[0].command, '/new');
  assert.equal(s.session.load(), id);
});

for (const [how, options] of /** @type {const} */ ([['error', {}], ['hang', { loadTimeoutMs: 150 }]])) {
  test(`a session that cannot be loaded (${how}) is replaced by a fresh one, after one attempt`, async () => {
    const s = sessionSetup();
    s.session.save('mock-of-old');
    const t = s.start(`--load ${how}`, options);
    await t.host.start();
    assert.equal(t.logs.filter((l) => l.includes('could not open its last session')).length, 1);
    assert.equal(s.session.load(), null);
    assert.equal((await t.ask('echo')).text, 'Rules!\n\necho');
    assert.notEqual(s.session.load(), 'mock-of-old');
    assert.ok(s.session.load());
  });
}

test('a session the agent dies of is forgotten; one it was not signed in for is kept', async () => {
  const s = sessionSetup();
  s.session.save('mock-of-old');
  const dies = s.start('--load crash');
  await assert.rejects(dies.host.start(), { code: 'exited' });
  assert.equal(dies.host.diedLoading, true);
  assert.equal(s.session.load(), null);

  s.session.save('mock-of-old');
  const out = s.start('--auth');
  await assert.rejects(out.host.start(), { code: 'auth_required' });
  assert.equal(out.host.diedLoading, false);
  assert.equal(s.session.load(), 'mock-of-old');
});

test('an agent that cannot load sessions is never asked to, and its own are not written down', async () => {
  const s = sessionSetup();
  s.session.save('mock-of-old');
  const t = setup({ session: s.session });
  await t.host.start();
  await t.ask('say:hi');
  assert.equal(s.session.load(), 'mock-of-old');
});

test('the session file is the host\'s, for one command only, and holds no more than it needs', () => {
  const s = sessionSetup();
  const store = createSessionStore({ dir: s.cwd, command: 'agent --key secret-key' });
  store.save('one');
  assert.equal(store.load(), 'one');
  assert.equal(s.session.load(), null, 'the session of another command');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(s.file, 'utf8'))), ['version', 'agent', 'session_id']);
  assert.ok(!readFileSync(s.file, 'utf8').includes('secret-key'));
  for (const broken of ['', '{', 'null', '[]', '{"version":1}', 'x'.repeat(5000)]) {
    writeFileSync(s.file, broken);
    assert.equal(store.load(), null);
  }
  store.save('two');
  store.save(null);
  assert.equal(existsSync(s.file), false);
  /** @type {string[]} */
  const logs = [];
  createSessionStore({ dir: join(s.cwd, 'nowhere'), command: 'x', log: (l) => logs.push(l) }).save('three');
  assert.equal(logs.length, 1);
});

test('an agent without a name of its own is called what it introduces itself as', async () => {
  /** @param {string} flags @param {object} [options] */
  const named = async (flags, options) => {
    const t = setup({ name: undefined, ...options }, flags);
    assert.equal(t.host.status.name, 'acp-mock-agent', 'after its script, not "node"');
    await t.host.start();
    return t.host.status.name;
  };
  assert.equal(await named('--title "Mock\u202E Agent"'), 'Mock Agent');
  assert.equal(await named('--package @scope/claude-mock-acp'), 'claude-mock-acp');
  assert.equal((await named(`--title ${'x'.repeat(300)}`)).length, 24);
  const given = setup({ name: 'Bob' }, '--title Alice');
  await given.host.start();
  assert.equal(given.host.status.name, 'Bob');
});
