import type { Library } from '@openuidev/lang-core';

/**
 * A short reference of one library for an agent: what the language looks like, every component with its
 * arguments in order, the rules and examples. Made from the library itself, so it cannot fall behind it.
 */
export function promptFor(library: Library, intro: string, rules: readonly string[], examples: readonly string[]): string {
  const components = Object.values(library.toSpec().components).map((c) => `- ${c.signature}${c.description ? ` : ${c.description}` : ''}`);
  return [
    intro,
    '## Syntax\nOne statement to a line: `name = Component(arguments)`, a string in double quotes, a number, true/false, or `[a, b]`. ' +
      'Arguments are by position, not by name; those marked ? may be left off the end. A name may be used before the line that defines it. ' +
      'What `root` does not reach is not shown.',
    `## Components\n${components.join('\n')}`,
    `## Rules\n${rules.map((r) => `- ${r}`).join('\n')}`,
    `## Examples\n${examples.map((e) => `\`\`\`\n${e}\n\`\`\``).join('\n\n')}`,
  ].join('\n\n');
}
