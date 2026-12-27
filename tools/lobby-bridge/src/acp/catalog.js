import { readFileSync } from 'node:fs';
import { splitCommandLine } from './argv.js';
import { nameOfCommand } from './naming.js';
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
 * @property {string} [verified]  The day the command was last started from here and answered `initialize`. No more than that: whether it works for an account was not tried.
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
      ...(typeof a.verified === 'string' && /^\d{4}-\d\d-\d\d$/.test(a.verified) ? { verified: a.verified } : {}),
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
  const label = nameOfCommand(argv);
  return { name: label.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 32) || 'agent', label, command: wanted, catalog: false };
}
