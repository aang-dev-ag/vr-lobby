#!/usr/bin/env node
/**
 * Plays through the room in an emulated headset with a virtual player (vr/player.js), whose hands shake, and measures
 * what can be measured without a person: whether things are hit, hidden, legible and kept, and how long a step takes.
 *
 *   pnpm build
 *   node scripts/check-vr.mjs                     every scenario, in software rendering (two to three minutes)
 *   node scripts/check-vr.mjs editor portal       only these (vr/scenarios.mjs has them)
 *   node scripts/check-vr.mjs --gpu               with this computer's graphics card, for times that mean something
 *   node scripts/check-vr.mjs --json              the results as JSON
 *   --tries 20                                    how often each kind of hand tries each thing
 *
 * Playwright as for check-rooms.mjs (PLAYWRIGHT, CHROME). Exit codes: 0 = all held, 1 = something did not, 2 = it
 * could not run. What it cannot say: how anything feels, what a lens does to small letters, and how a real wrist is
 * held; `estimate` marks what rests on the model of a hand, `here` what only holds for the computer it ran on.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { findPlaywright, openLab } from './vr/lab.mjs';
import { SCENARIOS } from './vr/scenarios.mjs';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { gpu: { type: 'boolean' }, json: { type: 'boolean' }, tries: { type: 'string', default: '20' } } });
const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const stop = (why) => {
  console.error(why);
  process.exit(2);
};
const unknown = positionals.filter((name) => !(name in SCENARIOS));
if (unknown.length > 0) stop(`No scenario "${unknown[0]}". There are: ${Object.keys(SCENARIOS).join(', ')}`);
if (!existsSync(join(root, 'index.html'))) stop('Missing web/dist/: run "pnpm build" first.');
const chromium = findPlaywright();
if (!chromium) stop('Playwright was not found. Set PLAYWRIGHT to the path of an installed "playwright" package.');

const KINDS = { same: 'the same everywhere', estimate: 'an estimate', here: values.gpu ? 'on this computer' : 'software rendering, not a real PC' };
const names = positionals.length > 0 ? positionals : Object.keys(SCENARIOS);
const results = {};
let failed = 0;

/** Plays one scenario in a browser of its own, and prints it when it is over. */
async function play(name) {
  const { title, run } = SCENARIOS[name];
  const lines = [`\n${title}`];
  const result = { expectations: [], measures: [] };
  const expect = (what, ok, detail) => {
    result.expectations.push({ what, ok, detail });
    if (!ok) failed++;
    lines.push(`  ${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail ? ` (${detail})` : ''}`);
  };
  const measure = (what, value, kind) => {
    result.measures.push({ what, value, kind });
    lines.push(`       ${what}: ${value} [${KINDS[kind]}]`);
  };
  const lab = await openLab(chromium, { root, gpu: values.gpu === true, size: values.gpu ? 1600 : 640 });
  try {
    await run(lab, { expect, measure, tries: Math.max(1, Number(values.tries) || 20) });
  } catch (err) {
    expect('the scenario ran to its end', false, err?.stack ?? String(err));
  } finally {
    await lab.close();
  }
  if (lab.errors.length > 0) expect('the page threw no error', false, lab.errors.join('\n'));
  results[name] = result;
  if (!values.json) console.log(lines.join('\n'));
}

// What measures time has the computer to itself. With a graphics card there are windows, and one is in front at a time.
const alone = (name) => values.gpu || SCENARIOS[name].timed;
await Promise.all(names.filter((name) => !alone(name)).map(play));
for (const name of names.filter(alone)) await play(name);

if (values.json) console.log(JSON.stringify({ gpu: values.gpu === true, failed, results }, null, 2));
else console.log(failed > 0 ? `\n${failed} thing(s) did not hold.` : '\nEverything held.');
process.exitCode = failed > 0 ? 1 : 0;
