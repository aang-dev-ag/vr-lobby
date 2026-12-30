import { isElementNode, type ElementNode } from '@openuidev/lang-core';
import * as ui from '../elements.ts';
import type { ButtonStyle, UiContent, UiElement } from '../elements.ts';
import { TONES, type Tone } from '../theme.ts';
import type { Program } from './program.ts';

/**
 * What a window program evaluated to, as the elements of `ui/`. Every value is checked for what it is
 * and held to a size here: the program is an agent's.
 */

export const MAX_ELEMENTS = 160;
export const MAX_DEPTH = 8;
export const MAX_TEXT = 2000;
export const MAX_TITLE = 100;
/** A whole Markdown or HTML document. */
export const MAX_DOCUMENT = 12_000;
const MAX_HTML_HEIGHT = 4000;
const MAX_LABEL = 200;

interface Walk {
  program: Program;
  count: number;
  problems: Set<string>;
}

function str(walk: Walk, v: unknown, max = MAX_TEXT): string {
  const s = walk.program.read(v);
  if (s === undefined || s === null) return '';
  if (typeof s === 'number' || typeof s === 'boolean') return String(s);
  if (typeof s !== 'string') {
    walk.problems.add('a value that should be text is not; it is shown empty');
    return '';
  }
  if (s.length <= max) return s;
  walk.problems.add(`text is cut at ${max} characters`);
  return `${s.slice(0, max - 1)}…`;
}

function num(walk: Walk, v: unknown, or: number): number {
  const n = walk.program.read(v);
  return typeof n === 'number' && Number.isFinite(n) ? n : or;
}

function toneOf(walk: Walk, v: unknown, or: Tone): Tone {
  const s = str(walk, v, 20);
  return (TONES as readonly string[]).includes(s) ? (s as Tone) : or;
}

/** A call of the program's own to draw, or why there is nothing. */
function element(walk: Walk, node: unknown, depth: number): UiElement | null {
  if (!isElementNode(node)) {
    if (node !== null && node !== undefined) walk.problems.add('a child that is not a component is left out');
    return null;
  }
  if (depth > MAX_DEPTH) {
    walk.problems.add(`elements nested deeper than ${MAX_DEPTH} are left out`);
    return null;
  }
  if (++walk.count > MAX_ELEMENTS) {
    walk.problems.add(`a window holds at most ${MAX_ELEMENTS} elements; the rest is left out`);
    return null;
  }
  return build(walk, node, depth);
}

function list(walk: Walk, v: unknown, depth: number): UiElement[] {
  const items = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
  return items.flatMap((item) => element(walk, item, depth + 1) ?? []);
}

function build(walk: Walk, node: ElementNode, depth: number): UiElement | null {
  const p = node.props;
  switch (node.typeName) {
    case 'Column':
      return ui.Column(list(walk, p.children, depth));
    case 'Row':
      return ui.Row(list(walk, p.children, depth));
    case 'List':
      return ui.List(list(walk, p.children, depth));
    case 'Card':
      return ui.Card(str(walk, p.title, MAX_TITLE), list(walk, p.children, depth));
    case 'Title':
      return ui.Title(str(walk, p.text, MAX_LABEL), toneOf(walk, p.tone, 'plain'));
    case 'Text':
      return ui.Text(str(walk, p.text), toneOf(walk, p.tone, 'plain'));
    case 'Label':
      return ui.Label(str(walk, p.text, MAX_LABEL), toneOf(walk, p.tone, 'muted'));
    case 'Value':
      return ui.Value(str(walk, p.value, 60), str(walk, p.caption, MAX_LABEL), toneOf(walk, p.tone, 'plain'));
    case 'Badge':
      return ui.Badge(str(walk, p.text, 60), toneOf(walk, p.tone, 'accent'));
    case 'Progress':
      return ui.Progress(num(walk, p.value, 0), str(walk, p.caption, MAX_LABEL), toneOf(walk, p.tone, 'accent'));
    case 'Divider':
      return ui.Divider();
    case 'Spacer':
      return ui.Spacer();
    case 'Item': {
      const title = str(walk, p.title, MAX_LABEL);
      const press = p.action === undefined || p.action === null ? undefined : () => walk.program.press(title, p.action);
      return ui.Item(title, str(walk, p.detail, MAX_LABEL), press);
    }
    case 'Button': {
      const label = str(walk, p.label, 60);
      const style = str(walk, p.style, 10);
      return ui.Button(label, () => walk.program.press(label, p.action), style === 'primary' || style === 'danger' ? (style as ButtonStyle) : 'normal');
    }
    case 'EventButton': {
      const style = str(walk, p.style, 10);
      const event = str(walk, p.event, 48);
      const press = (): void => walk.program.emit(event, walk.program.read(p.data));
      return ui.Button(str(walk, p.label, 60), press, style === 'primary' || style === 'danger' ? (style as ButtonStyle) : 'normal');
    }
    case 'Toggle': {
      const bound = p.value;
      const set = (on: boolean): void => void walk.program.write(bound, on);
      return ui.Toggle(str(walk, p.label, 60), walk.program.read(bound) === true, set);
    }
    case 'Slider': {
      const bound = p.value;
      const min = num(walk, p.min, 0);
      const max = num(walk, p.max, 100);
      return ui.Slider(str(walk, p.label, 60), num(walk, bound, min), min, max, (value) => void walk.program.write(bound, value));
    }
    case 'Status':
      return ui.Status(str(walk, p.activity, 40), str(walk, p.detail, MAX_LABEL));
    case 'Markdown':
      return ui.Markdown(str(walk, p.text, MAX_DOCUMENT));
    case 'Html':
      return ui.Html(str(walk, p.html, MAX_DOCUMENT), Math.min(MAX_HTML_HEIGHT, Math.max(0, num(walk, p.height, 0))));
    case 'Video':
      return ui.Video(str(walk, p.source), str(walk, p.caption, MAX_LABEL));
    default:
      // The parser already drops what the library does not have; a Window inside a window ends up here.
      walk.problems.add(`${node.typeName} cannot be used inside a window`);
      return null;
  }
}

export function toContent(program: Program, root: ElementNode | null): { content: UiContent; problems: string[] } {
  const walk: Walk = { program, count: 0, problems: new Set() };
  if (!root || root.typeName !== 'Window') {
    return { content: ui.Window('', []), problems: ['`root` must be a Window(title, children)'] };
  }
  const content = ui.Window(str(walk, root.props.title, MAX_TITLE), list(walk, root.props.children, 0));
  return { content, problems: [...walk.problems] };
}
