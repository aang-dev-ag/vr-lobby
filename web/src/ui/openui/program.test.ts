import { describe, expect, it, vi } from 'vitest';
import type { UiElement } from '../elements.ts';
import { inspectProgram, Program, ProgramError, unfence } from './program.ts';
import { toContent } from './toContent.ts';
import { WINDOW_EXAMPLES, windowLibrary, windowPrompt } from './windowLibrary.ts';

function open(source: string, onAssistant?: (message: string) => void) {
  const onChange = vi.fn();
  const program = new Program({ library: windowLibrary, root: 'Window', onChange, ...(onAssistant ? { onAssistant } : {}) });
  const rendered = program.load(source);
  const view = (root = program.evaluate().root) => toContent(program, root);
  return { program, rendered, view, onChange };
}

const types = (els: readonly UiElement[]): string[] => els.map((e) => e.type);
type Of<T, E = UiElement> = E extends { type: infer K } ? (T extends K ? E : never) : never;
const find = <T extends UiElement['type']>(els: readonly UiElement[], type: T): Of<T> => {
  const found = els.find((e) => e.type === type);
  if (!found) throw new Error(`no ${type} in ${types(els).join(', ')}`);
  return found as Of<T>;
};

const BUILD = `root = Window("Build", [state, log, row])
state = Status("running", "cargo test")
log = Text("212 of 215 passed")
row = Row([stop])
stop = Button("Stop", @ToAssistant("stop the tests"), "danger")`;

describe('a window program', () => {
  it('becomes the elements it names, in order', () => {
    const { view, rendered } = open(BUILD);
    const { content, problems } = view();
    expect(rendered.problems).toEqual([]);
    expect(problems).toEqual([]);
    expect(content.title).toBe('Build');
    expect(types(content.children)).toEqual(['Status', 'Text', 'Row']);
    expect(find(content.children, 'Status')).toMatchObject({ activity: 'running', detail: 'cargo test' });
    expect(find(find(content.children, 'Row').children, 'Button')).toMatchObject({ label: 'Stop', style: 'danger' });
  });

  it('sends the agent what a button says, or its label', async () => {
    const said: string[] = [];
    const { view } = open(`root = Window("w", [a, b])\na = Button("Go", @ToAssistant("please go"))\nb = Button("Ping")`, (m) => said.push(m));
    const buttons = view().content.children as Array<Extract<UiElement, { type: 'Button' }>>;
    buttons[0]!.press!();
    buttons[1]!.press!();
    await Promise.resolve();
    expect(said).toEqual(['please go', 'Ping']);
  });

  it('refuses a step that would open an address', () => {
    expect(() => open(`root = Window("w", [a])\na = Button("Docs", @OpenUrl("https://example.com"))`)).toThrow(/@OpenUrl is not offered/);
  });

  it('keeps its own state: a button counts, a switch and a slider write', async () => {
    const { view, onChange } = open(`$n = 1
$on = false
$v = 20
root = Window("w", [score, add, sw, sl])
score = Value($n, "points")
add = Button("+1", @Set($n, $n + 1))
sw = Toggle("Sound", $on)
sl = Slider("Volume", $v, 0, 100)`);
    find(view().content.children, 'Button').press!();
    await Promise.resolve();
    expect(find(view().content.children, 'Value').value).toBe('2');
    find(view().content.children, 'Toggle').set!(true);
    expect(find(view().content.children, 'Toggle').on).toBe(true);
    find(view().content.children, 'Slider').set!(65);
    expect(find(view().content.children, 'Slider').value).toBe(65);
    expect(onChange).toHaveBeenCalled();
  });

  it('is patched statement by statement, keeping what was set', () => {
    const { program, view } = open(`$on = false\nroot = Window("w", [a, sw])\na = Text("one")\nsw = Toggle("x", $on)`);
    find(view().content.children, 'Toggle').set!(true);
    program.patch('a = Text("two")\nb = Badge("new")\nroot = Window("w", [a, sw, b])');
    const { content } = view();
    expect(find(content.children, 'Text').text).toBe('two');
    expect(find(content.children, 'Toggle').on).toBe(true);
    expect(types(content.children)).toContain('Badge');
  });

  it('says what it left out, and draws the rest', () => {
    const { rendered, view } = open(`root = Window("w", [a, b, c])\na = Text("kept")\nb = Carousel("x")\nd = Text("unused")`);
    expect(types(view().content.children)).toEqual(['Text']);
    expect(rendered.problems.join(' ')).toContain('Unknown component "Carousel"');
    expect(rendered.problems.join(' ')).toContain('"c" is used but never defined');
    expect(rendered.problems.join(' ')).toContain('"d" is defined but not used');
  });

  it('takes a program in a markdown fence', () => {
    expect(unfence('```openui\nroot = Window("w", [])\n```')).toBe('root = Window("w", [])');
    expect(open('```\nroot = Window("Fenced", [])\n```').view().content.title).toBe('Fenced');
  });

  it('refuses what is not a window', () => {
    expect(() => open('hello there')).toThrow(ProgramError);
    expect(() => open('root = Text("x")')).toThrow(/root = Window/);
  });

  it('leaves the window as it was when a patch is refused', () => {
    const { program, view } = open(BUILD);
    expect(() => program.patch('log = Text(@Each([1], "i", i))')).toThrow(/@Each is not offered/);
    expect(find(view().content.children, 'Text').text).toBe('212 of 215 passed');
  });
});

describe('the bounds on a program', () => {
  const doubling = (statement: (i: number) => string, first: string): string =>
    ['root = Window("w", [Text(a30)])', first, ...Array.from({ length: 30 }, (_, i) => statement(i + 1))].join('\n');

  it('refuses text that doubles with every line', () => {
    expect(() => inspectProgram(doubling((i) => `a${i} = a${i - 1} + a${i - 1}`, 'a0 = "xxxxxxxxxx"'))).toThrow(/too much/);
  });

  it('refuses a tree that doubles with every line', () => {
    expect(() => inspectProgram(doubling((i) => `a${i} = Column([a${i - 1}, a${i - 1}])`, 'a0 = Text("x")'))).toThrow(/too much/);
  });

  it('refuses loops, tools, deep brackets and long programs', () => {
    expect(() => inspectProgram('root = Window("w", @Each([1, 2], "i", Text(i)))')).toThrow(/@Each/);
    expect(() => inspectProgram('q = Query("t", {})')).toThrow(/Query/);
    expect(() => inspectProgram(`root = ${'['.repeat(2000)}${']'.repeat(2000)}`)).toThrow(/nested/);
    expect(() => inspectProgram(`root = Window("${'x'.repeat(20_000)}", [])`)).toThrow(/at most/);
  });

  it('lets a variable grow no further than a text may be long', async () => {
    const { view } = open(`$s = "${'ab'.repeat(400)}"\nroot = Window("w", [t, b])\nt = Text($s)\nb = Button("double", @Set($s, $s + $s))`);
    for (let i = 0; i < 6; i++) {
      find(view().content.children, 'Button').press!();
      await Promise.resolve();
    }
    expect(find(view().content.children, 'Text').text.length).toBeLessThanOrEqual(2000);
  });

  it('cuts off what is over the limits of a window', () => {
    const many = Array.from({ length: 200 }, (_, i) => `Text("${i}")`).join(', ');
    const { view } = open(`root = Window("w", [${many}])`);
    const { content, problems } = view();
    expect(content.children.length).toBeLessThanOrEqual(160);
    expect(problems.join(' ')).toContain('at most 160 elements');
  });
});

describe('the instructions for an agent', () => {
  it('name every component of the library and what is refused', () => {
    const prompt = windowPrompt();
    for (const name of Object.keys(windowLibrary.components)) expect(prompt).toContain(`${name}(`);
    expect(prompt).not.toContain('@Each');
    expect(prompt).not.toContain('Query(');
  });

  it('holds examples that draw without a problem', () => {
    expect(WINDOW_EXAMPLES.length).toBeGreaterThanOrEqual(2);
    for (const source of WINDOW_EXAMPLES) {
      expect(windowPrompt()).toContain(source);
      const { rendered, view } = open(source);
      expect([...rendered.problems, ...view().problems], source).toEqual([]);
    }
  });
});

describe('an EventButton', () => {
  it('emits its event with what its data comes to, and tells the agent nothing', () => {
    const said = vi.fn();
    const events: unknown[] = [];
    const program = new Program({ library: windowLibrary, root: 'Window', onAssistant: said, onEvent: (name, data) => events.push([name, data]) });
    const { root, problems } = program.load(`$span = 60\nroot = Window("w", [a])\na = EventButton("Draw", "draw", {span: $span}, "primary")`);
    const { content } = toContent(program, root);
    const button = find(content.children, 'Button');
    expect(problems).toEqual([]);
    expect(button).toMatchObject({ label: 'Draw', style: 'primary' });
    button.press?.();
    expect(events).toEqual([['draw', { span: 60 }]]);
    expect(said).not.toHaveBeenCalled();
  });
});
