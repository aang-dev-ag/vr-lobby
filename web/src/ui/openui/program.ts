import { createParser, isReactiveAssign, mergeStatements, split, tokenize, type ActionPlan, type ElementNode, type Library } from '@openuidev/lang-core';
import { createRendererRuntime, type RendererRuntime } from '@openuidev/lang-core/runtime';

/**
 * One program in OpenUI Lang, as an agent wrote it: what it draws now, patched, and pressed. The language
 * is run by `@openuidev/lang-core`; what is here is what that leaves to its host. An agent's program is
 * untrusted: it is bounded before it is evaluated, it gets no tools and opens no addresses.
 */

export const MAX_SOURCE_CHARS = 16_000;
export const MAX_STATEMENTS = 300;
/** Characters and tokens a program comes to with every reference written out. */
export const MAX_EXPANSION = 60_000;
/** A `$variable` holds no more than this. */
export const MAX_STATE_CHARS = 2000;
const MAX_NESTING = 40;
const MAX_PROBLEMS = 8;

/** The token types of lang-core's lexer that matter here; its own enum is not exported. */
const TOKEN = { open: [1, 3, 5], close: [2, 4, 6], str: 14, ident: 16, type: 17, state: 18, dot: 19, builtin: 35 } as const;
/** `@Each` and the like are not among them: they can make a short program do unbounded work. */
const BUILTINS = new Set(['ToAssistant', 'Set', 'Reset']);
/** What would reach for tools the page does not have. */
const REFUSED_CALLS = new Set(['Query', 'Mutation']);
const STEPS = new Set(['set', 'reset', 'continue_conversation']);

export class ProgramError extends Error {}

/** The program without the markdown fence an agent may have put around it. */
export function unfence(source: string): string {
  const fenced = /^\s*```[\w-]*\n([\s\S]*?)\n?```\s*$/.exec(source);
  return fenced ? fenced[1]! : source;
}

/** Throws a `ProgramError` for a program that is too large or uses what is not offered. */
export function inspectProgram(source: string): void {
  if (source.length > MAX_SOURCE_CHARS) throw new ProgramError(`the program is ${source.length} characters; at most ${MAX_SOURCE_CHARS}`);
  const statements = split(tokenize(source));
  if (statements.length > MAX_STATEMENTS) throw new ProgramError(`more than ${MAX_STATEMENTS} statements`);
  const byName = new Map(statements.map((s) => [s.id, s.tokens]));
  const sizes = new Map<string, number>();
  const sizeOf = (name: string, depth: number): number => {
    const known = sizes.get(name);
    if (known !== undefined) return known;
    if (depth > MAX_NESTING * 4) throw new ProgramError('references are chained too deeply');
    // A cycle is left unresolved by the parser: it adds nothing.
    sizes.set(name, 1);
    let size = 0;
    let nesting = 0;
    let previous = -1;
    for (const token of byName.get(name)!) {
      const t: number = token.t;
      if ((TOKEN.open as readonly number[]).includes(t)) {
        if (++nesting > MAX_NESTING) throw new ProgramError('brackets are nested too deeply');
      } else if ((TOKEN.close as readonly number[]).includes(t)) nesting--;
      const word = 'v' in token && typeof token.v === 'string' ? token.v : '';
      if (t === TOKEN.builtin && !BUILTINS.has(word)) throw new ProgramError(`@${word} is not offered here; only ${[...BUILTINS].map((b) => `@${b}`).join(', ')}`);
      if (t === TOKEN.type && REFUSED_CALLS.has(word)) throw new ProgramError(`${word} is not offered here: there are no tools to call`);
      const refers = (t === TOKEN.ident || t === TOKEN.type || t === TOKEN.state) && previous !== TOKEN.dot && byName.has(word);
      size += refers ? sizeOf(word, depth + 1) : t === TOKEN.str ? word.length + 1 : 1;
      if (size > MAX_EXPANSION) throw new ProgramError('the program comes to too much once its references are written out');
      previous = t;
    }
    sizes.set(name, size);
    return size;
  };
  for (const s of statements) sizeOf(s.id, 0);
}

export interface ProgramOptions {
  library: Library;
  /** The component `root` has to be. */
  root: string;
  /** A button asked for the agent. */
  onAssistant?: (message: string) => void;
  /** An `EventButton` was pressed. */
  onEvent?: (name: string, data: unknown) => void;
  /** A press changed a `$variable`: what it draws may have changed. */
  onChange?: () => void;
}

export interface Rendered {
  root: ElementNode | null;
  /** What was left out and why, for the agent to correct itself by. */
  problems: string[];
}

export class Program {
  private readonly runtime: RendererRuntime;
  private readonly parser;
  private text = '';
  private problems: string[] = [];
  private view: ReturnType<RendererRuntime['render']>['view'] | null = null;
  private rendering = false;

  constructor(private readonly options: ProgramOptions) {
    this.parser = createParser(options.library.toJSONSchema(), options.root);
    this.runtime = createRendererRuntime({
      library: options.library,
      callbacks: () => ({
        onAction: (event) => {
          if (event.type === 'continue_conversation') options.onAssistant?.(event.humanFriendlyMessage);
        },
        onError: () => {},
      }),
    });
  }

  get source(): string {
    return this.text;
  }

  /** Takes a program in place of the one before. Throws a `ProgramError`, and then nothing changed. */
  load(source: string): Rendered {
    const next = unfence(source);
    inspectProgram(next);
    const parsed = this.parser.parse(next);
    if (parsed.root?.typeName !== this.options.root) {
      const why = parsed.meta.errors.map((e) => e.message).join('; ');
      throw new ProgramError(`nothing to show: there is no \`root = ${this.options.root}(...)\`${why ? ` (${why})` : ''}`);
    }
    this.text = next;
    this.problems = [
      ...parsed.meta.errors.map((e) => `${e.statementId ?? e.component}: ${e.message}`),
      ...[...new Set(parsed.meta.unresolved)].map((name) => `"${name}" is used but never defined`),
      ...parsed.meta.orphaned.filter((name) => !name.startsWith('$')).map((name) => `"${name}" is defined but not used, so it is not shown`),
    ].slice(0, MAX_PROBLEMS);
    this.runtime.render(this.text, false);
    this.runtime.mount();
    this.runtime.commit();
    return this.evaluate();
  }

  /** Replaces statements by name, adds new ones and drops what nothing refers to any more. */
  patch(code: string): Rendered {
    return this.load(mergeStatements(this.text, unfence(code)));
  }

  /** What it draws now, with the state as it is. */
  evaluate(): Rendered {
    this.rendering = true;
    try {
      const out = this.runtime.render(this.text, false);
      this.runtime.commit();
      this.view = out.view;
      return { root: out.tree.root, problems: this.problems };
    } finally {
      this.rendering = false;
    }
  }

  /** The value of a prop: a `$variable`'s where it is bound to one. */
  read(prop: unknown): unknown {
    return isReactiveAssign(prop) ? this.view?.store.get(prop.target) : prop;
  }

  /** Sets the `$variable` a prop is bound to. False when it is bound to none. */
  write(prop: unknown, value: boolean | number | string): boolean {
    if (!isReactiveAssign(prop) || !this.view) return false;
    this.view.store.set(prop.target, value);
    this.changed();
    return true;
  }

  /** An `EventButton` was pressed. */
  emit(name: string, data: unknown): void {
    this.options.onEvent?.(name, data);
  }

  /** A button was pressed: runs its steps. With none, the agent is sent the button's label. */
  press(label: string, action: unknown): void {
    const plan = action as Partial<ActionPlan> | null | undefined;
    const steps = Array.isArray(plan?.steps) ? plan.steps.filter((s) => STEPS.has(s.type)) : null;
    void this.view?.triggerAction(label, undefined, steps ? { steps } : undefined).then(() => this.changed());
  }

  private changed(): void {
    if (this.rendering) return;
    const store = this.view?.store;
    // Pressing `@Set($a, $a + $a)` again and again would double it each time.
    for (const [key, value] of Object.entries(store?.getSnapshot() ?? {})) {
      if (typeof value === 'string' && value.length > MAX_STATE_CHARS) store!.set(key, value.slice(0, MAX_STATE_CHARS));
      else if (typeof value === 'object' && value !== null && JSON.stringify(value).length > MAX_STATE_CHARS) store!.set(key, null);
    }
    this.options.onChange?.();
  }

  dispose(): void {
    this.runtime.unmount();
  }
}
