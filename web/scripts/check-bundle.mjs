#!/usr/bin/env node
/**
 * Post-build Vite output and chunk-split guard for web/dist/.
 *
 *   node scripts/check-bundle.mjs
 *   node scripts/check-bundle.mjs --require-tailcat
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const DIST_DIR = 'dist';
const ASSETS_DIR = join(DIST_DIR, 'assets');
const PERF_BUDGETS = JSON.parse(readFileSync(new URL('../perf-budgets.json', import.meta.url), 'utf8'));
const INDEX_GZIP_BUDGET_BYTES = PERF_BUDGETS.bundle.indexGzipBytesMax;
const requireTailcat = process.argv.includes('--require-tailcat');

const errors = [];

function checkFile(relPath) {
  const full = join(DIST_DIR, relPath);
  if (!existsSync(full) || statSync(full).size === 0) {
    errors.push(`Missing or empty build output: web/${full}`);
    return null;
  }
  return full;
}

checkFile('index.html');
const versionPath = checkFile('version.json');
if (versionPath) {
  try {
    const parsed = JSON.parse(readFileSync(versionPath, 'utf8'));
    if (typeof parsed?.buildId !== 'string' || parsed.buildId.length === 0) {
      errors.push('web/dist/version.json must contain a non-empty string buildId');
    }
  } catch (err) {
    errors.push(`web/dist/version.json is invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}
checkFile('desktop-agent.ps1');
checkFile('vr-lobby-helper-setup.cmd');

if (requireTailcat) {
  checkFile('tailcat/tailcat.js');
  checkFile('tailcat/main.wasm');
  checkFile('tailcat/main.wasm.gz');
}

if (!existsSync(ASSETS_DIR)) {
  errors.push('Missing web/dist/assets/ directory');
} else {
  const assets = readdirSync(ASSETS_DIR);
  const findChunk = (prefix, hint) => {
    const match = assets.find((name) => name.startsWith(prefix) && name.endsWith('.js'));
    if (!match) errors.push(`Missing expected chunk "${prefix}*.js" in web/dist/assets/. ${hint}`);
    return match ? join(ASSETS_DIR, match) : null;
  };

  findChunk('modelLoader-', 'Keep GLTFLoader dynamically imported inside web/src/world/assets/modelLoader.ts.');
  findChunk('rapier-', 'Keep @dimforge/rapier3d-compat dynamically imported so WASM stays out of the main bundle.');
  findChunk('three-', 'Keep the Three.js codeSplitting group in web/vite.config.ts for cache-stable live updates.');
  const indexChunk = findChunk('index-', 'Check Vite entry configuration in web/vite.config.ts.');

  if (indexChunk) {
    const raw = readFileSync(indexChunk);
    const gzBytes = gzipSync(raw).byteLength;
    const kb = (n) => `${(n / 1024).toFixed(1)} KiB`;
    if (gzBytes > INDEX_GZIP_BUDGET_BYTES) {
      errors.push(
        `Main entry chunk ${indexChunk} is ${kb(gzBytes)} gzipped, exceeding budget ${kb(INDEX_GZIP_BUDGET_BYTES)}. ` +
          'Move optional features behind dynamic import() or inspect web/vite.config.ts codeSplitting.',
      );
    } else {
      console.log(`check-bundle: ${indexChunk} is ${kb(gzBytes)} gzipped (budget ${kb(INDEX_GZIP_BUDGET_BYTES)})`);
    }
  }
}

if (errors.length > 0) {
  for (const err of errors) console.error(`ERROR: ${err}`);
  process.exit(1);
}
console.log('check-bundle passed');
