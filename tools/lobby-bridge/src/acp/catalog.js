import { readFileSync } from 'node:fs';
import { splitCommandLine } from './argv.js';
import { cleanLine } from './text.js';

/**
 * The agents the bridge knows how to start, from `agents.json`. It is a list of conveniences, not
 * of what is allowed: any launch command can be given in its place.
 *
 * @typedef {object} CatalogAgent
 * @property {string} name  What `--acp-agent` takes: lower case, no blanks.
 * @property {string} label  For people.
 * @property {string} launchCommand  Split by the bridge and started without a shell.
 * @property {string} installHint  What to do when it is missing or not signed in.
 * @property {boolean} [verified]  False: the command is the commonly published one, not one the design names. No entry has been run from here yet (2026-12-27).
 *
 * @typedef {object} ResolvedAgent
 * @property {string} name  The catalog name, or the program's name for a command.
 * @property {string} label
 * @property {string} command
 * @property {string} [installHint]
 * @property {boolean} catalog  Whether it came from the catalog.
 */

const CATALOG_URL = new URL('../../agents.json', import.meta.url);

/**
 * @param {string | URL} [file]
 * @returns {CatalogAgent[]}  Entries that are not usable are left out.
 */
export function loadCatalog(file = CATALOG_URL) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const list = data && typeof data === 'object' && Array.isArray(data.agents) ? data.agents : [];
  /** @type {CatalogAgent[]} */
  const agents = [];
  for (const a of list) {
    if (!a || typeof a !== 'object' || typeof a.name !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(a.name)) continue;
    if (typeof a.launchCommand !== 'string') continue;
    try {
      splitCommandLine(a.launchCommand);
    } catch {
      continue;
    }
    if (agents.some((x) => x.name === a.name)) continue;
    agents.push({
      name: a.name,
      label: cleanLine(a.label, 60) || a.name,
      launchCommand: a.launchCommand,
      installHint: cleanLine(a.installHint, 240),
      ...(a.verified === false ? { verified: false } : {}),
    });
  }
  return agents;
}

/**
 * What `--acp-agent` means: a name from the catalog, or a launch command of one's own.
 * @param {string} value
 * @param {CatalogAgent[]} [catalog]
 * @returns {ResolvedAgent}
 * @throws {Error}  When it is neither; the message lists the names.
 */
export function resolveAgent(value, catalog = loadCatalog()) {
  const wanted = typeof value === 'string' ? value.trim() : '';
  const known = catalog.find((a) => a.name === wanted.toLowerCase());
  if (known) {
    return { name: known.name, label: known.label, command: known.launchCommand, ...(known.installHint ? { installHint: known.installHint } : {}), catalog: true };
  }
  const names = catalog.map((a) => a.name).join(', ');
  let argv;
  try {
    argv = splitCommandLine(wanted);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)} Give a launch command, or one of: ${names}.`);
  }
  const program = argv[0].split(/[\\/]/).pop() ?? argv[0];
  const label = cleanLine(program.replace(/\.(exe|cmd|bat|js|mjs)$/i, ''), 60) || 'agent';
  return { name: label.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 32) || 'agent', label, command: wanted, catalog: false };
}
