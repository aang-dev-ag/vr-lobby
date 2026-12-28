#!/usr/bin/env node
/**
 * Verifies every dependency-cruiser boundary rule matches at least one real file
 * (anti-dead-rule guard), then runs dependency-cruiser on `src/`.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';

const require = createRequire(import.meta.url);
const config = require('../.dependency-cruiser.cjs');

/** @param {string} dir @param {string[]} out */
function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (/\.(?:ts|tsx|js|jsx|mts|mjs|cts|cjs)$/.test(entry.name)) {
      out.push(relative(process.cwd(), full).replace(/\\/g, '/'));
    }
  }
  return out;
}

/** @param {string} value @param {string | string[] | undefined} pattern */
function matches(value, pattern) {
  if (!pattern) return false;
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  return patterns.some((p) => new RegExp(p).test(value));
}

const files = collectFiles('src');
const deadRules = [];
for (const rule of config.forbidden ?? []) {
  const from = rule.from ?? {};
  const matched = files.filter((f) => {
    const included = from.path ? matches(f, from.path) : true;
    const excluded = from.pathNot ? matches(f, from.pathNot) : false;
    return included && !excluded;
  });
  if (matched.length === 0) deadRules.push(rule.name);
}

if (deadRules.length > 0) {
  console.error(
    `Dead dependency-cruiser rule(s) matched zero files: ${deadRules.join(', ')}.\n` +
      'Fix the rule path regex in web/.dependency-cruiser.cjs or remove the obsolete rule.',
  );
  process.exit(1);
}

const bin = join(process.cwd(), 'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs');
const result = spawnSync(process.execPath, [bin, 'src', '--config', '.dependency-cruiser.cjs'], {
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
