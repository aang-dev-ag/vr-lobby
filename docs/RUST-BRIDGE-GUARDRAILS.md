# Rust Lobby Bridge (`bridge/`) Guardrail Adoption Kit

Ready-to-drop configs matching the TypeScript guardrails on `main` and the repo-level sensors already wired in [`scripts/check-rust-bridge.mjs`](../scripts/check-rust-bridge.mjs), [`scripts/check-hygiene.mjs`](../scripts/check-hygiene.mjs), [`.githooks/`](../.githooks/), and [`web/src/world/bridgeV2Parity.test.ts`](../web/src/world/bridgeV2Parity.test.ts).

Verified read-only against `origin/rust-bridge` (`4619731`, `bridge-v0.1.0-rc.2`):
- **109** `.rs` files / **29,562** code lines (2 files >1,000 code lines: `acp/host.rs` `1,899`, `agent-ui/src/schema.rs` `1,188`)
- **0** non-test `.unwrap()`, **0** `#[ignore]`, **0** `todo!()`/`unimplemented!()`/`dbg!()`, **8** `#[allow(...)]`
- **0** `unsafe` in `agent-ui`, `bridge-proto`, and `updater`; **23/23** production `unsafe { ... }` blocks in `vr-lobby-bridge` carry `SAFETY:` comments (`tray/shell.rs:266` is an `unsafe extern "system" fn procedure`)

---

## 1. `bridge/Cargo.toml` `[workspace.lints]`

Add `[workspace.lints.clippy]` alongside the existing `[workspace.lints.rust]` (all 4 crates already inherit `[lints] workspace = true`):

```toml
[workspace.lints.rust]
unsafe_op_in_unsafe_fn = "warn"

[workspace.lints.clippy]
unwrap_used = "deny"
todo = "deny"
unimplemented = "deny"
dbg_macro = "deny"
undocumented_unsafe_blocks = "warn"
let_underscore_must_use = "warn"
cognitive_complexity = "warn"
disallowed_methods = "deny"
```

---

## 2. `bridge/clippy.toml`

Allows `.unwrap()`/`.expect()` in unit tests, matches the TypeScript complexity threshold (`35`), and encodes actionable remediation hints for known traps:

```toml
allow-unwrap-in-tests = true
allow-expect-in-tests = true
cognitive-complexity-threshold = 35

disallowed-methods = [
    { path = "std::env::set_var", reason = "Mutating process env is unsafe in Rust 2024 multi-threaded processes; pass env via Command::env() instead." },
    { path = "std::env::remove_var", reason = "Mutating process env is unsafe in Rust 2024 multi-threaded processes; pass env via Command::env_remove() instead." },
]
```

*(Optionally also ban `reqwest::Client::new` if `init_tls()` must always be paired with a configured client builder.)*

---

## 3. `#![forbid(unsafe_code)]` on Unsafe-Free Crates

Add `#![forbid(unsafe_code)]` at the top of `src/lib.rs` in:
- `bridge/crates/agent-ui/src/lib.rs`
- `bridge/crates/bridge-proto/src/lib.rs`
- `bridge/crates/updater/src/lib.rs`

All three have `0` `unsafe` blocks on `origin/rust-bridge`.

---

## 4. Hardened `bridge/deny.toml`

Encodes the 3 crate traps currently documented in prose (`agents/memory/rust-bridge.md`) directly into `[bans]` with remediation hints. Verified `advisories ok, bans ok, licenses ok, sources ok` against `origin/rust-bridge`:

```toml
[graph]
targets = [
    "x86_64-pc-windows-msvc",
    "aarch64-apple-darwin",
    "aarch64-unknown-linux-gnu",
]

[licenses]
allow = [
    "MIT",
    "MIT-0",
    "Apache-2.0",
    "Apache-2.0 WITH LLVM-exception",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "ISC",
    "Zlib",
    "Unicode-3.0",
    "CC0-1.0",
    "0BSD",
    "BSL-1.0",
    "CDLA-Permissive-2.0",
]
confidence-threshold = 0.9
exceptions = [{ allow = ["Unlicense"], crate = "ksni" }]

[bans]
multiple-versions = "allow"
deny = [
    { crate = "openssl-sys", reason = "Use rustls everywhere; never link OpenSSL." },
    { crate = "native-tls", reason = "Pulls openssl-sys on Linux; use rustls." },
    { crate = "chrono", reason = "Flagged unmaintained (RUSTSEC-2026-0543); use the `time` crate." },
    { crate = "directories", reason = "Pulls MPL-2.0 option-ext; resolve platform paths directly." },
]

[advisories]
yanked = "deny"

[sources]
unknown-registry = "deny"
unknown-git = "deny"
```

---

## 5. Trunk-Based `.github/workflows/bridge-ci.yml` Additions

Align `bridge-ci.yml` with trunk-based development (`push` to `main` + `workflow_dispatch`, no `pull_request` trigger), and run the repo-level hygiene & Rust boundary/ratchet checks:

```yaml
on:
  push:
    branches: [main]
    paths:
      - "bridge/**"
      - "frame/crates/proto/**"
      - "protocol/**"
      - "scripts/check-rust-bridge.mjs"
      - "scripts/check-hygiene.mjs"
      - "web/src/world/bridgeV2.ts"
      - ".github/workflows/bridge-ci.yml"
  workflow_dispatch:
```

Inside the `test` job (after the tests; `cargo nextest run` since 2026-12-29, which include the check that the generated protocol files are current):

```yaml
      - name: Check repo hygiene and Rust bridge boundaries/ratchets
        working-directory: .
        run: |
          node scripts/check-hygiene.mjs
          node scripts/check-rust-bridge.mjs --cargo
```

*(Optional follow-up: add `cargo-machete` in CI to catch unused dependencies in `bridge/crates/*/Cargo.toml`.)*

---

## 6. Post-Merge Checklist (Once `rust-bridge` Merges to `main`)

1. **`bridgeV2Parity.test.ts` auto-activates:** Expect it to immediately flag `lobby_screenshot.view.enum` missing `"puppet"` in `bridge/crates/vr-lobby-bridge/assets/tools.json` (on `origin/rust-bridge`, `puppet` tools were removed; reconcile `web/src/scene/captureTypes.ts` and `tools.json` when merging).
2. **Hooks & hygiene auto-activate:** `scripts/check-hygiene.mjs`, `.githooks/pre-commit`, and `.githooks/pre-push` automatically detect `bridge/Cargo.toml` — no hook edits needed. On non-`main` pushes, `pre-push` runs fast static guardrails and scoped `cargo fmt --check`; pushes to `main` (or `PRE_PUSH_FULL=1`) also run `node scripts/check-rust-bridge.mjs --cargo`, `cargo clippy --locked --all-targets -- -D warnings`, `cargo test --locked`, `export_schema --check`, and `cargo deny check`.
3. **Retire legacy Node bridge checks** *(done 2026-12-29: `tools/lobby-bridge/` deleted)*:
   - ~~Remove `web/src/world/bridgeParity.test.ts`~~ (migrated into `bridgeV2Parity.test.ts` and deleted)
   - ~~Remove `.github/workflows/check-bridge.yml`~~
   - ~~Drop the `tools/lobby-bridge/` check block from `.githooks/pre-push` and update `AGENTS.md` to reference `bridge/` checks (`cargo clippy`, `cargo test`, `cargo deny check`, `node scripts/check-rust-bridge.mjs --cargo`).~~
4. **Lower ratchets as files shrink:** Pin `FILE_LINE_RATCHETS` (`host.rs`, `schema.rs`) and `ALLOW_COUNT_RATCHET` (`8`) lower in `scripts/check-rust-bridge.mjs` whenever refactors reduce them — prefer Rust 2024 `#[expect(lint, reason = "...")]` over `#[allow(...)]`.
