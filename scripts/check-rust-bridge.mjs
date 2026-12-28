#!/usr/bin/env node
/**
 * Zero-dependency Rust bridge guardrail sensor (mirrors web/ Oxlint + dependency-cruiser checks).
 *
 *   node scripts/check-rust-bridge.mjs              # scans ./bridge (skips cleanly if absent)
 *   node scripts/check-rust-bridge.mjs --dir <root> # scans <root>/bridge
 *   node scripts/check-rust-bridge.mjs --cargo      # also cross-checks via `cargo metadata`
 *   node scripts/check-rust-bridge.mjs --self-test  # verifies all detectors with synthetic cases
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MAX_CODE_LINES = 1000;
export const ALLOW_COUNT_RATCHET = 8;

/** One-way non-blank/non-comment line-count ratchets pinned to origin/rust-bridge (4619731). */
export const FILE_LINE_RATCHETS = {
  'bridge/crates/vr-lobby-bridge/src/acp/host.rs': 1899,
  'bridge/crates/agent-ui/src/schema.rs': 1188,
};

const EXPECTED_CRATES = [
  'vr-lobby-agent-ui',
  'vr-lobby-bridge-proto',
  'vr-lobby-updater',
  'vr-lobby-bridge',
];

const UNSAFE_FREE_CRATE_PREFIXES = [
  'bridge/crates/agent-ui/',
  'bridge/crates/bridge-proto/',
  'bridge/crates/updater/',
];

const CRATE_RULES = {
  'vr-lobby-agent-ui': {
    allowedLocalDeps: [],
    forbiddenDeps: ['tokio', 'axum', 'reqwest', 'hyper', 'str0m', 'tray-icon', 'muda'],
    hint: 'Keep vr-lobby-agent-ui as a pure, runtime-free leaf crate.',
  },
  'vr-lobby-bridge-proto': {
    allowedLocalDeps: ['vr-lobby-proto'],
    forbiddenDeps: [
      'tokio',
      'axum',
      'reqwest',
      'hyper',
      'str0m',
      'tray-icon',
      'muda',
      'rmcp',
      'agent-client-protocol',
    ],
    hint: 'Keep vr-lobby-bridge-proto protocol-only (allowed local dep: vr-lobby-proto only).',
  },
  'vr-lobby-updater': {
    allowedLocalDeps: [],
    forbiddenDeps: [],
    hint: 'Keep vr-lobby-updater as a standalone leaf crate with no local workspace deps.',
  },
  'vr-lobby-bridge': {
    allowedLocalDeps: [
      'vr-lobby-agent-ui',
      'vr-lobby-bridge-proto',
      'vr-lobby-updater',
      'vr-lobby-proto',
    ],
    forbiddenDeps: [],
    hint: 'Keep vr-lobby-bridge MIT-only; never link sidecars/ (GPL-3.0 Moonlight runs out-of-process).',
  },
};

const FORBIDDEN_CLIPPY_ALLOWS = [
  'unwrap_used',
  'todo',
  'unimplemented',
  'dbg_macro',
  'undocumented_unsafe_blocks',
];

const HINT_SIZE =
  'Split cohesive submodules instead of growing monoliths; lower the ratchet in scripts/check-rust-bridge.mjs as files shrink.';
const HINT_ALLOW =
  'Prefer Rust 2024 #[expect(lint, reason = "...")] (auto-warns when stale) or fix the lint instead of adding #[allow(...)].';
const HINT_HYGIENE =
  'Remove skipped tests (#[ignore]), debug/placeholder macros, and non-test .unwrap() calls.';
const HINT_UNSAFE =
  'Keep leaf crates free of unsafe code, and document every production unsafe { ... } block in vr-lobby-bridge with a SAFETY: comment.';
const HINT_CONFIG =
  'Do not weaken bridge/Cargo.toml or bridge/deny.toml guardrails; fix the underlying lint, license, or dependency issue.';

const IGNORE_ATTR_RE = /#\[\s*ignore\b/;
const ALLOW_ATTR_RE = /#!?\s*\[\s*allow\(/;
const DEBUG_MACRO_RE = /\b(?:todo|unimplemented|dbg)!\(/;
const UNWRAP_RE = /\.unwrap\(\)/;
const UNSAFE_WORD_RE = /\bunsafe\b/;
const UNSAFE_BLOCK_RE = /\bunsafe\s*\{/;
const COPYLEFT_LICENSE_RE = /\b(?:GPL|LGPL|AGPL|MPL)\b/i;

/** @param {string} relPath @param {string} text */
export function checkRustFile(relPath, text) {
  const norm = relPath.replace(/\\/g, '/');
  const lines = text.split(/\r?\n/);
  const findings = [];
  let allowCount = 0;
  let codeLines = 0;
  const isTestFile = /\/tests\/|_test\.rs$/.test(norm);
  const isUnsafeFreeCrate = UNSAFE_FREE_CRATE_PREFIXES.some((p) => norm.startsWith(p));
  const isBridgeSrc = norm.startsWith('bridge/crates/vr-lobby-bridge/src/');
  let inCfgTest = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const isComment = trimmed.startsWith('//');

    if (trimmed.length > 0 && !isComment) codeLines++;
    if (trimmed.includes('#[cfg(test)]')) inCfgTest = true;

    if (!isComment && IGNORE_ATTR_RE.test(line)) {
      findings.push({
        kind: 'rust-ignore',
        file: norm,
        line: i + 1,
        detail: trimmed.slice(0, 120),
        hint: HINT_HYGIENE,
      });
    }
    if (ALLOW_ATTR_RE.test(line) && !isComment) {
      allowCount++;
    }
    if (!isComment && DEBUG_MACRO_RE.test(line)) {
      findings.push({
        kind: 'rust-macro',
        file: norm,
        line: i + 1,
        detail: trimmed.slice(0, 120),
        hint: HINT_HYGIENE,
      });
    }
    if (!isTestFile && !inCfgTest && !isComment && UNWRAP_RE.test(line)) {
      findings.push({
        kind: 'rust-unwrap',
        file: norm,
        line: i + 1,
        detail: trimmed.slice(0, 120),
        hint: HINT_HYGIENE,
      });
    }
    if (isUnsafeFreeCrate && !isComment && UNSAFE_WORD_RE.test(line)) {
      findings.push({
        kind: 'rust-unsafe-crate',
        file: norm,
        line: i + 1,
        detail: trimmed.slice(0, 120),
        hint: HINT_UNSAFE,
      });
    }
    if (isBridgeSrc && !isTestFile && !inCfgTest && !isComment && UNSAFE_BLOCK_RE.test(line)) {
      const context = lines.slice(Math.max(0, i - 5), i + 1).join('\n');
      if (!context.includes('SAFETY:')) {
        findings.push({
          kind: 'rust-unsafe-undocumented',
          file: norm,
          line: i + 1,
          detail: trimmed.slice(0, 120),
          hint: HINT_UNSAFE,
        });
      }
    }
  }

  const maxLines = FILE_LINE_RATCHETS[norm] ?? DEFAULT_MAX_CODE_LINES;
  if (codeLines > maxLines) {
    findings.push({
      kind: 'rust-max-lines',
      file: norm,
      line: lines.length,
      detail: `${codeLines} non-blank/non-comment lines exceeds limit ${maxLines}`,
      hint: HINT_SIZE,
    });
  }

  return { findings, allowCount };
}

/**
 * Extracts TOML sections as simple line arrays.
 * @param {string} text
 */
function parseTomlSections(text) {
  /** @type {Record<string, string[]>} */
  const sections = { '': [] };
  let current = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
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
export function checkBridgeConfigs(cargoTomlText, denyTomlText) {
  const findings = [];
  const cargoSections = parseTomlSections(cargoTomlText);
  const pkgLines = (cargoSections['workspace.package'] ?? []).join('\n');
  if (!/^edition\s*=\s*"2024"$/m.test(pkgLines)) {
    findings.push({
      kind: 'config-cargo',
      file: 'bridge/Cargo.toml',
      line: 1,
      detail: 'workspace.package.edition must be "2024"',
      hint: HINT_CONFIG,
    });
  }
  if (!/^license\s*=\s*"MIT"$/m.test(pkgLines)) {
    findings.push({
      kind: 'config-cargo',
      file: 'bridge/Cargo.toml',
      line: 1,
      detail: 'workspace.package.license must be "MIT"',
      hint: HINT_CONFIG,
    });
  }

  const rustLints = (cargoSections['workspace.lints.rust'] ?? []).join('\n');
  if (!/^unsafe_op_in_unsafe_fn\s*=\s*"(?:warn|deny)"$/m.test(rustLints)) {
    findings.push({
      kind: 'config-cargo',
      file: 'bridge/Cargo.toml',
      line: 1,
      detail: 'workspace.lints.rust.unsafe_op_in_unsafe_fn must be "warn" or "deny"',
      hint: HINT_CONFIG,
    });
  }

  const clippyLints = (cargoSections['workspace.lints.clippy'] ?? []).join('\n');
  for (const lint of FORBIDDEN_CLIPPY_ALLOWS) {
    const allowed = new RegExp(`^${lint}\\s*=\\s*(?:"allow"|\\{[^}]*level\\s*=\\s*"allow")`, 'm');
    if (allowed.test(clippyLints)) {
      findings.push({
        kind: 'config-cargo',
        file: 'bridge/Cargo.toml',
        line: 1,
        detail: `workspace.lints.clippy.${lint} must not be set to "allow"`,
        hint: HINT_CONFIG,
      });
    }
  }

  const denySections = parseTomlSections(denyTomlText);
  const bansText = (denySections.bans ?? []).join('\n');
  if (!/crate\s*=\s*"openssl-sys"/.test(bansText) && !/"openssl-sys"/.test(bansText)) {
    findings.push({
      kind: 'config-deny',
      file: 'bridge/deny.toml',
      line: 1,
      detail: '[bans] must deny "openssl-sys"',
      hint: HINT_CONFIG,
    });
  }
  const advisoriesText = (denySections.advisories ?? []).join('\n');
  if (!/^yanked\s*=\s*"deny"$/m.test(advisoriesText)) {
    findings.push({
      kind: 'config-deny',
      file: 'bridge/deny.toml',
      line: 1,
      detail: '[advisories] must set yanked = "deny"',
      hint: HINT_CONFIG,
    });
  }
  const sourcesText = (denySections.sources ?? []).join('\n');
  if (!/^unknown-registry\s*=\s*"deny"$/m.test(sourcesText)) {
    findings.push({
      kind: 'config-deny',
      file: 'bridge/deny.toml',
      line: 1,
      detail: '[sources] must set unknown-registry = "deny"',
      hint: HINT_CONFIG,
    });
  }
  if (!/^unknown-git\s*=\s*"deny"$/m.test(sourcesText)) {
    findings.push({
      kind: 'config-deny',
      file: 'bridge/deny.toml',
      line: 1,
      detail: '[sources] must set unknown-git = "deny"',
      hint: HINT_CONFIG,
    });
  }

  const licensesRaw = (denySections.licenses ?? []).join('\n');
  const allowMatch = /allow\s*=\s*\[([\s\S]*?)\]/.exec(licensesRaw);
  if (!allowMatch) {
    findings.push({
      kind: 'config-deny',
      file: 'bridge/deny.toml',
      line: 1,
      detail: '[licenses] allow list is missing',
      hint: HINT_CONFIG,
    });
  } else {
    const allowedLicenses = Array.from(allowMatch[1].matchAll(/"([^"]+)"/g), (m) => m[1]);
    for (const lic of allowedLicenses) {
      if (COPYLEFT_LICENSE_RE.test(lic)) {
        findings.push({
          kind: 'config-deny',
          file: 'bridge/deny.toml',
          line: 1,
          detail: `[licenses] allow must not include copyleft license "${lic}"`,
          hint: HINT_CONFIG,
        });
      }
    }
  }

  return findings;
}

/**
 * Parses direct non-dev dependencies from a crate Cargo.toml.
 * @param {string} relPath
 * @param {string} text
 * @param {Set<string>} workspaceLocalDeps
 */
function parseCrateManifest(relPath, text, workspaceLocalDeps) {
  const sections = parseTomlSections(text);
  const nameMatch = /^name\s*=\s*"([^"]+)"$/m.exec((sections.package ?? []).join('\n'));
  const name = nameMatch ? nameMatch[1] : relPath;
  /** @type {Array<{ name: string, path: string | null, isLocal: boolean }>} */
  const deps = [];

  for (const [section, lines] of Object.entries(sections)) {
    if (section !== 'dependencies' && !/^target\..+\.dependencies$/.test(section)) continue;
    for (const line of lines) {
      const m = /^([A-Za-z0-9_-]+)(?:\.workspace)?\s*=\s*(.+)$/.exec(line);
      if (!m) continue;
      const depName = m[1];
      const rhs = m[2].trim();
      const pathMatch = /path\s*=\s*"([^"]+)"/.exec(rhs);
      const isWorkspace = line.includes('.workspace =') || /workspace\s*=\s*true/.test(rhs);
      const path = pathMatch ? pathMatch[1] : null;
      const isLocal = path !== null || (isWorkspace && workspaceLocalDeps.has(depName));
      deps.push({ name: depName, path, isLocal });
    }
  }
  return { name, relPath, deps };
}

/**
 * Extracts workspace crate names that refer to local paths in root `bridge/Cargo.toml`.
 * @param {string} rootCargoToml
 */
export function parseWorkspaceLocalDeps(rootCargoToml) {
  const sections = parseTomlSections(rootCargoToml);
  const local = new Set();
  for (const line of sections['workspace.dependencies'] ?? []) {
    const m = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (m && /path\s*=/.test(m[2])) local.add(m[1]);
  }
  return local;
}

/**
 * Validates crate-graph boundaries against manifest entries and optional `cargo metadata` packages.
 * @param {Array<{ relPath: string, text: string }>} manifests
 * @param {Set<string>} workspaceLocalDeps
 * @param {Array<{ name: string, dependencies: Array<{ name: string, path?: string | null, kind?: string | null }> }> | null} [cargoMetaPackages]
 */
export function checkCrateDependencies(manifests, workspaceLocalDeps, cargoMetaPackages = null) {
  const findings = [];
  const parsed = manifests.map((m) => parseCrateManifest(m.relPath, m.text, workspaceLocalDeps));
  const seen = new Set(parsed.map((p) => p.name));

  // Anti-dead-rule check: ensure every governed crate exists.
  for (const expected of EXPECTED_CRATES) {
    if (!seen.has(expected)) {
      findings.push({
        kind: 'crate-missing',
        file: 'bridge/Cargo.toml',
        line: 1,
        detail: `expected workspace crate "${expected}" was not found`,
        hint: 'Update EXPECTED_CRATES and CRATE_RULES in scripts/check-rust-bridge.mjs if a crate was renamed.',
      });
    }
  }

  /** @param {string} crateName @param {string} file @param {Array<{ name: string, path: string | null, isLocal: boolean }>} deps */
  const verify = (crateName, file, deps) => {
    const rule = CRATE_RULES[crateName];
    if (!rule) return;
    for (const dep of deps) {
      if (dep.path && /(?:^|\/)sidecars\//.test(dep.path.replace(/\\/g, '/'))) {
        findings.push({
          kind: 'crate-boundary',
          file,
          line: 1,
          detail: `${crateName} must never depend on sidecars/ path "${dep.path}"`,
          hint: rule.hint,
        });
      }
      if (dep.isLocal && dep.name !== crateName && !rule.allowedLocalDeps.includes(dep.name)) {
        findings.push({
          kind: 'crate-boundary',
          file,
          line: 1,
          detail: `${crateName} must not depend on local crate "${dep.name}"`,
          hint: rule.hint,
        });
      }
      if (rule.forbiddenDeps.includes(dep.name)) {
        findings.push({
          kind: 'crate-boundary',
          file,
          line: 1,
          detail: `${crateName} must not depend on runtime crate "${dep.name}"`,
          hint: rule.hint,
        });
      }
    }
  };

  for (const p of parsed) verify(p.name, p.relPath, p.deps);

  if (cargoMetaPackages) {
    for (const pkg of cargoMetaPackages) {
      const nonDev = (pkg.dependencies ?? [])
        .filter((d) => d.kind !== 'dev')
        .map((d) => ({
          name: d.name,
          path: d.path ?? null,
          isLocal: Boolean(d.path),
        }));
      verify(pkg.name, `cargo-metadata:${pkg.name}`, nonDev);
    }
  }

  return findings;
}

/** @param {string} dir @param {string} rootDir @param {string[]} out */
function collectFiles(dir, rootDir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'target') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, rootDir, out);
    else out.push(relative(rootDir, full).replace(/\\/g, '/'));
  }
  return out;
}

/**
 * Scans `<rootDir>/bridge` if `bridge/Cargo.toml` exists.
 * @param {{ rootDir?: string, useCargo?: boolean }} [options]
 */
export function runBridgeScan({ rootDir = '.', useCargo = false } = {}) {
  const cargoTomlPath = join(rootDir, 'bridge/Cargo.toml');
  if (!existsSync(cargoTomlPath)) {
    return { skipped: true, findings: [], fileCount: 0, allowCount: 0 };
  }

  const findings = [];
  const cargoTomlText = readFileSync(cargoTomlPath, 'utf8');
  const denyTomlPath = join(rootDir, 'bridge/deny.toml');
  const denyTomlText = existsSync(denyTomlPath) ? readFileSync(denyTomlPath, 'utf8') : '';
  if (!denyTomlText) {
    findings.push({
      kind: 'config-deny',
      file: 'bridge/deny.toml',
      line: 1,
      detail: 'bridge/deny.toml is missing',
      hint: HINT_CONFIG,
    });
  } else {
    findings.push(...checkBridgeConfigs(cargoTomlText, denyTomlText));
  }

  const cratesDir = join(rootDir, 'bridge/crates');
  const allFiles = existsSync(cratesDir) ? collectFiles(cratesDir, rootDir) : [];
  const rsFiles = allFiles.filter((f) => f.endsWith('.rs'));
  let allowCount = 0;

  for (const rel of rsFiles) {
    const res = checkRustFile(rel, readFileSync(join(rootDir, rel), 'utf8'));
    findings.push(...res.findings);
    allowCount += res.allowCount;
  }

  if (allowCount > ALLOW_COUNT_RATCHET) {
    findings.push({
      kind: 'rust-allow-ratchet',
      file: 'bridge/crates',
      line: 1,
      detail: `found ${allowCount} #[allow(...)] attributes, exceeding ratchet ${ALLOW_COUNT_RATCHET}`,
      hint: HINT_ALLOW,
    });
  }

  const manifestPaths = allFiles.filter((f) => /^bridge\/crates\/[^/]+\/Cargo\.toml$/.test(f));
  const manifests = manifestPaths.map((relPath) => ({
    relPath,
    text: readFileSync(join(rootDir, relPath), 'utf8'),
  }));
  const workspaceLocalDeps = parseWorkspaceLocalDeps(cargoTomlText);

  let cargoMetaPackages = null;
  if (useCargo) {
    const raw = execFileSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
      cwd: join(rootDir, 'bridge'),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    cargoMetaPackages = JSON.parse(raw).packages;
  }
  findings.push(...checkCrateDependencies(manifests, workspaceLocalDeps, cargoMetaPackages));

  return { skipped: false, findings, fileCount: rsFiles.length, allowCount };
}

export function runSelfTest() {
  // Construct synthetic violations dynamically so this file stays clean under its own rules.
  const ignoreAttr = '#[' + 'ignore]';
  const todoMacro = 'to' + 'do!("x");';
  const dbgMacro = 'db' + 'g!(x);';
  const unwrapCall = 'x.un' + 'wrap();';
  const unsafeBlock = 'un' + 'safe { f(); }';
  const allowAttr = '#[' + 'allow(dead_code)]';

  assert.ok(
    checkRustFile('bridge/crates/vr-lobby-bridge/tests/a.rs', `#[test]\n${ignoreAttr}\nfn a() {}`).findings.some(
      (f) => f.kind === 'rust-ignore',
    ),
  );
  assert.ok(
    checkRustFile('bridge/crates/vr-lobby-bridge/src/a.rs', `fn a() { ${todoMacro} }`).findings.some(
      (f) => f.kind === 'rust-macro',
    ),
  );
  assert.ok(
    checkRustFile('bridge/crates/vr-lobby-bridge/src/a.rs', `fn a() { ${dbgMacro} }`).findings.some(
      (f) => f.kind === 'rust-macro',
    ),
  );
  assert.ok(
    checkRustFile('bridge/crates/vr-lobby-bridge/src/a.rs', `fn a() { ${unwrapCall} }`).findings.some(
      (f) => f.kind === 'rust-unwrap',
    ),
  );
  // Test code and comments may use .unwrap() and mention macros.
  assert.equal(
    checkRustFile('bridge/crates/vr-lobby-bridge/src/a.rs', `// never call ${unwrapCall}\n#[cfg(test)]\nmod t { fn a() { ${unwrapCall} } }`).findings.length,
    0,
  );
  assert.ok(
    checkRustFile('bridge/crates/agent-ui/src/lib.rs', `fn a() { ${unsafeBlock} }`).findings.some(
      (f) => f.kind === 'rust-unsafe-crate',
    ),
  );
  assert.ok(
    checkRustFile('bridge/crates/vr-lobby-bridge/src/a.rs', `fn a() { ${unsafeBlock} }`).findings.some(
      (f) => f.kind === 'rust-unsafe-undocumented',
    ),
  );
  assert.equal(
    checkRustFile('bridge/crates/vr-lobby-bridge/src/a.rs', `fn a() {\n  // SAFETY: valid ptr\n  ${unsafeBlock}\n}`).findings.length,
    0,
  );
  assert.equal(checkRustFile('bridge/crates/vr-lobby-bridge/src/a.rs', allowAttr).allowCount, 1);
  assert.ok(
    checkRustFile('bridge/crates/vr-lobby-bridge/src/big.rs', 'fn f() {}\n'.repeat(1001)).findings.some(
      (f) => f.kind === 'rust-max-lines',
    ),
  );

  // Config anti-weakening checks.
  const goodCargo =
    '[workspace.package]\nedition = "2024"\nlicense = "MIT"\n[workspace.lints.rust]\nunsafe_op_in_unsafe_fn = "warn"\n';
  const goodDeny =
    '[licenses]\nallow = ["MIT", "Apache-2.0"]\n[bans]\ndeny = [{ crate = "openssl-sys" }]\n[advisories]\nyanked = "deny"\n[sources]\nunknown-registry = "deny"\nunknown-git = "deny"\n';
  assert.equal(checkBridgeConfigs(goodCargo, goodDeny).length, 0);
  assert.ok(
    checkBridgeConfigs(
      goodCargo + '[workspace.lints.clippy]\nunwrap_used = "allow"\n',
      goodDeny,
    ).some((f) => f.kind === 'config-cargo'),
  );
  assert.ok(
    checkBridgeConfigs(goodCargo, goodDeny.replace('"MIT"', '"GPL-3.0"')).some(
      (f) => f.kind === 'config-deny',
    ),
  );

  // Crate boundary checks.
  const baseManifests = [
    { relPath: 'bridge/crates/agent-ui/Cargo.toml', text: '[package]\nname = "vr-lobby-agent-ui"\n[dependencies]\nserde = "1"\n' },
    { relPath: 'bridge/crates/bridge-proto/Cargo.toml', text: '[package]\nname = "vr-lobby-bridge-proto"\n[dependencies]\nvr-lobby-proto.workspace = true\n' },
    { relPath: 'bridge/crates/updater/Cargo.toml', text: '[package]\nname = "vr-lobby-updater"\n[dependencies]\nurl = "2"\n' },
    { relPath: 'bridge/crates/vr-lobby-bridge/Cargo.toml', text: '[package]\nname = "vr-lobby-bridge"\n[dependencies]\nvr-lobby-agent-ui.workspace = true\n' },
  ];
  const wsLocal = new Set(['vr-lobby-agent-ui', 'vr-lobby-bridge-proto', 'vr-lobby-proto']);
  assert.equal(checkCrateDependencies(baseManifests, wsLocal).length, 0);

  const badManifests = baseManifests.map((m) =>
    m.relPath.includes('agent-ui')
      ? { ...m, text: m.text + 'tokio = "1"\n' }
      : m.relPath.includes('vr-lobby-bridge/Cargo.toml')
        ? { ...m, text: m.text + 'moonlight = { path = "../../../sidecars/moonlight" }\n' }
        : m,
  );
  const boundaryFindings = checkCrateDependencies(badManifests, wsLocal);
  assert.equal(boundaryFindings.filter((f) => f.kind === 'crate-boundary').length, 3);
  assert.ok(checkCrateDependencies(baseManifests.slice(1), wsLocal).some((f) => f.kind === 'crate-missing'));

  console.log('check-rust-bridge self-test passed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--self-test')) {
    runSelfTest();
    process.exit(0);
  }
  const dirFlag = process.argv.indexOf('--dir');
  const rootDir = dirFlag >= 0 && process.argv[dirFlag + 1] ? process.argv[dirFlag + 1] : '.';
  const useCargo = process.argv.includes('--cargo');
  const result = runBridgeScan({ rootDir, useCargo });
  if (result.skipped) {
    console.log('check-rust-bridge skipped (bridge/ not present on this branch)');
    process.exit(0);
  }
  if (result.findings.length > 0) {
    for (const f of result.findings) {
      console.error(`${f.file}:${f.line} [${f.kind}] ${f.detail}`);
      console.error(`  Fix: ${f.hint}`);
    }
    console.error(`\nFound ${result.findings.length} Rust bridge guardrail issue(s).`);
    process.exit(1);
  }
  console.log(
    `check-rust-bridge passed (${result.fileCount} .rs files, ${result.allowCount}/${ALLOW_COUNT_RATCHET} #[allow] attributes${useCargo ? ', cargo metadata verified' : ''})`,
  );
}
