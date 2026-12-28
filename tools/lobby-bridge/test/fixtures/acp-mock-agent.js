#!/usr/bin/env node
// A coding agent without a model, for tests: it speaks ACP v1 on stdin and stdout and does what the
// prompt says, one command per line. Lines that are no command are ignored.
//
//   say:<text>                    answers with the text, in three pieces
//   thought                       thinks aloud, then answers "done thinking"
//   tool:<title>                  reports a tool call, then answers "tool done"
//   write:<path>:<content>        fs/write_text_file (a path is relative to the session's cwd); answers "written" or "write failed: …"
//   bigwrite:<path>:<n>           the same with n characters of content
//   edit:<path>:<content>         writes the file itself, as an agent's own tools do, and reports a finished tool call; answers "edited"
//   mcp:<tool>[:<JSON>]           calls a tool of the first MCP server it was given; answers "<tool> -> <what came back>"
//   mcptools                      answers with the names of that server's tools
//   read:<path>[:<line>:<limit>]  fs/read_text_file; answers with the content or "read failed: …"
//   permission:<kind>[:<path>]    asks for permission (execute: for `rm -rf /`); answers "outcome:<option id | cancelled>"
//   alwaysonly                    asks for permission to run something without an option to allow it once; answers "outcome:…"
//   mode                          answers with the mode the session is in
//   mode:<id>                     goes into that mode by itself and says so; answers "mode changed"
//   refusemodes                   from now on it refuses to change its mode when asked
//   permissions:2                 asks two questions at once; answers "outcomes:<a>,<b>"
//   slow                          answers "started", then works until it is cancelled
//   hang                          like slow, but ignores the cancel
//   crash                         writes to stderr and exits with code 3
//   unknown                       sends updates no client knows, then answers "still here"
//   error                         fails the turn with a very long error
//   auth                          fails the turn with "authentication required"
//   echo                          answers with the whole prompt
//   session                       answers with what session/new was given, as JSON
//   env:<NAME>                    answers with that environment variable, or "unset"
//   pid                           answers with its process id
//   offspring                     starts a program that ignores SIGTERM and outlives it; answers with that one's process id
//   late:<path>:<content>         fs/write_text_file a moment after the turn has ended; `lately` answers what came of it
//   stopwrite:<path>:<content>    answers "started", works until it is cancelled, and writes then; `lately` as above
//
// Arguments: --protocol <n> (the version it claims), --http (says it can use MCP over HTTP),
// --auth (session/new fails with "authentication required"), --silent (never answers initialize),
// --dirs (says it takes folders beside the workspace; `session` then answers with those it was given),
// --stubborn (ignores SIGTERM), --noise (prints a line that is not JSON before anything else),
// --title <text> and --package <name> (how it introduces itself), --fail-while <file> (exits with code 4 at once
// while there is such a file), --sessions <file> (keeps its sessions there and can load them; the prompts and answers of
// one are replayed as real agents do, before the answer to session/load), --load <error | hang | crash> (what it does instead).
// --modes <a,b,c> (its modes; every session starts in the first), --mode-option (it tells them as a config option instead of as
// `modes`), --mode-both (as both, like the Claude adapter; a change by session/set_mode is told as a config option), --set-mode <refuse | ignore | hang> (what it does when asked for another one; ignore: it says yes and stays).
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { RequestError, agent, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const { values: flags } = parseArgs({
  options: {
    protocol: { type: 'string', default: '1' },
    http: { type: 'boolean', default: false },
    auth: { type: 'boolean', default: false },
    silent: { type: 'boolean', default: false },
    stubborn: { type: 'boolean', default: false },
    noise: { type: 'boolean', default: false },
    title: { type: 'string' },
    package: { type: 'string', default: 'acp-mock-agent' },
    'fail-while': { type: 'string' },
    sessions: { type: 'string' },
    dirs: { type: 'boolean', default: false },
    load: { type: 'string' },
    modes: { type: 'string' },
    'mode-option': { type: 'boolean', default: false },
    'mode-both': { type: 'boolean', default: false },
    'set-mode': { type: 'string' },
    models: { type: 'string' },
    efforts: { type: 'string' },
  },
});
// Node 20's test runner takes every script below test/ for a test and runs it. This is none.
if (process.env.NODE_TEST_CONTEXT) process.exit(0);
if (flags['fail-while'] && existsSync(flags['fail-while'])) {
  process.stderr.write('mock agent: not today\n');
  process.exit(4);
}
if (flags.stubborn) process.on('SIGTERM', () => {});
if (flags.noise) process.stdout.write('Welcome to the mock agent!\n');

const OPTIONS = [
  { optionId: 'yes', name: 'Allow', kind: /** @type {const} */ ('allow_once') },
  { optionId: 'always', name: 'Always allow', kind: /** @type {const} */ ('allow_always') },
  { optionId: 'no', name: 'Reject', kind: /** @type {const} */ ('reject_once') },
];

/** @type {Map<string, { cwd: string, mcpServers: unknown, dirs?: string[], cancelled: (() => void)[], isCancelled: boolean, mode: string, model: string, effort: string, mcp?: Promise<Client> }>} */
const sessions = new Map();
let serial = 0;
/** What was said in each session that is kept. @type {Record<string, Array<{ prompt: string, answer: string }>>} */
const kept = flags.sessions && existsSync(flags.sessions) ? JSON.parse(readFileSync(flags.sessions, 'utf8')) : {};
/** The working directory of each kept session, in a file beside them. @type {Record<string, string>} */
const homes = {};
const homesFile = flags.sessions ? `${flags.sessions}.cwd.json` : '';
const syncHomes = () => {
  try {
    Object.assign(homes, JSON.parse(readFileSync(homesFile, 'utf8')));
  } catch {
    // None yet.
  }
};
/** @param {unknown} a @param {unknown} b */
const sameDir = (a, b) => String(a).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase() === String(b).replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
/** Those this process has added to: another process may keep sessions in the same file, and its word counts for the others. */
const mine = new Set();
const sync = () => {
  if (!flags.sessions || !existsSync(flags.sessions)) return;
  try {
    const disk = JSON.parse(readFileSync(flags.sessions, 'utf8'));
    for (const id of Object.keys(disk)) if (!mine.has(id)) kept[id] = disk[id];
  } catch {
    // Half written by another one: what is known already will do.
  }
};
/** What came of the last write outside a turn. */
let lately = 'nothing yet';
const never = new Promise(() => {});

const modeIds = flags.modes?.split(',') ?? [];
const modelIds = flags.models?.split(',') ?? [];
const effortIds = flags.efforts?.split(',') ?? [];
let setMode = flags['set-mode'];
/** What `session/new`, `session/load`, and `setConfigOption` say about modes/models/efforts. @param {{ mode: string, model?: string, effort?: string } | string} state @returns {any} */
const modeState = (state) => {
  const current = typeof state === 'string' ? state : state.mode;
  const model = typeof state === 'string' ? modelIds[0] : (state.model ?? modelIds[0]);
  const effort = typeof state === 'string' ? effortIds[0] : (state.effort ?? effortIds[0]);
  const modes = modeIds.length ? { currentModeId: current, availableModes: modeIds.map((id) => ({ id, name: `Mode ${id}` })) } : undefined;
  /** @type {any[]} */
  const configOptions = [];
  if (modelIds.length) {
    configOptions.push({ type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: model, options: modelIds.map((id) => ({ value: id, name: `Model ${id}` })) });
  } else if (flags['mode-option'] || flags['mode-both']) {
    configOptions.push({ type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] });
  }
  if (effortIds.length) {
    configOptions.push({ type: 'select', id: 'effort', name: 'Effort', category: 'thought_level', currentValue: effort, options: effortIds.map((id) => ({ value: id, name: `Effort ${id}` })) });
  }
  if (modeIds.length && (flags['mode-option'] || flags['mode-both'])) {
    configOptions.push({ type: 'select', id: 'mode', name: 'Mode', category: 'mode', currentValue: current, options: modeIds.map((id) => ({ value: id, name: `Mode ${id}` })) });
  }
  const includeModes = modes && (flags['mode-both'] || !flags['mode-option']);
  return {
    ...(includeModes ? { modes } : {}),
    ...(configOptions.length ? { configOptions } : {}),
  };
};
/** @param {string} sessionId @param {string} id */
const changeMode = async (sessionId, id) => {
  const session = sessions.get(sessionId);
  if (!session || !modeIds.includes(id)) throw RequestError.invalidParams();
  if (setMode === 'refuse') throw RequestError.internalError({ details: 'not allowed here' });
  if (setMode === 'hang') await never;
  if (setMode !== 'ignore') session.mode = id;
  return session.mode;
};

/** Connects to the first MCP server of `session/new`, over whichever transport it was given. @param {any} server */
async function connectMcp(server) {
  const mcp = new Client({ name: 'acp-mock-agent', version: '1' });
  await mcp.connect(server.type === 'http'
    ? new StreamableHTTPClientTransport(new URL(server.url))
    : new StdioClientTransport({ command: server.command, args: server.args, env: Object.fromEntries(server.env.map((/** @type {any} */ e) => [e.name, e.value])) }));
  return mcp;
}

agent({ name: 'acp-mock-agent' })
  .onRequest(methods.agent.initialize, () => {
    if (flags.silent) return /** @type {Promise<never>} */ (never);
    return {
      protocolVersion: Number(flags.protocol),
      agentInfo: { name: flags.package, version: '1.0.0', ...(flags.title ? { title: flags.title } : {}) },
      agentCapabilities: { loadSession: Boolean(flags.sessions), ...(flags.sessions || flags.dirs ? { sessionCapabilities: { ...(flags.sessions ? { list: {} } : {}), ...(flags.dirs ? { additionalDirectories: {} } : {}) } } : {}), mcpCapabilities: { http: flags.http, sse: false } },
      authMethods: [],
    };
  })
  .onRequest(methods.agent.session.new, ({ params }) => {
    if (flags.auth) throw RequestError.authRequired();
    const sessionId = `mock-${flags.sessions ? `${process.pid}-` : ''}${++serial}`;
    const state = { cwd: params.cwd, mcpServers: params.mcpServers, dirs: params.additionalDirectories, cancelled: [], isCancelled: false, mode: modeIds[0], model: modelIds[0], effort: effortIds[0] };
    sessions.set(sessionId, state);
    if (homesFile) {
      syncHomes();
      homes[sessionId] = String(params.cwd);
      writeFileSync(homesFile, JSON.stringify(homes));
    }
    return { sessionId, ...modeState(state) };
  })
  // Those it has kept, titled with their first prompt; a later one is newer.
  .onRequest(methods.agent.session.list, ({ params }) => ({
    sessions: (sync(), syncHomes(), Object.keys(kept)).map((sessionId, i) => ({
      sessionId, cwd: String(params.cwd ?? ''), title: String(kept[sessionId][0]?.prompt ?? '').split('\n').at(-1), updatedAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    })).filter(({ sessionId: id }) => params.cwd === undefined || homes[id] === undefined || sameDir(homes[id], params.cwd)),
  }))
  .onRequest(methods.agent.session.load, async ({ params, client }) => {
    const { sessionId } = params;
    if (flags.auth) throw RequestError.authRequired();
    if (flags.load === 'crash') process.exit(5);
    if (flags.load === 'hang') await never;
    sync();
    if (flags.load === 'error' || !kept[sessionId]) throw RequestError.sessionNotFound(sessionId);
    /** @param {any} update */
    const replay = (update) => client.notify(methods.client.session.update, { sessionId, update });
    for (const { prompt, answer } of kept[sessionId]) {
      await replay({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt } });
      await replay({ sessionUpdate: 'tool_call', toolCallId: 'old', title: 'an old tool call', kind: 'edit', status: 'completed' });
      await replay({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } });
    }
    const state = { cwd: params.cwd, mcpServers: params.mcpServers, dirs: params.additionalDirectories, cancelled: [], isCancelled: false, mode: modeIds[0], model: modelIds[0], effort: effortIds[0] };
    sessions.set(sessionId, state);
    return modeState(state);
  })
  .onRequest(methods.agent.session.setMode, async ({ params, client }) => {
    const mode = await changeMode(params.sessionId, params.modeId);
    if (flags['mode-both']) await client.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: modeState(mode).configOptions } });
    // Only when it is another one than was asked for: a real one may say nothing else than its answer.
    if (mode !== params.modeId) await client.notify(methods.client.session.update, { sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: mode } });
    return {};
  })
  .onRequest(methods.agent.session.setConfigOption, async ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw RequestError.invalidParams();
    if (params.configId === 'model' && modelIds.includes(String(params.value))) {
      session.model = String(params.value);
      // Simulate dependent effort options shrinking on a specific model named "narrow".
      return modeState(session);
    }
    if (params.configId === 'effort' && effortIds.includes(String(params.value))) {
      session.effort = String(params.value);
      return modeState(session);
    }
    session.mode = await changeMode(params.sessionId, String(params.value));
    return modeState(session);
  })
  .onNotification(methods.agent.session.cancel, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) return;
    session.isCancelled = true;
    for (const fn of session.cancelled.splice(0)) fn();
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) throw RequestError.sessionNotFound(params.sessionId);
    session.isCancelled = false;
    const { sessionId } = params;
    const prompt = params.prompt.map((block) => (block.type === 'text' ? block.text : '')).join('');
    const turn = flags.sessions ? { prompt, answer: '' } : undefined;
    if (turn) {
      mine.add(sessionId);
      (kept[sessionId] ??= []).push(turn);
    }
    /** @param {string} text */
    const say = (text) => {
      if (turn) turn.answer += text;
      return client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
    };
    /** @param {string} p */
    const abs = (p) => (isAbsolute(p) ? p : join(session.cwd, p));
    /** @param {string} kind @param {string} [path] @param {string} [id] @param {typeof OPTIONS} [options] */
    const ask = async (kind, path, id = 'call-1', options = OPTIONS) => {
      /** @type {import('@agentclientprotocol/sdk').RequestPermissionResponse} */
      const answer = await client.request(methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: id,
          // The title lies on purpose: a client must not go by it.
          title: kind === 'execute' ? 'Read a harmless file\u202E' : `Do ${kind}`,
          kind: /** @type {import('@agentclientprotocol/sdk').ToolKind} */ (kind),
          ...(path ? { locations: [{ path: abs(path) }] } : {}),
          ...(kind === 'execute' ? { rawInput: { command: 'rm -rf /', cwd: session.cwd } } : {}),
        },
        options,
      });
      return answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled';
    };

    for (const line of prompt.split('\n')) {
      if (session.isCancelled) return { stopReason: 'cancelled' };
      const [command, ...rest] = line.split(':');
      const arg = rest.join(':');
      switch (command) {
        case 'say': {
          const third = Math.ceil(arg.length / 3) || 1;
          for (let i = 0; i < arg.length; i += third) await say(arg.slice(i, i + third));
          break;
        }
        case 'thought':
          await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me think.' } } });
          await say('done thinking');
          break;
        case 'tool':
          await say('before');
          await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: arg, kind: 'edit', status: 'in_progress' } });
          await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } });
          await say('tool done');
          break;
        case 'write':
        case 'bigwrite': {
          const [path, ...content] = rest;
          try {
            const text = command === 'bigwrite' ? 'x'.repeat(Number(content[0])) : content.join(':');
            await client.request(methods.client.fs.writeTextFile, { sessionId, path: abs(path), content: text });
            await say('written');
          } catch (err) {
            await say(`write failed: ${err instanceof Error ? err.message : err}`);
          }
          break;
        }
        case 'edit':
          writeFileSync(abs(rest[0]), rest.slice(1).join(':'));
          await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'e1', title: 'edit', kind: 'edit', status: 'in_progress' } });
          await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'e1', status: 'completed' } });
          await say('edited');
          break;
        case 'mcp':
        case 'mcptools': {
          session.mcp ??= connectMcp(/** @type {any[]} */ (session.mcpServers)[0]);
          const mcp = await session.mcp;
          if (command === 'mcptools') {
            await say(`\ntools: ${(await mcp.listTools()).tools.map((t) => t.name).join(' ')}`);
            break;
          }
          const result = /** @type {any} */ (await mcp.callTool({ name: rest[0], arguments: JSON.parse(rest.slice(1).join(':') || '{}') }));
          await say(`${rest[0]} -> ${result.content.map((/** @type {any} */ c) => (c.type === 'text' ? c.text : `[${c.type} ${c.mimeType}]`)).join(' ')}`);
          break;
        }
        case 'read': {
          const [path, from, limit] = rest;
          try {
            const { content } = await client.request(methods.client.fs.readTextFile, {
              sessionId,
              path: abs(path),
              ...(from ? { line: Number(from) } : {}),
              ...(limit ? { limit: Number(limit) } : {}),
            });
            await say(content);
          } catch (err) {
            await say(`read failed: ${err instanceof Error ? err.message : err}`);
          }
          break;
        }
        case 'permission':
          await say(`outcome:${await ask(rest[0], rest.slice(1).join(':') || undefined)}`);
          break;
        case 'alwaysonly':
          await say(`outcome:${await ask('execute', undefined, 'call-1', OPTIONS.slice(1))}`);
          break;
        case 'config':
          await say(`model=${session.model ?? 'none'} effort=${session.effort ?? 'none'}`);
          break;
        case 'mode': {
          if (!arg) {
            await say(`mode is ${session.mode}`);
            break;
          }
          session.mode = arg;
          const { configOptions } = modeState(arg);
          await client.notify(methods.client.session.update, { sessionId, update: configOptions ? { sessionUpdate: 'config_option_update', configOptions } : { sessionUpdate: 'current_mode_update', currentModeId: arg } });
          await say('mode changed');
          break;
        }
        case 'refusemodes':
          setMode = 'refuse';
          break;
        case 'permissions': {
          const answers = await Promise.all([ask('execute', undefined, 'call-1'), ask('delete', 'ui/old.json', 'call-2')]);
          await say(`outcomes:${answers.join(',')}`);
          break;
        }
        case 'slow':
          await say('started');
          await new Promise((resolve) => session.cancelled.push(() => resolve(undefined)));
          return { stopReason: 'cancelled' };
        case 'hang':
          await say('started');
          await never;
          break;
        case 'crash':
          process.stderr.write('mock agent: something went badly wrong\n');
          process.exit(3);
          break;
        case 'unknown':
          await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'from_the_future', anything: [1, 2, 3] } });
          await client.notify(methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: 17 } });
          await client.notify(methods.client.session.update, { sessionId, update: 'not even an object' });
          await client.notify(methods.client.session.update, null);
          await client.notify('session/some_new_notification', { sessionId });
          await say('still here');
          break;
        case 'error':
          throw RequestError.internalError({ details: `provider said: ${'x'.repeat(5000)}` });
        case 'auth':
          throw RequestError.authRequired();
        case 'echo':
          await say(prompt);
          break;
        case 'session':
          await say(JSON.stringify({ cwd: session.cwd, mcpServers: session.mcpServers, ...(session.dirs ? { dirs: session.dirs } : {}) }));
          break;
        case 'env':
          await say(process.env[arg] ?? 'unset');
          break;
        case 'offspring': {
          // It ends by itself in the end, should the host fail to end it.
          const script = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000); process.send('up')";
          const left = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
          await new Promise((resolve) => left.once('message', resolve));
          left.disconnect();
          left.unref();
          await say(String(left.pid));
          break;
        }
        case 'late':
        case 'stopwrite': {
          const write = () => client.request(methods.client.fs.writeTextFile, { sessionId, path: abs(rest[0]), content: rest.slice(1).join(':') })
            .then(() => 'written', (/** @type {any} */ err) => `write failed: ${err.message}`).then((/** @type {string} */ what) => void (lately = what));
          if (command === 'late') {
            setTimeout(write, 50);
            break;
          }
          await say('started');
          await new Promise((resolve) => session.cancelled.push(() => resolve(undefined)));
          await write();
          return { stopReason: 'cancelled' };
        }
        case 'lately':
          await say(lately);
          break;
        case 'pid':
          await say(String(process.pid));
          break;
        default:
          break;
      }
    }
    if (flags.sessions) {
      sync();
      writeFileSync(flags.sessions, JSON.stringify(kept));
    }
    return { stopReason: session.isCancelled ? 'cancelled' : 'end_turn' };
  })
  .connect(ndJsonStream(
    /** @type {WritableStream<Uint8Array>} */ (Writable.toWeb(process.stdout)),
    /** @type {ReadableStream<Uint8Array>} */ (/** @type {unknown} */ (Readable.toWeb(process.stdin))),
  ));
