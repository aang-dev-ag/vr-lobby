# tailcat-rs WASM Assets

The compiled `tailcat-rs` WebAssembly bundle is excluded from git (`.gitignore`) to keep the repository lean.

Regenerate these files locally or in CI before building/deploying `web/`:

```bash
./scripts/build-tailcat-wasm.sh
```

Required build tools:
- Rust toolchain (`stable`, `rustc >= 1.91`) with `wasm32-unknown-unknown` (installed automatically by the script)
- `wasm-bindgen-cli` matching `tailcat-rs/wasm/Cargo.toml` (`0.2.127`, installed automatically by the script)
- On macOS: Homebrew LLVM clang (`/opt/homebrew/opt/llvm/bin/clang`, for `ring` `wasm32` compilation)

Generated files in this directory:
- `tailcat.js` — `wasm-bindgen` ES module loader exposing default `init({ module_or_path })` and installing `globalThis.tailcatListen` / `globalThis.tailcatDial`
- `main.wasm` — uncompressed WASM module (served when local dev/preview requests it)
- `main.wasm.gz` — pre-gzipped WASM module (preferred for static hosts like GitHub Pages, decompressed via `DecompressionStream('gzip')`)
