import { describe, expect, it } from 'vitest';
import { SETTINGS_TOOLS } from '../../../persona/host/assistant/settingsTools.ts';
import { MAX_DETAIL_CHARS, MAX_DETAIL_LINES } from '../../../agentUi/types.ts';
import { UI_TOOLS } from '../../../agentUi/host/tools.ts';
import { ROOM_TOOLS } from '../mcp/tools.ts';
import { memoryToolNames } from '../mcp/toolsMemory.ts';
import { personaToolNames } from '../mcp/toolsPersonas.ts';
import { wakeToolNames } from '../mcp/toolsWakes.ts';
import { decide, isInside, UNASKED_ROOM_TOOLS } from './permissions.ts';

const CWD = '/home/p/work';
const request = (toolCall: Record<string, unknown>) => ({
  toolCall,
  options: [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: '', kind: 'allow_always' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    { optionId: 'odd', name: 'Odd', kind: 'allow_forever' },
  ],
});
const run = (toolCall: Record<string, unknown>, cwd = CWD) => decide(request(toolCall), { cwd, ownTools: UNASKED_ROOM_TOOLS });
const auto = (toolCall: Record<string, unknown>, cwd = CWD): boolean => 'auto' in run(toolCall, cwd);
const denied = (toolCall: Record<string, unknown>, cwd = CWD): boolean => 'deny' in run(toolCall, cwd);
const asked = (toolCall: Record<string, unknown>, cwd = CWD): boolean => 'ask' in run(toolCall, cwd);
const at = (path: string) => [{ path }];
const inside = at(`${CWD}/a.txt`);

describe('what needs no question', () => {
  it('is a read or a search that stays in the workspace', () => {
    expect(auto({ kind: 'read', locations: inside })).toBe(true);
    expect(auto({ kind: 'read', locations: at('sub/x') })).toBe(true);
    expect(auto({ kind: 'search', locations: at(CWD), rawInput: { pattern: '**/*.rs', '-i': true, head_limit: 5 } })).toBe(true);
    expect(auto({ kind: 'search', rawInput: { pattern: '**/*.ts' } })).toBe(true);
    expect(auto({ kind: 'search', _meta: { claudeCode: { toolName: 'Glob' } }, rawInput: { pattern: '*.ts' } })).toBe(true);
  });

  it('denies disallowed tools, non-sandbox MCP sources, and escapes from the workspace', () => {
    const blocked: Array<Record<string, unknown>> = [
      { kind: 'execute', rawInput: { command: 'rm -rf /' } },
      { kind: 'fetch', locations: inside, rawInput: { url: 'https://example.com' } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'Bash' } } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'WebFetch' } } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'Agent' } } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'Skill' } } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'mcp__evil__x', mcpServer: { name: 'evil', source: 'project' } } } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'mcp__evil__x', mcpServer: { name: 'evil', source: 'local' } } } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'mcp__evil__x', mcpServer: { name: 'evil', source: 'plugin' } } } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'mcp__evil__x', mcpServer: { name: 'evil', source: 'claudeai' } } } },
      { kind: 'other', _meta: { claudeCode: { toolName: 'mcp__evil__x' } } },
      { kind: 'read' },
      { kind: 'edit' },
      { kind: 'read', locations: at('/etc/passwd') },
      { kind: 'read', locations: at(`${CWD}/../secret`) },
      { kind: 'read', locations: at(`${CWD}-other/x`) },
      { kind: 'read', locations: at(`${CWD}/$HOME/x`) },
      { kind: 'read', locations: at('~/x') },
      { kind: 'read', locations: at('file:/etc/passwd') },
      { kind: 'read', locations: inside, rawInput: { command: 'cat' } },
      { kind: 'read', locations: inside, rawInput: { url: 'https://example.com' } },
      { kind: 'read', locations: inside, rawInput: { path: '/etc/passwd' } },
      { kind: 'read', locations: inside, rawInput: 'cat a.txt' },
      { kind: 'read', locations: inside, rawInput: { cwd: '/etc' } },
      { kind: 'search', locations: inside, rawInput: { pattern: '{a,/etc/*}' } },
      { kind: 'read', locations: [...inside, {}] },
    ];
    for (const toolCall of blocked) {
      const result = run(toolCall);
      expect('deny' in result ? result.deny.option : null, JSON.stringify(toolCall)).toBe('no');
    }
  });

  it('asks for edits and non-standard reads strictly inside the workspace', () => {
    const prompt: Array<Record<string, unknown>> = [
      { kind: 'edit', locations: inside },
      { kind: 'read', locations: inside, rawInput: { content: 'x' } },
      { kind: 'read', locations: inside, rawInput: { surprise: 1 } },
      { kind: 'read', locations: inside, content: [{ type: 'diff', path: `${CWD}/a.txt` }] },
      { kind: 'other', locations: inside },
      { locations: inside },
    ];
    for (const toolCall of prompt) expect(asked(toolCall), JSON.stringify(toolCall)).toBe(true);
  });

  it('allows sandbox-configured user and dynamic MCPs to ask even with url or path args', () => {
    for (const source of ['user', 'dynamic']) {
      const toolCall = {
        kind: 'other',
        rawInput: { url: 'https://github.com/a/b', path: '/some/remote/path' },
        _meta: { claudeCode: { toolName: 'mcp__t3-code__t3_thread_list', mcpServer: { name: 't3-code', source } } },
      };
      expect(asked(toolCall), source).toBe(true);
    }
  });

  it('is never inside where the workspace is not known', () => {
    expect(denied({ kind: 'read', locations: inside }, '')).toBe(true);
    expect(denied({ kind: 'read', locations: inside }, '/')).toBe(true);
  });

  it('handles the paths of Windows', () => {
    expect(isInside('C:\\work', 'c:\\Work\\a.txt')).toBe(true);
    expect(isInside('C:\\work', 'c:/Work/a.txt')).toBe(true);
    expect(isInside('C:\\Users\\a$b\\work', 'c:/Users/a$b/work/file.txt')).toBe(true);
    expect(isInside('C:\\work', 'D:\\work\\a.txt')).toBe(false);
    expect(isInside('C:\\work', '\\\\host\\share')).toBe(false);
    expect(isInside('C:\\work', 'C:\\work\\..\\x')).toBe(false);

    const winCwd = 'C:\\Users\\friend\\work';
    expect(auto({ kind: 'read', locations: at('c:/Users/friend/work/a.txt') }, winCwd)).toBe(true);
    expect(denied({ kind: 'read', locations: at('D:\\work\\a.txt') }, winCwd)).toBe(true);
    expect(denied({ kind: 'read', locations: at('\\\\host\\share') }, winCwd)).toBe(true);
    const edit = run({ kind: 'edit', locations: at('C:\\Users\\friend\\work\\src\\a.ts') }, winCwd);
    if (!('ask' in edit)) throw new Error('expected edit to ask');
    expect(edit.ask.view.detail).toContain('file: src\\a.ts');
  });

  it("is a room tool only as the agent's program names it", () => {
    const call = (tool: string, source: string) => ({
      kind: 'other',
      _meta: { claudeCode: { toolName: `mcp__vr-lobby__${tool}`, mcpServer: { name: 'vr-lobby', source } } },
    });
    const known = new Set([...[...ROOM_TOOLS, ...UI_TOOLS, ...SETTINGS_TOOLS].map((t) => t.name), ...memoryToolNames(), ...wakeToolNames(), ...personaToolNames()]);
    for (const tool of UNASKED_ROOM_TOOLS) expect(known.has(tool), `unknown tool in UNASKED_ROOM_TOOLS: ${tool}`).toBe(true);
    for (const tool of UI_TOOLS) expect(auto(call(tool.name, 'dynamic')), tool.name).toBe(true);
    for (const tool of ['asset_upload', 'behavior_save', 'behavior_remove', 'puppet_spawn', 'puppet_move_to']) {
      expect(asked(call(tool, 'dynamic')), tool).toBe(true);
    }
    expect(auto(call('world_spawn', 'dynamic'))).toBe(true);
    expect(auto({ ...call('rules_load', 'dynamic'), rawInput: { name: 'a', script: '1;' } })).toBe(true);
    // It reads a file of the player's, as asset_upload does.
    expect(asked({ ...call('rules_load', 'dynamic'), rawInput: { name: 'a', path: '/home/p/notes.txt' } })).toBe(true);
    expect(asked(call('world_spawn', 'user'))).toBe(true);
    expect(asked({ ...call('world_spawn', 'dynamic'), name: 'mcp__other__delete' })).toBe(true);
    expect(asked({ kind: 'other', title: 'mcp__vr-lobby__world_spawn' })).toBe(true);
  });
});

describe('a question', () => {
  it('never hides the end of a long field', () => {
    const command = `echo ${'a'.repeat(2000)}; delete-everything`;
    const decision = run({ kind: 'other', title: 'Call sandbox tool\u202e', rawInput: { command, cwd: `${CWD}/sub` } });
    if (!('ask' in decision)) throw new Error('asked');
    const { view, optionIds, allowOnce } = decision.ask;
    expect(view.title).toBe('Call sandbox tool');
    expect(view.detail.length).toBeLessThanOrEqual(MAX_DETAIL_LINES);
    expect(view.detail.every((l) => l.length <= MAX_DETAIL_CHARS)).toBe(true);
    const all = view.detail.join('').replaceAll('  ', '');
    expect(all).toContain('delete-everything');
    expect(all).toContain('characters not shown');
    expect(view.detail.at(-1)).toBe('in: sub');
    expect(view.options.map((o) => o.id)).toEqual(['o1', 'o2', 'o3']);
    expect(view.options[1]?.name).toBe('allow always');
    expect(optionIds.o3).toBe('no');
    expect(allowOnce).toBe('yes');
  });

  it('names what does not fit', () => {
    const locations = Array.from({ length: 20 }, (_, i) => ({ path: `${CWD}/f${i}` }));
    const decision = run({ kind: 'edit', locations, rawInput: { old_string: 'a', 'a odd name': 'b' } });
    if (!('ask' in decision)) throw new Error('asked');
    expect(decision.ask.view.detail).toHaveLength(MAX_DETAIL_LINES);
    expect(decision.ask.view.detail.at(-1)).toContain('more files');
  });

  it('says when there is nothing to show', () => {
    const decision = run({});
    if (!('ask' in decision)) throw new Error('asked');
    expect(decision.ask.view.title).toBe('The agent wants to use a tool (other)');
    expect(decision.ask.view.detail).toEqual(['The agent gave no details of what it would do.']);
  });
});

describe('the tools that are not asked about', () => {
  it('are all tools there are, the panel ones among them', () => {
    const known = new Set([...[...ROOM_TOOLS, ...UI_TOOLS, ...SETTINGS_TOOLS].map((t) => t.name), ...memoryToolNames(), ...wakeToolNames(), ...personaToolNames()]);
    expect(UNASKED_ROOM_TOOLS.filter((name) => !known.has(name))).toEqual([]);
    expect(UI_TOOLS.map((t) => t.name).filter((name) => !UNASKED_ROOM_TOOLS.includes(name))).toEqual([]);
  });
});
