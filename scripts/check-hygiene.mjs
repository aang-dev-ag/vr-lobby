#!/usr/bin/env node
/**
 * Zero-dependency repository hygiene and integrity checker.
 *
 *   node scripts/check-hygiene.mjs              # scan tracked files + web/tsconfig.json
 *   node scripts/check-hygiene.mjs --self-test  # verify every detector catches synthetic violations
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { runMinimalBridgeScan } from './check-minimal-bridge.mjs';
import { runBridgeScan } from './check-rust-bridge.mjs';

export const REQUIRED_TSCONFIG_FLAGS = [
  'strict',
  'noUnusedLocals',
  'noUnusedParameters',
  'noFallthroughCasesInSwitch',
  'noUncheckedSideEffectImports',
  'noImplicitReturns',
  'verbatimModuleSyntax',
  'exactOptionalPropertyTypes',
];

const CODE_FILE_RE = /^web\/src\/.*\.(ts|tsx|js|mjs|cjs)$/;
const TEST_FILE_RE = /\.test\./;
const VENDOR_SKIP_RE = /^sidecars\/[^/]+\/vendor\//;

const SUPPRESSION_RE = /@ts-(?:ignore|expect-error|nocheck)|(?:eslint|oxlint)-disable|biome-ignore/;
const TEST_SKIP_RE = /\b(?:describe|it|test)\.(?:only|skip)\(/;

const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN (?:RSA |OPENSSH |EC |ED25519 |DSA )?PRIVATE KEY-----/],
  ['gh-token', /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}\b/],
  ['openai-key', /\bsk-proj-[A-Za-z0-9_-]{20,}\b/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['slack-token', /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/],
  ['tailcat-invite', /(?:#invite=|\b)tc[A-Za-z0-9+/_-]{28,}\b/],
  [
    'ts-net',
    /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?!tail1234\.|tail12345\.|yak-bebop\.|example\.)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ts\.net\b/i,
  ],
];

const HINT_TSCONFIG = 'Do not weaken web/tsconfig.json strictness; fix the underlying type error instead.';
const HINT_SUPPRESSION = 'Fix the underlying issue instead of suppressing compiler/lint checks or skipping tests.';
const HINT_SECRET =
  'This repository may be public (agents/memory/README.md): remove keys, tokens, live invite links, and personal hostnames.';

/**
 * Checks that all required strict compiler flags remain `true`.
 * @param {unknown} parsedTsconfig
 * @param {string} [file]
 */
export function checkTsconfig(parsedTsconfig, file = 'web/tsconfig.json') {
  const findings = [];
  const opts =
    parsedTsconfig && typeof parsedTsconfig === 'object' && 'compilerOptions' in parsedTsconfig
      ? parsedTsconfig.compilerOptions
      : null;
  if (!opts || typeof opts !== 'object') {
    findings.push({
      kind: 'tsconfig',
      file,
      line: 1,
      detail: 'missing compilerOptions object',
      hint: HINT_TSCONFIG,
    });
    return findings;
  }
  for (const flag of REQUIRED_TSCONFIG_FLAGS) {
    if (opts[flag] !== true) {
      findings.push({
        kind: 'tsconfig',
        file,
        line: 1,
        detail: `compilerOptions.${flag} must be true (found ${JSON.stringify(opts[flag])})`,
        hint: HINT_TSCONFIG,
      });
    }
  }
  return findings;
}

/**
 * Checks a single file's text for suppressions, skipped/focused tests, and secret/privacy leaks.
 * @param {string} file
 * @param {string} text
 */
export function scanFileText(file, text) {
  if (VENDOR_SKIP_RE.test(file)) return [];
  const findings = [];
  const lines = text.split(/\r?\n/);
  const isCode = CODE_FILE_RE.test(file);
  const isTest = TEST_FILE_RE.test(file);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isCode) {
      if (SUPPRESSION_RE.test(line)) {
        findings.push({
          kind: 'suppression',
          file,
          line: i + 1,
          detail: line.trim().slice(0, 120),
          hint: HINT_SUPPRESSION,
        });
      }
      if (isTest && TEST_SKIP_RE.test(line)) {
        findings.push({
          kind: 'test-skip',
          file,
          line: i + 1,
          detail: line.trim().slice(0, 120),
          hint: HINT_SUPPRESSION,
        });
      }
    }
    for (const [name, re] of SECRET_PATTERNS) {
      if (re.test(line)) {
        findings.push({
          kind: `secret:${name}`,
          file,
          line: i + 1,
          detail: `matched ${name} pattern`,
          hint: HINT_SECRET,
        });
      }
    }
  }
  return findings;
}

export function runSelfTest() {
  const cleanTsconfig = {
    compilerOptions: Object.fromEntries(REQUIRED_TSCONFIG_FLAGS.map((f) => [f, true])),
  };
  assert.equal(checkTsconfig(cleanTsconfig).length, 0, 'clean tsconfig should pass');

  const weakTsconfig = {
    compilerOptions: { ...cleanTsconfig.compilerOptions, exactOptionalPropertyTypes: false },
  };
  assert.equal(checkTsconfig(weakTsconfig).length, 1, 'weakened tsconfig must be flagged');
  assert.equal(checkTsconfig({}).length, 1, 'missing compilerOptions must be flagged');

  // Construct synthetic violations dynamically so this script never triggers its own scan.
  const cases = [
    ['suppression', 'web/src/a.ts', '// ' + '@ts-' + 'ignore'],
    ['suppression', 'web/src/b.js', '// ' + 'eslint-' + 'disable-next-line'],
    ['test-skip', 'web/src/a.test.ts', 'it.' + 'skip("x", () => {});'],
    ['test-skip', 'web/src/b.test.ts', 'test.' + 'only("x", () => {});'],
    ['secret:private-key', 'docs/a.md', '-----BEGIN ' + 'PRIVATE KEY-----'],
    ['secret:gh-token', 'docs/a.md', 'ghp_' + 'a'.repeat(36)],
    ['secret:anthropic-key', 'docs/a.md', 'sk-ant-' + 'a'.repeat(24)],
    ['secret:openai-key', 'docs/a.md', 'sk-proj-' + 'a'.repeat(24)],
    ['secret:aws-key', 'docs/a.md', 'AKIA' + '0123456789ABCDEF'],
    ['secret:slack-token', 'docs/a.md', 'xoxb-' + '123456789012'],
    ['secret:tailcat-invite', 'docs/a.md', '#invite=' + 'tc' + 'A'.repeat(32)],
    ['secret:ts-net', 'docs/a.md', 'box.' + 'realnet' + '.ts.net'],
  ];
  for (const [expectedKind, file, sample] of cases) {
    const found = scanFileText(file, sample);
    assert.ok(
      found.some((f) => f.kind === expectedKind),
      `expected ${expectedKind} for ${file}`,
    );
  }

  // Clean inputs and documented placeholders must pass.
  assert.equal(scanFileText('web/src/clean.ts', 'export const ok = true;\n').length, 0);
  assert.equal(scanFileText('docs/a.md', 'See #invite=' + 'tc... or ' + 'tc1').length, 0);
  assert.equal(scanFileText('frame/crates/rules/tests/bridge_tests.rs', 'frame.' + 'tail1234.ts.net').length, 0);
  assert.equal(scanFileText('sidecars/moonlight/vendor/x.rs', '-----BEGIN ' + 'PRIVATE KEY-----').length, 0);

  console.log('check-hygiene self-test passed');
}

function runScan() {
  const findings = [];
  const tsconfigPath = 'web/tsconfig.json';
  try {
    const parsed = JSON.parse(readFileSync(tsconfigPath, 'utf8'));
    findings.push(...checkTsconfig(parsed, tsconfigPath));
  } catch (err) {
    findings.push({
      kind: 'tsconfig',
      file: tsconfigPath,
      line: 1,
      detail: `could not read or parse JSON: ${err instanceof Error ? err.message : String(err)}`,
      hint: HINT_TSCONFIG,
    });
  }

  const out = execFileSync('git', ['ls-files', '-z'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  const files = out.toString('utf8').split('\0').filter(Boolean);
  for (const file of files) {
    if (VENDOR_SKIP_RE.test(file)) continue;
    let buf;
    try {
      buf = readFileSync(file);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    findings.push(...scanFileText(file, buf.toString('utf8')));
  }

  let bridgeNote = '';
  if (existsSync('bridge/Cargo.toml')) {
    const bridgeResult = runBridgeScan({ rootDir: '.', useCargo: false });
    findings.push(...bridgeResult.findings);
    bridgeNote = `, bridge: ${bridgeResult.fileCount} .rs files`;
  }

  if (existsSync('minimal-bridge/Cargo.toml')) {
    const minimalResult = runMinimalBridgeScan({ rootDir: '.', useCargo: false });
    findings.push(...minimalResult.findings);
    bridgeNote += `, minimal-bridge: ${minimalResult.fileCount} .rs files`;
  }

  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`${f.file}:${f.line} [${f.kind}] ${f.detail}`);
      console.error(`  Fix: ${f.hint}`);
    }
    console.error(`\nFound ${findings.length} hygiene issue(s).`);
    process.exit(1);
  }
  console.log(`check-hygiene passed (${files.length} tracked files scanned${bridgeNote})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--self-test')) {
    runSelfTest();
  } else {
    runScan();
  }
}
