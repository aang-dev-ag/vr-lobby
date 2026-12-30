#!/usr/bin/env node
/**
 * Zero-dependency guardrail sensor of Minimal Bridge (docs/MINIMAL-BRIDGE-PLAN.md): stricter than
 * check-rust-bridge.mjs, with no ratchets and no overrides. It keeps the forwarder from growing
 * back into an application server.
 *
 *   node scripts/check-minimal-bridge.mjs              # scans ./minimal-bridge (skips if absent)
 *   node scripts/check-minimal-bridge.mjs --dir <root> # scans <root>/minimal-bridge
 *   node scripts/check-minimal-bridge.mjs --cargo      # also checks the graph of `cargo metadata`
 *   node scripts/check-minimal-bridge.mjs --self-test  # verifies all detectors with synthetic cases
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FILE_LENGTH_RULE } from './file-length-rule.mjs';

export const MAX_CODE_LINES = 500;
export const ALLOW_COUNT_RATCHET = 0;
/** Of all of crates/vr-lobby-minimal-bridge/src/ together. */
export const MAX_BRIDGE_SRC_CODE_LINES = 7750;

export const FORBIDDEN_CRATES = [
  'openssl-sys',
  'native-tls',
  'chrono',
  'directories',
  'rhai',
  'tray-icon',
  'muda',
  'mdns-sd',
  'self_update',
  'toml_edit',
  'agent-client-protocol',
  'agent-client-protocol-http',
  'jsonschema',
  'yamux',
  'rmcp',
];

const PROTO_CRATE = 'vr-lobby-minimal-bridge-proto';
const BRIDGE_CRATE = 'vr-lobby-minimal-bridge';
/** The proto crate is a leaf: these and nothing else. */
const PROTO_ALLOWED_DEPS = ['serde', 'serde_json', 'schemars', 'ts-rs'];
const PROTO_LIB = 'minimal-bridge/crates/minimal-bridge-proto/src/lib.rs';
const BRIDGE_SRC = 'minimal-bridge/crates/vr-lobby-minimal-bridge/src/';

const HINT_ALLOW = 'No #[allow(...)] here: fix the lint, or use #[expect(lint, reason = "...")] where it cannot be fixed.';
const HINT_HYGIENE = 'Remove skipped tests (#[ignore]), debug and placeholder macros, and non-test .unwrap() calls.';
const HINT_UNSAFE = 'Keep the proto crate free of unsafe code, and precede every production unsafe block with a SAFETY: comment.';
const HINT_SCOPE =
  'Minimal Bridge only forwards what a browser cannot do (docs/MINIMAL-BRIDGE-PLAN.md): product logic, data and assets belong in web/src/minimalBridge/.';
const HINT_CONFIG = 'Do not weaken minimal-bridge/Cargo.toml or deny.toml; fix the underlying lint, license or dependency issue.';

const IGNORE_ATTR_RE = /#\[\s*ignore\b|#\[\s*cfg_attr\([^\]]*\bignore\b/;
const ALLOW_ATTR_RE = /#!?\s*\[\s*(?:cfg_attr\([^\]]*\b)?allow\s*\(/;
const DEBUG_MACRO_RE = /\b(?:todo|unimplemented|dbg)!\s*[([{]/;
const UNWRAP_RE = /\.unwrap\(\)/;
const UNSAFE_BLOCK_RE = /\bunsafe\s*(?:\{|impl\b)/;
const FORBID_UNSAFE_RE = /^#!\[forbid\(unsafe_code\)\]/m;

const finding = (kind, file, line, detail, hint) => ({ kind, file, line, detail, hint });

/** @param {string} relPath @param {string} text */
export function checkRustFile(relPath, text) {
  const norm = relPath.replace(/\\/g, '/');
  const lines = text.split(/\r?\n/);
  const findings = [];
  let allowCount = 0;
  let codeLines = 0;
  const isTestFile = /\/tests\/|_test\.rs$/.test(norm);
  let inCfgTest = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const isComment = trimmed.startsWith('//');
    if (trimmed.length === 0 || isComment) continue;
    codeLines++;
    if (trimmed.includes('#[cfg(test)]')) inCfgTest = true;
    const found = (kind, hint) => findings.push(finding(kind, norm, i + 1, trimmed.slice(0, 120), hint));

    if (IGNORE_ATTR_RE.test(trimmed)) found('rust-ignore', HINT_HYGIENE);
    if (ALLOW_ATTR_RE.test(trimmed)) {
      allowCount++;
      found('rust-allow', HINT_ALLOW);
    }
    if (DEBUG_MACRO_RE.test(trimmed)) found('rust-macro', HINT_HYGIENE);
    if (!isTestFile && !inCfgTest && UNWRAP_RE.test(trimmed)) found('rust-unwrap', HINT_HYGIENE);
    if (!isTestFile && !inCfgTest && UNSAFE_BLOCK_RE.test(trimmed)) {
      // The comment block right above, or a comment on the same line.
      let at = i - 1;
      let above = '';
      while (at >= 0 && lines[at].trim().startsWith('//')) above += lines[at--];
      if (!above.includes('SAFETY:') && !trimmed.includes('SAFETY:')) found('rust-unsafe-undocumented', HINT_UNSAFE);
    }
  }

  if (norm === PROTO_LIB && !FORBID_UNSAFE_RE.test(text)) {
    findings.push(finding('rust-forbid-unsafe', norm, 1, '#![forbid(unsafe_code)] is missing', HINT_UNSAFE));
  }
  if (codeLines > MAX_CODE_LINES) {
    findings.push(
      finding(
        'rust-max-lines',
        norm,
        lines.length,
        `${codeLines} non-blank/non-comment lines exceeds limit ${MAX_CODE_LINES}`,
        FILE_LENGTH_RULE,
      ),
    );
  }

  return { findings, allowCount, codeLines };
}

/** TOML sections as arrays of their lines, without comments. @param {string} text */
function parseTomlSections(text) {
  /** @type {Record<string, string[]>} */
  const sections = { '': [] };
  let current = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    const header = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (header) {
      current = header[1].trim();
      sections[current] ??= [];
      continue;
    }
    sections[current].push(line);
  }
  return sections;
}

/** @param {string} cargoTomlText @param {string} denyTomlText */
export function checkConfigs(cargoTomlText, denyTomlText) {
  const findings = [];
  const cargo = parseTomlSections(cargoTomlText);
  const need = (file, sectionLines, re, detail) => {
    if (!re.test((sectionLines ?? []).join('\n'))) {
      findings.push(finding(file.endsWith('deny.toml') ? 'config-deny' : 'config-cargo', file, 1, detail, HINT_CONFIG));
    }
  };
  const cargoFile = 'minimal-bridge/Cargo.toml';
  need(cargoFile, cargo['workspace.package'], /^edition\s*=\s*"2024"$/m, 'workspace.package.edition must be "2024"');
  need(cargoFile, cargo['workspace.package'], /^license\s*=\s*"MIT"$/m, 'workspace.package.license must be "MIT"');
  need(
    cargoFile,
    cargo['workspace.lints.rust'],
    /^unsafe_op_in_unsafe_fn\s*=\s*"deny"$/m,
    'workspace.lints.rust.unsafe_op_in_unsafe_fn must be "deny"',
  );
  for (const lint of ['unwrap_used', 'todo', 'unimplemented', 'dbg_macro', 'undocumented_unsafe_blocks']) {
    need(
      cargoFile,
      cargo['workspace.lints.clippy'],
      new RegExp(`^${lint}\\s*=\\s*"deny"$`, 'm'),
      `workspace.lints.clippy.${lint} must be "deny"`,
    );
  }

  const deny = parseTomlSections(denyTomlText);
  const denyFile = 'minimal-bridge/deny.toml';
  for (const crate of FORBIDDEN_CRATES) {
    need(denyFile, deny.bans, new RegExp(`crate\\s*=\\s*"${crate}"\\s*\\}`), `[bans] must deny "${crate}"`);
  }
  const bans = (deny.bans ?? []).join('\n');
  if (/\b(?:wrappers|skip|skip-tree|features)\b/.test(bans)) {
    findings.push(finding('config-deny', denyFile, 1, '[bans] must have no wrappers, skips or feature exceptions', HINT_CONFIG));
  }
  need(denyFile, deny.advisories, /^yanked\s*=\s*"deny"$/m, '[advisories] must set yanked = "deny"');
  need(denyFile, deny.sources, /^unknown-registry\s*=\s*"deny"$/m, '[sources] must set unknown-registry = "deny"');
  need(denyFile, deny.sources, /^unknown-git\s*=\s*"deny"$/m, '[sources] must set unknown-git = "deny"');

  const licenses = (deny.licenses ?? []).join('\n');
  const allow = /allow\s*=\s*\[([\s\S]*?)\]/.exec(licenses);
  if (!allow) findings.push(finding('config-deny', denyFile, 1, '[licenses] allow list is missing', HINT_CONFIG));
  for (const [, license] of (allow?.[1] ?? '').matchAll(/"([^"]+)"/g)) {
    if (/\b(?:GPL|LGPL|AGPL|MPL)\b/i.test(license)) {
      findings.push(finding('config-deny', denyFile, 1, `[licenses] allows the copyleft license "${license}"`, HINT_CONFIG));
    }
  }
  if (/\bexceptions\b/.test(licenses)) {
    findings.push(finding('config-deny', denyFile, 1, '[licenses] must have no exceptions', HINT_CONFIG));
  }
  return findings;
}

/**
 * The name and the non-dev dependencies of a crate's Cargo.toml.
 * @param {string} text
 */
function parseManifest(text) {
  const sections = parseTomlSections(text);
  const name = /^name\s*=\s*"([^"]+)"$/m.exec((sections.package ?? []).join('\n'))?.[1] ?? '';
  const deps = [];
  for (const [section, lines] of Object.entries(sections)) {
    const table = /^(?:target\..+\.)?(?:build-)?dependencies\.(.+)$/.exec(section);
    if (table) {
      deps.push({ name: table[1], rhs: lines.join(', ') });
      continue;
    }
    if (!/^(?:target\..+\.)?(?:build-)?dependencies$/.test(section)) continue;
    for (const line of lines) {
      const m = /^([A-Za-z0-9_-]+)(?:\.workspace)?\s*=\s*(.+)$/.exec(line);
      if (m) deps.push({ name: m[1], rhs: m[2] });
    }
  }
  return {
    name,
    deps: deps.map((d) => ({
      // A renamed dependency counts as what it really is.
      name: /\bpackage\s*=\s*"([^"]+)"/.exec(d.rhs)?.[1] ?? d.name,
      path: /\bpath\s*=\s*"([^"]+)"/.exec(d.rhs)?.[1] ?? null,
    })),
  };
}

/** @param {string} file @param {string} crate @param {Array<{ name: string, path: string | null }>} deps */
function checkDeps(file, crate, deps) {
  const findings = [];
  const bad = (detail) => findings.push(finding('crate-boundary', file, 1, detail, HINT_SCOPE));
  for (const dep of deps) {
    if (FORBIDDEN_CRATES.includes(dep.name)) bad(`${crate} must not depend on the banned crate "${dep.name}"`);
    if (dep.path && /(?:^|[\\/])sidecars(?:[\\/]|$)/.test(dep.path)) bad(`${crate} must never link sidecars/ ("${dep.path}")`);
    if (crate === PROTO_CRATE && !PROTO_ALLOWED_DEPS.includes(dep.name)) {
      bad(`${PROTO_CRATE} is a leaf crate and must not depend on "${dep.name}"`);
    }
  }
  return findings;
}

/** @param {Array<{ relPath: string, text: string }>} manifests */
export function checkManifests(manifests) {
  const findings = [];
  const seen = new Set();
  for (const { relPath, text } of manifests) {
    const { name, deps } = parseManifest(text);
    seen.add(name);
    findings.push(...checkDeps(relPath, name, deps));
  }
  for (const expected of [PROTO_CRATE, BRIDGE_CRATE]) {
    if (!seen.has(expected)) {
      findings.push(finding('crate-missing', 'minimal-bridge/Cargo.toml', 1, `the crate "${expected}" was not found`, HINT_CONFIG));
    }
  }
  return findings;
}

/**
 * The whole resolved graph, so that a banned crate cannot come in below another one.
 * @param {{ packages: Array<{ id: string, name: string, dependencies: Array<{ name: string, path?: string | null, kind?: string | null }> }>, resolve: { nodes: Array<{ id: string }> } }} meta
 */
export function checkMetadata(meta) {
  const findings = [];
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  for (const node of meta.resolve.nodes) {
    const name = byId.get(node.id)?.name;
    if (name && FORBIDDEN_CRATES.includes(name)) {
      findings.push(finding('crate-banned', 'minimal-bridge/Cargo.lock', 1, `the banned crate "${name}" is in the build`, HINT_SCOPE));
    }
  }
  for (const pkg of meta.packages) {
    if (pkg.name !== PROTO_CRATE && pkg.name !== BRIDGE_CRATE) continue;
    const deps = pkg.dependencies.filter((d) => d.kind !== 'dev').map((d) => ({ name: d.name, path: d.path ?? null }));
    findings.push(...checkDeps(`cargo-metadata:${pkg.name}`, pkg.name, deps));
  }
  return findings;
}

/** @param {string} dir @param {string} rootDir */
function walk(dir, rootDir, out = { files: [], dirs: [] }) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'target') continue;
    const full = join(dir, entry.name);
    const rel = relative(rootDir, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      out.dirs.push(rel);
      walk(full, rootDir, out);
    } else out.files.push(rel);
  }
  return out;
}

/**
 * Scans `<rootDir>/minimal-bridge` if it has a Cargo.toml.
 * @param {{ rootDir?: string, useCargo?: boolean }} [options]
 */
export function runMinimalBridgeScan({ rootDir = '.', useCargo = false } = {}) {
  const workspace = join(rootDir, 'minimal-bridge');
  if (!existsSync(join(workspace, 'Cargo.toml'))) {
    return { skipped: true, findings: [], fileCount: 0, allowCount: 0, bridgeLines: 0 };
  }
  const read = (rel) => (existsSync(join(rootDir, rel)) ? readFileSync(join(rootDir, rel), 'utf8') : '');
  const findings = checkConfigs(read('minimal-bridge/Cargo.toml'), read('minimal-bridge/deny.toml'));
  const { files, dirs } = walk(workspace, rootDir);

  for (const dir of dirs) {
    if (dir.split('/').at(-1) === 'assets') {
      findings.push(finding('assets-dir', dir, 1, 'assets/ is forbidden in minimal-bridge/', HINT_SCOPE));
    }
  }

  const rsFiles = files.filter((f) => f.endsWith('.rs'));
  let allowCount = 0;
  let bridgeLines = 0;
  for (const rel of rsFiles) {
    const res = checkRustFile(rel, read(rel));
    findings.push(...res.findings);
    allowCount += res.allowCount;
    if (rel.startsWith(BRIDGE_SRC)) bridgeLines += res.codeLines;
  }
  if (allowCount > ALLOW_COUNT_RATCHET) {
    findings.push(
      finding('rust-allow-ratchet', 'minimal-bridge', 1, `${allowCount} #[allow(...)] attributes, none are allowed`, HINT_ALLOW),
    );
  }
  if (bridgeLines > MAX_BRIDGE_SRC_CODE_LINES) {
    findings.push(
      finding('bridge-size', BRIDGE_SRC, 1, `${bridgeLines} code lines exceed the ceiling ${MAX_BRIDGE_SRC_CODE_LINES}`, HINT_SCOPE),
    );
  }

  const manifests = files
    .filter((f) => /^minimal-bridge\/crates\/[^/]+\/Cargo\.toml$/.test(f))
    .map((relPath) => ({ relPath, text: read(relPath) }));
  findings.push(...checkManifests(manifests));

  if (useCargo) {
    const raw = execFileSync('cargo', ['metadata', '--locked', '--format-version', '1'], {
      cwd: workspace,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    findings.push(...checkMetadata(JSON.parse(raw)));
  }

  return { skipped: false, findings, fileCount: rsFiles.length, allowCount, bridgeLines };
}

export function runSelfTest() {
  // Synthetic violations are put together here, so that this file holds none of them.
  const ignoreAttr = '#[' + 'ignore]';
  const allowAttr = '#[' + 'allow(dead_code)]';
  const todoMacro = 'to' + 'do!("x");';
  const unimplementedMacro = 'unimple' + 'mented!();';
  const dbgMacro = 'db' + 'g!(x);';
  const unwrapCall = 'x.un' + 'wrap();';
  const unsafeBlock = 'un' + 'safe { f(); }';

  const src = `${BRIDGE_SRC}a.rs`;
  const has = (path, text, kind) => checkRustFile(path, text).findings.some((f) => f.kind === kind);
  assert.ok(has(src, ignoreAttr, 'rust-ignore'));
  assert.ok(has(src, allowAttr, 'rust-allow'));
  assert.ok(has(src, '#![cfg_attr(test, ' + 'allow(x))]', 'rust-allow'));
  for (const macro of [todoMacro, unimplementedMacro, dbgMacro]) assert.ok(has(src, `fn a() { ${macro} }`, 'rust-macro'));
  assert.ok(has(src, `fn a() { ${unwrapCall} }`, 'rust-unwrap'));
  assert.equal(checkRustFile(src, `// never ${unwrapCall}\n#[cfg(test)]\nmod t { fn a() { ${unwrapCall} } }`).findings.length, 0);
  assert.ok(has(src, `fn a() { ${unsafeBlock} }`, 'rust-unsafe-undocumented'));
  assert.ok(has(src, `// SAFETY: old\nfn a() {}\nfn b() { ${unsafeBlock} }`, 'rust-unsafe-undocumented'));
  assert.equal(checkRustFile(src, `fn a() {\n  // SAFETY: a valid pointer,\n  // as checked.\n  ${unsafeBlock}\n}`).findings.length, 0);
  assert.ok(has(PROTO_LIB, 'pub mod v1;', 'rust-forbid-unsafe'));
  assert.equal(checkRustFile(PROTO_LIB, '#![forbid(unsafe_code)]\npub mod v1;').findings.length, 0);
  assert.equal(checkRustFile(src, 'fn f() {}\n'.repeat(MAX_CODE_LINES)).findings.length, 0);
  assert.ok(has(src, 'fn f() {}\n'.repeat(MAX_CODE_LINES + 1), 'rust-max-lines'));

  const goodCargo =
    '[workspace.package]\nedition = "2024"\nlicense = "MIT"\n[workspace.lints.rust]\nunsafe_op_in_unsafe_fn = "deny"\n[workspace.lints.clippy]\n' +
    ['unwrap_used', 'todo', 'unimplemented', 'dbg_macro', 'undocumented_unsafe_blocks'].map((l) => `${l} = "deny"\n`).join('');
  const banList = FORBIDDEN_CRATES.map((c) => `{ crate = "${c}" },\n`).join('');
  const goodDeny = `[licenses]\nallow = ["MIT"]\n[bans]\ndeny = [\n${banList}]\n[advisories]\nyanked = "deny"\n[sources]\nunknown-registry = "deny"\nunknown-git = "deny"\n`;
  assert.deepEqual(checkConfigs(goodCargo, goodDeny), []);
  assert.equal(checkConfigs(goodCargo.replace('todo = "deny"', 'todo = "allow"'), goodDeny).length, 1);
  for (const crate of FORBIDDEN_CRATES) {
    assert.equal(checkConfigs(goodCargo, goodDeny.replace(`{ crate = "${crate}" },\n`, '')).length, 1, crate);
  }
  assert.equal(checkConfigs(goodCargo, goodDeny.replace('"MIT"', '"GPL-3.0"')).length, 1);
  assert.equal(
    checkConfigs(goodCargo, goodDeny.replace('{ crate = "rhai" }', '{ crate = "rhai", wrappers = ["x"] }')).length,
    2,
  );

  const manifest = (name, body = '') => ({
    relPath: `minimal-bridge/crates/${name}/Cargo.toml`,
    text: `[package]\nname = "${name}"\n[dependencies]\nserde.workspace = true\n${body}`,
  });
  const good = [manifest(PROTO_CRATE), manifest(BRIDGE_CRATE)];
  assert.deepEqual(checkManifests(good), []);
  assert.equal(checkManifests([manifest(PROTO_CRATE, 'tokio = "1"\n'), good[1]]).length, 1);
  assert.equal(checkManifests([good[0], manifest(BRIDGE_CRATE, 'moonlight = { path = "../../../sidecars/moonlight" }\n')]).length, 1);
  assert.equal(checkManifests([good[0], manifest(BRIDGE_CRATE, 'tls = { package = "native-tls", version = "1" }\n')]).length, 1);
  assert.equal(checkManifests([good[0], manifest(BRIDGE_CRATE, '[target.\'cfg(unix)\'.dependencies.chrono]\nversion = "1"\n')]).length, 1);
  assert.ok(checkManifests([good[0]]).some((f) => f.kind === 'crate-missing'));
  assert.equal(
    checkMetadata({
      packages: [{ id: 'a', name: 'yamux', dependencies: [] }, { id: 'b', name: 'rmcp', dependencies: [] }],
      resolve: { nodes: [{ id: 'a' }] },
    }).length,
    1,
  );

  // The checks that need a tree: assets/, the #[allow] count and the size ceiling.
  const root = mkdtempSync(join(tmpdir(), 'check-minimal-bridge-'));
  try {
    const put = (rel, text) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    assert.equal(runMinimalBridgeScan({ rootDir: root }).skipped, true);
    put('minimal-bridge/Cargo.toml', goodCargo);
    put('minimal-bridge/deny.toml', goodDeny);
    for (const m of good) put(m.relPath, m.text);
    assert.deepEqual(runMinimalBridgeScan({ rootDir: root }).findings, []);
    put('minimal-bridge/crates/x/assets/tools.json', '[]');
    for (let i = 0; i <= MAX_BRIDGE_SRC_CODE_LINES / MAX_CODE_LINES; i++) {
      put(`${BRIDGE_SRC}f${i}.rs`, 'fn f() {}\n'.repeat(MAX_CODE_LINES));
    }
    put(`${BRIDGE_SRC}g.rs`, allowAttr);
    const kinds = runMinimalBridgeScan({ rootDir: root }).findings.map((f) => f.kind);
    for (const kind of ['assets-dir', 'bridge-size', 'rust-allow', 'rust-allow-ratchet']) assert.ok(kinds.includes(kind), kind);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log('check-minimal-bridge self-test passed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--self-test')) {
    runSelfTest();
    process.exit(0);
  }
  const dirFlag = process.argv.indexOf('--dir');
  const rootDir = dirFlag >= 0 && process.argv[dirFlag + 1] ? process.argv[dirFlag + 1] : '.';
  const useCargo = process.argv.includes('--cargo');
  const result = runMinimalBridgeScan({ rootDir, useCargo });
  if (result.skipped) {
    console.log('check-minimal-bridge skipped (minimal-bridge/ not present on this branch)');
    process.exit(0);
  }
  if (result.findings.length > 0) {
    for (const f of result.findings) {
      console.error(`${f.file}:${f.line} [${f.kind}] ${f.detail}`);
      console.error(`  Fix: ${f.hint}`);
    }
    console.error(`\nFound ${result.findings.length} Minimal Bridge guardrail issue(s).`);
    process.exit(1);
  }
  console.log(
    `check-minimal-bridge passed (${result.fileCount} .rs files, ${result.bridgeLines}/${MAX_BRIDGE_SRC_CODE_LINES} bridge code lines, ` +
      `${result.allowCount}/${ALLOW_COUNT_RATCHET} #[allow] attributes${useCargo ? ', cargo metadata verified' : ''})`,
  );
}
