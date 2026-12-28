import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCatalog, resolveAgent } from '../src/acp/catalog.js';
import { createAcpHost } from '../src/acp/host.js';
import { SessionModes, askingMode, classifyMode, modeProblem } from '../src/acp/modes.js';
import { createSessionStore } from '../src/acp/sessionStore.js';
import { readHostCommand } from '../src/hostCommands.js';

const MOCK = fileURLToPath(new URL('./fixtures/acp-mock-agent.js', import.meta.url));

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

/** @param {string} flags  For the mock agent. @param {Partial<import('../src/acp/host.js').AcpHostOptions>} [options] */
function setup(flags, options = {}) {
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'acp-modes-'));
  temps.push(cwd);
  mkdirSync(join(cwd, 'ui'), { recursive: true });
  /** @type {import('../src/acp/host.js').HostedAgent[]} */
  const statuses = [];
  /** @type {import('../src/acp/host.js').Reply[]} */
  const replies = [];
  /** @type {string[]} */
  const logs = [];
  const host = createAcpHost({
    command: `"${process.execPath}" "${MOCK}" ${flags}`, name: 'Mock', cwd, uiDir: join(cwd, 'ui'), killGraceMs: 300, stripEnv: ['NODE_TEST_CONTEXT'],
    log: (line) => logs.push(line), onStatus: (s) => statuses.push(s), onReply: (r) => replies.push(r), ...options,
  });
  hosts.push(host);
  /** @param {() => unknown} check @param {string} what */
  const until = async (check, what) => {
    const deadline = Date.now() + 5000;
    while (!check()) {
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}: ${JSON.stringify(host.status)} ${logs.join(' / ')}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  /** @param {string} text */
  const ask = async (text) => {
    const sent = host.prompt(text);
    assert.ok(sent.ok, JSON.stringify(sent));
    await until(() => replies.some((r) => r.turn === sent.turn && r.done) && !host.busy, `the end of "${text}"`);
    return /** @type {import('../src/acp/host.js').Reply} */ (replies.find((r) => r.turn === sent.turn && r.done));
  };
  return { host, cwd, statuses, replies, logs, until, ask };
}

/** @param {string} flags @param {Partial<import('../src/acp/host.js').AcpHostOptions>} [options] */
async function refusedStart(flags, options) {
  const s = setup(flags, options);
  await assert.rejects(s.host.start(), (/** @type {any} */ err) => err.code === 'mode');
  assert.equal(s.host.status.status, 'error');
  assert.equal(s.host.prompt('say:hi').ok, false);
  assert.equal(s.replies.length, 0);
  const { message } = /** @type {{ message: string }} */ (s.host.status.error);
  assert.ok(message.length <= 400);
  return { ...s, message };
}

for (const [how, said] of [['', 'session modes'], ['--mode-option', 'config option'], ['--mode-both', 'both']]) {
  test(`an agent that starts in auto is put into the mode that asks, before its first turn (${said})`, async () => {
    const { host, ask, logs, statuses } = setup(`--modes auto,plan,acceptEdits,default ${how}`);
    await host.start();
    assert.equal(host.status.mode, 'Mode default');
    assert.equal((await ask('mode')).text, 'mode is default');
    assert.ok(logs.some((l) => /started in mode "auto"; it is in "default" now/.test(l)));
    assert.ok(!statuses.some((s) => s.status === 'idle' && s.mode !== 'Mode default'));
  });

  test(`a switch to auto in the middle of a turn is undone at once, and the player is told (${said})`, async () => {
    const { host, ask, logs, statuses } = setup(`--modes default,auto ${how}`);
    await host.start();
    const { stop } = await ask('mode:auto\npermission:edit:ui/a.json');
    assert.equal(stop, 'end_turn');
    assert.ok(logs.some((l) => /changed its mode to "auto"/.test(l)));
    assert.ok(statuses.some((s) => s.activity === 'put back into the mode that asks you: it had changed to "auto"'), JSON.stringify(statuses));
    assert.equal((await ask('mode')).text, 'mode is default');
  });

  test(`a switch that cannot be undone ends the turn and the agent (${said})`, async () => {
    const { host, until, replies, statuses } = setup(`--modes default,auto ${how}`);
    await host.start();
    assert.ok(host.prompt('refusemodes\nmode:auto\nslow').ok);
    await until(() => host.status.status === 'error' && !host.busy, 'the error');
    assert.equal(replies.at(-1)?.stop, 'error');
    assert.equal(host.status.error?.code, 'mode');
    assert.match(/** @type {any} */ (host.status.error).message, /in mode "auto".*changing it to "default" failed.*--acp-mode <id>.*default, auto.*--acp-allow-auto-mode/);
    await until(() => host.pid === undefined, 'the process to be gone');
    assert.equal(host.prompt('say:hi').ok, false);
    assert.ok(!statuses.at(-1)?.mode);
  });

  test(`an agent that refuses, ignores or never answers the change is not used (${said})`, async () => {
    for (const [what, why] of /** @type {Array<[string, RegExp]>} */ ([['refuse', /failed: Internal error/], ['ignore', /did not (stay|confirm)/], ['hang', /no answer in time/]])) {
      assert.match((await refusedStart(`--modes auto,default --set-mode ${what} ${how}`, { modeTimeoutMs: 100 })).message, why);
    }
  });
}

test('without a mode that asks there is no turn, and the message says what to do', async () => {
  const { message } = await refusedStart('--modes auto,yolo');
  assert.match(message, /in mode "auto", in which it decides about permissions itself; it offers none that is known to ask\. .*--acp-mode <id>.*\(it has: auto, yolo\), or with --acp-allow-auto-mode/);
  // Nor is a mode trusted that is not known, or one that cannot build.
  assert.match((await refusedStart('--modes agent,plan')).message, /in mode "agent", which is not known to ask/);
  assert.match((await refusedStart('--modes plan')).message, /in mode "plan"/);
});

test('--acp-mode names the mode that asks, and no other will do then', async () => {
  const { host, ask } = setup('--modes agent,careful,default', { mode: 'Careful' });
  await host.start();
  assert.equal((await ask('mode')).text, 'mode is careful');
  assert.equal((await ask('mode:default')).stop, 'end_turn');
  assert.equal((await ask('mode')).text, 'mode is careful');
  assert.match((await refusedStart('--modes default,auto', { mode: 'careful' })).message, /it has no mode "careful"/);
});

test('the catalog can say which mode asks, and which ones decide although their name does not say so', async () => {
  const rules = { askMode: 'read-only', autoModes: ['agent'] };
  const { host, ask } = setup('--modes agent,workspace-write,read-only', rules);
  await host.start();
  assert.equal((await ask('mode')).text, 'mode is read-only');
});

test('--acp-allow-auto-mode leaves the agent in its mode, and says so', async () => {
  const { host, ask, logs } = setup('--modes auto,default', { allowAutoMode: true });
  await host.start();
  assert.equal(host.status.mode, 'Mode auto');
  assert.ok(logs.some((l) => /is in mode "auto" and is left in it/.test(l)));
  assert.equal((await ask('mode')).text, 'mode is auto');
  await ask('mode:default');
  await ask('mode:auto');
  assert.equal((await ask('mode')).text, 'mode is auto');
});

test('an agent without modes, or with levels of thinking for modes, is left as it is', async () => {
  const { host, ask, logs } = setup('');
  await host.start();
  assert.ok(!('mode' in host.status));
  assert.ok(logs.some((l) => /has no permission modes, so there is nothing to set/.test(l)));
  assert.equal((await ask('say:hi')).text, 'hi');
  const pi = setup('--modes medium,off,high');
  await pi.host.start();
  assert.ok(!('mode' in pi.host.status));
  assert.equal((await pi.ask('mode')).text, 'mode is medium');
  assert.ok(pi.logs.some((l) => /levels of thinking/.test(l)));
});

test('a session that is loaded again, and the next process, are put into the asking mode as well', async () => {
  const base = mkdtempSync(join(tmpdir(), 'acp-modes-'));
  temps.push(base);
  const flags = `--modes auto,default --sessions "${join(base, 'sessions.json')}"`;
  const cwd = join(base, 'agent');
  mkdirSync(cwd);
  const session = createSessionStore({ dir: cwd, command: 'x' });
  const first = setup(flags, { cwd, session });
  await first.host.start();
  assert.equal((await first.ask('mode')).text, 'mode is default');
  await first.host.close();
  const second = setup(flags, { cwd, session });
  await second.host.start();
  assert.ok(second.logs.some((l) => /goes on with its last session/.test(l)));
  assert.equal((await second.ask('mode')).text, 'mode is default');
  await second.host.close();
  await refusedStart(`${flags} --set-mode refuse`, { cwd, session });
});

test('an agent that keeps leaving the asking mode is stopped', async () => {
  const { host, until } = setup('--modes default,auto');
  await host.start();
  // One change a turn: several at once are undone together.
  for (let i = 0; i < 20 && host.status.status !== 'error'; i++) {
    host.prompt('mode:auto');
    await until(() => !host.busy, 'the turn');
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.match(/** @type {any} */ (host.status.error).message, /keeps leaving/);
});

test('modes are told apart by id; a name can only make one worse', () => {
  const kind = (/** @type {string} */ id, name = '', rules = {}) => classifyMode({ id, name }, rules);
  for (const id of ['auto', 'AUTO', 'bypassPermissions', 'bypass_permissions', 'acceptEdits', 'auto-edit', 'dontAsk', 'yolo', 'full-access', 'full_access', 'agent-full-access', 'autopilot']) assert.equal(kind(id), 'auto', id);
  for (const id of ['default', 'Default', 'ask', 'manual', 'read-only']) assert.equal(kind(id), 'asking', id);
  for (const id of ['plan', 'agent', 'build', 'code', 'architect', 'toString', '']) assert.equal(kind(id), 'unknown', id);
  assert.equal(kind('agent', 'Auto review'), 'auto');
  assert.equal(kind('x', 'Always ask'), 'unknown');
  assert.equal(kind('default', 'YOLO'), 'auto');
  assert.equal(kind('build', '', { askMode: 'build' }), 'asking');
  assert.equal(kind('auto', '', { askMode: 'auto', mode: 'auto' }), 'auto');
});

test('what an agent says about its modes is read tolerantly, in groups as well', () => {
  const modes = new SessionModes();
  for (const said of [{}, { modes: null }, { modes: { currentModeId: 7 } }, { configOptions: [null, { id: 'mode', category: 'mode', currentValue: true }, { id: 'fast_mode', currentValue: 'on' }] }]) {
    modes.absorb(said);
    assert.deepEqual(modes.selectors, []);
  }
  modes.absorb({ configOptions: [
    { id: 'approval_mode', currentValue: 'agent', options: [{ group: 'a', name: 'A', options: [{ value: 'agent' }, { value: 'default', name: 'Default' }] }, 5] },
    { id: 'collaboration_mode', category: 'collaboration_mode', currentValue: 'plan', options: [] },
  ] });
  assert.equal(modes.selectors.length, 1);
  assert.equal(askingMode(modes.selectors[0], {})?.id, 'default');
  // One that never named its modes may still say that it is in one.
  const late = new SessionModes();
  assert.ok(late.absorb({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' }));
  assert.equal(askingMode(late.selectors[0], {}), undefined);
  const long = { configId: null, current: 'x'.repeat(200), available: Array.from({ length: 60 }, (_, i) => ({ id: `https://example.com/modes#${i}`, name: '' })), said: true };
  const message = modeProblem(long, {}, 'y'.repeat(500));
  assert.ok(message.length <= 400 && message.endsWith('to let it decide.'), String(message.length));
});

test('the catalog says how to keep the real agents asking', () => {
  const list = loadCatalog();
  const of = (/** @type {string} */ name) => /** @type {any} */ (list.find((a) => a.name === name));
  assert.equal(of('claude').askMode, 'default');
  assert.equal(of('codex').askMode, 'read-only');
  assert.deepEqual(of('codex').autoModes, ['agent', 'agent-full-access']);
  // OpenCode's one mode that can build allows everything unless it is configured to ask.
  assert.equal(of('opencode').askMode, 'build');
  const { askEnv, isolate } = resolveAgent('opencode');
  assert.equal(isolate, 'opencode');
  assert.equal(JSON.parse(/** @type {any} */ (askEnv).OPENCODE_PERMISSION)['*'], 'ask');
  assert.equal(JSON.parse(/** @type {any} */ (askEnv).OPENCODE_CONFIG_CONTENT).agent.build.permission['*'], 'ask');
  assert.ok(!('askMode' in resolveAgent('my-agent --acp')));
});

test('a spoken command for the lobby is the whole of what was said, in one of a few forms', () => {
  for (const text of ['Auto-approve on.', 'turn on auto approve', 'Enable auto approval!', 'autoapprove on', ' AUTO  APPROVE, ON ']) assert.deepEqual(readHostCommand(text), { kind: 'auto_approve', on: true }, text);
  for (const text of ['auto approve off', 'Turn off auto-approval.', 'disable autoapprove']) assert.deepEqual(readHostCommand(text), { kind: 'auto_approve', on: false }, text);
  for (const text of ['New conversation.', 'start a new session', 'new chat', 'Open a new conversation']) assert.deepEqual(readHostCommand(text), { kind: 'session_new' }, text);
  for (const text of ['List conversations', 'sessions', 'Show me my sessions.', 'which conversation?', 'what sessions do I have']) assert.deepEqual(readHostCommand(text), { kind: 'session_list' }, text);
  for (const text of ['Open this on the desktop.', 'send it to my desktop', 'Open this conversation in the Claude desktop app', 'hand this session over to the desktop app', 'move the chat to desktop']) assert.deepEqual(readHostCommand(text), { kind: 'session_desktop' }, text);
  for (const text of ['desktop', 'open the desktop', 'put a desk on top of this', 'open this on the desktop and fix the bug']) assert.equal(readHostCommand(text), null, text);
  assert.deepEqual(readHostCommand('Conversation two.'), { kind: 'session_open', number: 2 });
  assert.deepEqual(readHostCommand('switch to session 9'), { kind: 'session_open', number: 9 });
  assert.deepEqual(readHostCommand('open conversation number three'), { kind: 'session_open', number: 3 });
  for (const text of ['conversation 10', 'session zero', 'new conversation about cats', 'make the session list bigger', 'start a new game', 'conversation']) assert.equal(readHostCommand(text), null, text);
  for (const text of ['', 'please turn on auto approve', 'auto approve on and build a timer', 'auto approve', 'turn on the lights', 'auto approve on off', 'auto prove on']) assert.equal(readHostCommand(text), null, text);
});
