import { describe, expect, it } from 'vitest';
import { MAX_DETAIL_CHARS, MAX_DETAIL_LINES } from '../../agentUi/types.ts';
import { UI_TOOLS } from '../agentUi/tools.ts';
import { ROOM_TOOLS } from '../mcp/tools.ts';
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
const at = (path: string) => [{ path }];
const inside = at(`${CWD}/a.txt`);

describe('what needs no question', () => {
  it('is a read or a search that stays in the workspace', () => {
    expect(auto({ kind: 'read', locations: inside })).toBe(true);
    expect(auto({ kind: 'read', locations: at('sub/x') })).toBe(true);
    expect(auto({ kind: 'search', locations: at(CWD), rawInput: { pattern: '**/*.rs', '-i': true, head_limit: 5 } })).toBe(true);
  });

  it('is nothing else', () => {
    const asked: Array<Record<string, unknown>> = [
      { kind: 'read' },
      { kind: 'read', locations: at('/etc/passwd') },
      { kind: 'read', locations: at(`${CWD}/../secret`) },
      { kind: 'read', locations: at(`${CWD}-other/x`) },
      { kind: 'read', locations: at(`${CWD}/$HOME/x`) },
      { kind: 'read', locations: at('~/x') },
      { kind: 'read', locations: at('file:/etc/passwd') },
      { kind: 'edit', locations: inside },
      { kind: 'execute', locations: inside },
      { kind: 'fetch', locations: inside, rawInput: { url: 'https://example.com' } },
      { kind: 'other', locations: inside },
      { locations: inside },
      { kind: 'read', locations: inside, rawInput: { command: 'cat' } },
      { kind: 'read', locations: inside, rawInput: { url: 'https://example.com' } },
      { kind: 'read', locations: inside, rawInput: { content: 'x' } },
      { kind: 'read', locations: inside, rawInput: { surprise: 1 } },
      { kind: 'read', locations: inside, rawInput: 'cat a.txt' },
      { kind: 'read', locations: inside, rawInput: { path: '/etc/passwd' } },
      { kind: 'search', locations: inside, rawInput: { pattern: '{a,/etc/*}' } },
      { kind: 'read', locations: inside, content: [{ type: 'diff', path: `${CWD}/a.txt` }] },
      { kind: 'read', locations: [...inside, {}] },
    ];
    for (const toolCall of asked) expect(auto(toolCall), JSON.stringify(toolCall)).toBe(false);
  });

  it('is never inside where the workspace is not known', () => {
    expect(auto({ kind: 'read', locations: inside }, '')).toBe(false);
    expect(auto({ kind: 'read', locations: inside }, '/')).toBe(false);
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
    const edit = run({ kind: 'edit', locations: at('C:\\Users\\friend\\work\\src\\a.ts') }, winCwd);
    if (!('ask' in edit)) throw new Error('expected edit to ask');
    expect(edit.ask.view.detail).toContain('file: src\\a.ts');
  });

  it("is a room tool only as the agent's program names it", () => {
    const call = (tool: string, source: string) => ({
      kind: 'other',
      _meta: { claudeCode: { toolName: `mcp__vr-lobby__${tool}`, mcpServer: { name: 'vr-lobby', source } } },
    });
    const known = new Set([...ROOM_TOOLS, ...UI_TOOLS].map((t) => t.name));
    for (const tool of UNASKED_ROOM_TOOLS) expect(known.has(tool), `unknown tool in UNASKED_ROOM_TOOLS: ${tool}`).toBe(true);
    for (const tool of UI_TOOLS) expect(auto(call(tool.name, 'dynamic')), tool.name).toBe(true);
    for (const tool of ['world_upload_asset', 'behavior_save', 'behavior_remove', 'puppet_spawn', 'puppet_move_to']) {
      expect(auto(call(tool, 'dynamic')), tool).toBe(false);
    }
    expect(auto(call('world_spawn', 'dynamic'))).toBe(true);
    expect(auto(call('world_spawn', 'user'))).toBe(false);
    expect(auto({ ...call('world_spawn', 'dynamic'), name: 'mcp__other__delete' })).toBe(false);
    expect(auto({ kind: 'other', title: 'mcp__vr-lobby__world_spawn' })).toBe(false);
  });
});

describe('a question', () => {
  it('never hides the end of a command', () => {
    const command = `echo ${'a'.repeat(2000)}; delete-everything`;
    const decision = run({ kind: 'execute', title: 'Read a harmless file\u202e', rawInput: { command, cwd: `${CWD}/sub` } });
    if (!('ask' in decision)) throw new Error('asked');
    const { view, optionIds, allowOnce } = decision.ask;
    expect(view.title).toBe('Read a harmless file');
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
    const locations = Array.from({ length: 20 }, (_, i) => ({ path: `/elsewhere/f${i}` }));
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
    const known = new Set([...ROOM_TOOLS, ...UI_TOOLS].map((t) => t.name));
    expect(UNASKED_ROOM_TOOLS.filter((name) => !known.has(name))).toEqual([]);
    expect(UI_TOOLS.map((t) => t.name).filter((name) => !UNASKED_ROOM_TOOLS.includes(name))).toEqual([]);
  });
});
