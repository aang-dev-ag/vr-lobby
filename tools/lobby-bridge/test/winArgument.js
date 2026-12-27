/**
 * The helper starts the bridge through one command line, as Windows has it, so each argument has to be quoted
 * for Node to read it back unchanged. This is a copy of ConvertTo-WinArgument in
 * tools/desktop-agent/desktop-agent.ps1, which cannot be run here: keep the two in step. Used by tests only.
 * @param {string} value
 */
export function winArgument(value) {
  if (value !== '' && !/[\s"]/.test(value)) return value;
  // Backslashes only count in front of a quote: there each is doubled, and the quote gets one of its own.
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/** Reads arguments as CommandLineToArgvW does (those after the program). @param {string} line */
export function readCommandLine(line) {
  /** @type {string[]} */
  const args = [];
  let i = 0;
  for (;;) {
    while (line[i] === ' ' || line[i] === '\t') i++;
    if (i >= line.length) return args;
    let arg = '';
    let quoted = false;
    for (; i < line.length && (quoted || (line[i] !== ' ' && line[i] !== '\t')); ) {
      let slashes = 0;
      while (line[i] === '\\') {
        slashes++;
        i++;
      }
      if (line[i] !== '"') {
        arg += '\\'.repeat(slashes);
        if (slashes === 0) arg += line[i++];
        continue;
      }
      arg += '\\'.repeat(slashes >> 1);
      if (slashes % 2) arg += '"';
      else quoted = !quoted;
      i++;
    }
    args.push(arg);
  }
}
