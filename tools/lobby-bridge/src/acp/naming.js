import { MAX_AGENT_NAME_CHARS } from '../protocol.js';
import { cleanLine } from './text.js';

/**
 * What the player calls the hosted agent, when neither they nor the catalog say.
 */

/** Programs that run another one: their own name says nothing about the agent. */
const LAUNCHER = /^(node|nodejs|npx|npm|pnpm|pnpx|yarn|bun|bunx|deno|tsx|ts-node|py|pythonw?[\d.]*|uv|uvx|pipx|ruby|perl|php|java|dotnet|bash|sh|zsh|cmd|powershell|pwsh|env)$/i;
/** `npm exec x`, `uv tool run x`, `deno run x`. */
const SUBCOMMANDS = ['exec', 'x', 'dlx', 'run', 'tool'];

/** The last part of a path or package name, without ending or version. @param {string} text */
const shortName = (text) => (text.split(/[\\/]/).filter(Boolean).pop() ?? '').replace(/(?!^)@.*$/, '').replace(/\.(exe|com|cmd|bat|[cm]?[jt]s|py|rb|sh|ps1|jar)$/i, '');

/** @param {string[] | null} argv  The launch command. @returns {string} */
export function nameOfCommand(argv) {
  if (!argv) return 'Agent';
  let name = shortName(argv[0]);
  if (LAUNCHER.test(name)) {
    let words = argv.slice(1).filter((a) => a && !a.startsWith('-'));
    while (words.length > 1 && SUBCOMMANDS.includes(words[0])) words = words.slice(1);
    name = shortName(words[0] ?? '');
  }
  return cleanLine(name, MAX_AGENT_NAME_CHARS) || 'Agent';
}

/** How the agent introduced itself in its `initialize` response. @param {unknown} info  `agentInfo`: anything. @returns {string}  '' when it did not. */
export function nameOfAgent(info) {
  if (typeof info !== 'object' || info === null) return '';
  const { title, name } = /** @type {Record<string, unknown>} */ (info);
  // `name` is often that of the package: `@scope/claude-agent-acp`.
  return cleanLine(title, MAX_AGENT_NAME_CHARS) || cleanLine(typeof name === 'string' ? name.replace(/^@[^/]+\//, '') : '', MAX_AGENT_NAME_CHARS);
}
