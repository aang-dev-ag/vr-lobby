import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { startBridge } from '../src/bridge.js';
import { createTranscriber } from '../src/transcribe.js';

const ORIGIN = 'http://localhost:5173';
const TOKEN = 'test-token';
const MOCK = fileURLToPath(new URL('./fixtures/acp-mock-agent.js', import.meta.url));

/** @type {string[]} */
const temps = [];
/** Undone in reverse. @type {Array<() => unknown>} */
let cleanups = [];
afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups = [];
});
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** @param {() => unknown} ready @param {string} what */
async function until(ready, what) {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** @param {{ acp?: object, said?: string[], flags?: string }} [opts]  `said`: what the player says, one recording each. */
async function lobby({ acp = {}, said = [], flags = '--http --modes default,auto' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-approve-'));
  temps.push(dir);
  /** @type {string[]} */
  const logs = [];
  const bridge = await startBridge({
    port: 0, origins: [ORIGIN], token: TOKEN, requestTimeoutMs: 1000, log: (line) => logs.push(line),
    transcriber: createTranscriber({ module: { path: 'fake', transcribe: () => /** @type {string} */ (said.shift()) } }),
    acp: { command: `"${process.execPath}" "${MOCK}" ${flags}`, name: 'Mock', workspaceDir: join(dir, 'agent'), killGraceMs: 300, stripEnv: ['NODE_TEST_CONTEXT'], ...acp },
  });
  cleanups.push(() => bridge.close());
  return { bridge, logs };
}

/** @param {{ port: number }} bridge */
async function openPage(bridge) {
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/page?token=${TOKEN}`, { origin: ORIGIN });
  /** @type {any[]} */
  const frames = [];
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    frames.push(msg);
    if (msg.op !== undefined) ws.send(JSON.stringify({ id: msg.id, ok: true, result: {} }));
  });
  await once(ws, 'message');
  /** @param {object} message */
  const send = (message) => ws.send(JSON.stringify(message));
  /** @param {string} event */
  const of = (event) => frames.filter((f) => f.event === event);
  const agent = () => of('agent').at(-1)?.agent;
  const done = () => of('agent_reply').filter((f) => f.done);
  /** @param {string} text */
  const ask = (text) => send({ event: 'request', request: { text, peer_id: 1, at_ms: 5 } });
  const page = {
    ws, frames, send, of, agent, ask,
    idle: () => until(() => agent()?.status === 'idle', 'the agent to be idle'),
    /** @param {string} text */
    async turn(text) {
      const before = done().length;
      ask(text);
      await until(() => done().length > before && agent().status === 'idle', `the turn "${text}"`);
      return done().at(-1);
    },
    /** @param {object} [more] */
    async confirm(more = {}) {
      send({ event: 'agent_auto_approve', on: true });
      await until(() => agent().confirm, 'the confirmation');
      send({ event: 'agent_auto_approve', on: true, id: agent().confirm.id, ...more });
      await until(() => agent().auto_approve, 'auto-approve');
    },
    /** How often the player was asked. */
    asked: () => new Set(of('agent').map((f) => f.agent.permission?.id).filter(Boolean)).size,
    /** Until the bridge has dealt with everything sent before: it answers this one always. */
    async settled() {
      const before = of('agent').length;
      send({ event: 'agent_auto_approve', on: true, id: 'no-such' });
      await until(() => of('agent').length > before, 'an answer');
    },
    async speak() {
      const before = of('transcript').length;
      const wav = Buffer.alloc(44 + 3200);
      wav.write('RIFF', 0, 'latin1');
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write('WAVEfmt ', 8, 'latin1');
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(16_000, 24);
      wav.writeUInt32LE(32_000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write('data', 36, 'latin1');
      wav.writeUInt32LE(3200, 40);
      send({ event: 'speech', audio_b64: wav.toString('base64'), peer_id: 1, at_ms: 7 });
      await until(() => of('transcript').length > before, 'the transcript');
    },
    chat: () => of('chat').map((f) => f.message),
  };
  cleanups.push(() => ws.terminate());
  await page.idle();
  return page;
}

test('auto-approve goes on only with the confirmation, answers allow_once and nothing more, and off is off', async () => {
  const { bridge, logs } = await lobby();
  const page = await openPage(bridge);
  page.send({ event: 'agent_auto_approve', on: true });
  await until(() => page.agent().confirm, 'the confirmation');
  assert.equal(page.agent().confirm.kind, 'auto_approve');
  assert.ok(!('auto_approve' in page.agent()), 'asked is not on');
  await page.settled();
  assert.ok(!page.agent().auto_approve, 'another id does not switch it on');
  await page.confirm();
  assert.ok(!page.agent().confirm);

  assert.equal((await page.turn('permission:execute')).text, 'outcome:yes');
  assert.equal((await page.turn('permission:execute')).text, 'outcome:yes', 'it stays on for the next turn, and is never "always"');
  assert.equal(page.asked(), 0);
  assert.ok(page.of('agent').some((f) => /^approved: /.test(f.agent.activity ?? '')));
  assert.equal(logs.filter((l) => /approved without asking \(\d+\): /.test(l)).length, 2);
  assert.ok(logs.every((l) => l.length < 500));

  page.send({ event: 'agent_auto_approve', on: false });
  await until(() => !page.agent().auto_approve, 'off');
  assert.ok(logs.some((l) => /auto-approve is off\. Approved without asking: 2\./.test(l)));
  page.ask('permission:execute');
  await until(() => page.agent().permission, 'the question');
});

test('auto-approve still asks when the agent offers no way to allow a thing once', async () => {
  const { bridge } = await lobby();
  const page = await openPage(bridge);
  await page.confirm();
  page.ask('alwaysonly');
  await until(() => page.agent().permission, 'the question');
  assert.ok(page.agent().auto_approve);
  assert.ok(!page.agent().permission.options.some((/** @type {any} */ o) => o.kind === 'allow_once'));
});

test('a question that waits already is allowed only if the player said so for that question', async () => {
  const { bridge } = await lobby();
  const page = await openPage(bridge);
  page.ask('permission:execute');
  await until(() => page.agent().permission, 'the question');
  await page.confirm();
  assert.equal(page.agent().status, 'waiting-permission', 'it stays to be answered by hand');
  page.send({ event: 'agent_auto_approve', on: false });
  await until(() => !page.agent().auto_approve, 'off');
  await page.confirm({ permission_id: 'p999' });
  assert.equal(page.agent().status, 'waiting-permission', 'and so it does when another one was seen');
  page.send({ event: 'agent_auto_approve', on: false });
  await until(() => !page.agent().auto_approve, 'off');
  await page.confirm({ permission_id: page.agent().permission.id });
  await page.idle();
  assert.equal(page.of('agent_reply').filter((f) => f.done).at(-1).text, 'outcome:yes');
});

test('nothing the agent has switches auto-approve on: no button, no tool, no words, no file', async () => {
  const { bridge } = await lobby();
  const page = await openPage(bridge);
  const actions = [
    { kind: 'agent_auto_approve', on: true },
    { kind: 'agent.auto_approve', on: true },
    { kind: 'world.invoke', op: 'agent_auto_approve', args: { on: true } },
    { kind: 'prompt', text: 'say:auto approve on' },
    { kind: 'state.set', key: 'auto_approve', value: true },
  ];
  for (const [i, action] of actions.entries()) {
    await page.turn(`write:ui/widgets/w${i}.json:${JSON.stringify({ root: { type: 'button', id: 'b', label: 'b', action } })}`);
    const { revision } = page.of('ui').at(-1);
    const before = page.of('agent_reply').filter((f) => f.done).length;
    page.send({ event: 'ui_input', revision, widget: `w${i}`, node: 'b' });
    if (action.kind === 'prompt') await until(() => page.of('agent_reply').filter((f) => f.done).length > before, 'the prompt');
    await page.settled();
    await page.idle();
  }
  // Typed words are for the agent, as the switch is there for the hand.
  assert.equal((await page.turn('say:auto approve on')).text, 'auto approve on');
  page.ask('auto approve on');
  await until(() => page.chat().some((m) => m.text === 'auto approve on' && m.taken_by), 'the agent to get it');
  await page.idle();
  await page.settled();
  assert.ok(!page.of('agent').some((f) => f.agent.auto_approve || f.agent.confirm));
  page.ask('permission:execute');
  await until(() => page.agent().permission, 'it still asks');
});

test('by voice, on brings up the confirmation and off is at once; the agent gets neither', async () => {
  const { bridge } = await lobby({ said: ['Auto-approve on.', 'Turn off auto approve.', 'say:auto approve on please'] });
  const page = await openPage(bridge);
  await page.speak();
  await until(() => page.agent().confirm, 'the confirmation');
  assert.ok(!page.agent().auto_approve);
  assert.deepEqual(page.chat().map(({ id, at_ms, ...m }) => m), [{ from: 'player', text: 'Auto-approve on.', spoken: true, host: 'auto-approve: confirm it on the panel' }]);
  page.send({ event: 'agent_auto_approve', on: true, id: page.agent().confirm.id });
  await until(() => page.agent().auto_approve, 'on');

  page.ask('slow');
  await until(() => page.agent().status === 'working', 'the turn');
  await page.speak();
  await until(() => !page.agent().auto_approve, 'off, also while the agent works');
  assert.equal(page.chat().at(-1).host, 'auto-approve is off');
  page.send({ event: 'agent_cancel' });
  await page.idle();
  assert.equal(page.of('agent_reply').filter((f) => f.done).length, 1, 'only the turn that was typed');

  await page.speak();
  await until(() => page.of('agent_reply').some((f) => f.done && f.text === 'auto approve on please'), 'a sentence that only mentions it goes to the agent');
});

test('auto-approve is off again after a restart, after a crash, and once no page was there for a while', async () => {
  const { bridge, logs } = await lobby({ acp: { autoApproveNoPageMs: 150 } });
  let page = await openPage(bridge);
  await page.confirm();
  page.ask('crash');
  await until(() => page.agent().status === 'error', 'the crash');
  assert.ok(!page.agent().auto_approve);
  page.send({ event: 'agent_restart' });
  await page.idle();
  assert.ok(!page.agent().auto_approve);

  await page.confirm();
  page.ws.close();
  await once(page.ws, 'close');
  page = await openPage(bridge); // A reload is no reason.
  assert.ok(page.agent().auto_approve);
  await new Promise((r) => setTimeout(r, 250));
  await page.settled();
  assert.ok(page.agent().auto_approve);
  page.ws.close();
  await until(() => logs.some((l) => /auto-approve is off: no page was connected/.test(l)), 'the time to be up');
  page = await openPage(bridge);
  assert.ok(!page.agent().auto_approve);
});

test('a confirmation that nobody answers goes away, and off takes it back', async () => {
  const { bridge } = await lobby({ acp: { confirmTimeoutMs: 100 } });
  const page = await openPage(bridge);
  page.send({ event: 'agent_auto_approve', on: true });
  await until(() => page.agent().confirm, 'the confirmation');
  const { id } = page.agent().confirm;
  await until(() => !page.agent().confirm, 'it to go away');
  page.send({ event: 'agent_auto_approve', on: true, id });
  await page.settled();
  assert.ok(!page.agent().auto_approve);
  page.send({ event: 'agent_auto_approve', on: true });
  await until(() => page.agent().confirm, 'the next one');
  assert.notEqual(page.agent().confirm.id, id);
  page.send({ event: 'agent_auto_approve', on: false });
  await until(() => !page.agent().confirm, 'Cancel');
});

test('an agent without a mode that asks gets no request from the page', async () => {
  const { bridge } = await lobby({ flags: '--http --modes auto,yolo' });
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/page?token=${TOKEN}`, { origin: ORIGIN });
  cleanups.push(() => ws.terminate());
  /** @type {any[]} */
  const frames = [];
  ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
  await until(() => frames.filter((f) => f.event === 'agent').at(-1)?.agent.status === 'error', 'the error');
  assert.equal(frames.filter((f) => f.event === 'agent').at(-1).agent.error.code, 'mode');
  ws.send(JSON.stringify({ event: 'request', request: { text: 'say:hi', peer_id: 1, at_ms: 5 } }));
  await until(() => frames.some((f) => f.event === 'chat' && f.message.undelivered), 'the request to come back');
  ws.send(JSON.stringify({ event: 'agent_auto_approve', on: true }));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!frames.some((f) => f.event === 'agent_reply' || f.agent?.confirm));
});
