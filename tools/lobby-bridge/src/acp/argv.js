/**
 * Splits a launch command line into its program and arguments, so that it can be started without a
 * shell. Nothing is expanded: no variables, no globs, no `~`.
 *
 * - Blanks separate arguments.
 * - '…' takes everything as it is.
 * - "…" takes everything as it is, except that `\"` is a quote and `\\` a backslash.
 * - Outside quotes a backslash escapes a blank, a quote or a backslash. Before anything else it is
 *   an ordinary character, so that `C:\Tools\agent.exe` stays whole.
 *
 * @param {string} line
 * @returns {string[]}  At least the program.
 */
export function splitCommandLine(line) {
  if (typeof line !== 'string') throw new Error('The launch command has to be text.');
  /** @type {string[]} */
  const argv = [];
  let word = '';
  let inWord = false;
  /** @type {'"' | "'" | null} */
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '\\' && (next === '"' || next === '\\')) word += line[++i];
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === '\\' && next !== undefined && /[\s"'\\]/.test(next)) {
      word += line[++i];
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) argv.push(word);
      word = '';
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (quote) throw new Error(`The launch command has a ${quote} that is never closed.`);
  if (inWord) argv.push(word);
  if (argv.length === 0 || argv[0] === '') throw new Error('The launch command is empty.');
  return argv;
}
