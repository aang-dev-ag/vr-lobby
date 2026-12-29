#!/usr/bin/env node
// Carries out the steps of one or more example files: node examples/run-example.js ../../protocol/examples/01-ball.json
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { api, upload, wait } from './client.js';

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('Usage: node examples/run-example.js <example.json> [more.json …]');
  process.exit(2);
}
try {
  for (const file of files) {
    const { title, steps } = JSON.parse(readFileSync(file, 'utf8'));
    console.log(title);
    for (const { op, args, wait_s = 0 } of steps) {
      await wait(wait_s);
      // `file` is relative to the example.
      if (op === 'asset_put') await upload(join(dirname(file), args.file));
      else await api(op, args);
      console.log(`  ${op} ${args.file ?? args.spec?.id ?? args.id ?? args.physics?.engine ?? args.name ?? ''}`);
    }
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
