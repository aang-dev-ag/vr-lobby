#!/usr/bin/env bash
set -euo pipefail

# Build the pure-Rust tailcat-rs WebAssembly bundle for vr-lobby's static web client.
# Outputs into web/public/tailcat/:
#   - tailcat.js
#   - main.wasm
#   - main.wasm.gz
#
# Re-run whenever bumping TAILCAT_RS_COMMIT or setting up a fresh checkout.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAILCAT_RS_REPO="https://github.com/spullara/tailcat-rs.git"
TAILCAT_RS_COMMIT="4a443675afd98bb12e7ca7ad7381c983245a5af3"
BUILD_DIR="${TAILCAT_BUILD_DIR:-/tmp/tailcat-rs-build}"
OUT_DIR="${REPO_ROOT}/web/public/tailcat"

if [[ -n "${RUSTUP_TOOLCHAIN:-}" ]]; then
  TOOLCHAIN="${RUSTUP_TOOLCHAIN}"
else
  TOOLCHAIN="stable"
fi

echo "==> tailcat-rs WASM build"
echo "    repo:      ${TAILCAT_RS_REPO}"
echo "    commit:    ${TAILCAT_RS_COMMIT}"
echo "    build dir: ${BUILD_DIR}"
echo "    out dir:   ${OUT_DIR}"
echo "    toolchain: ${TOOLCHAIN}"

# Ensure LLVM clang with wasm32 backend is available for ring 0.17 on macOS.
if [[ -z "${CC_wasm32_unknown_unknown:-}" ]]; then
  for candidate in \
    /opt/homebrew/opt/llvm/bin/clang \
    /usr/local/opt/llvm/bin/clang; do
    if [[ -x "${candidate}" ]]; then
      export CC_wasm32_unknown_unknown="${candidate}"
      break
    fi
  done
fi
if [[ -z "${AR_wasm32_unknown_unknown:-}" ]]; then
  for candidate in \
    /opt/homebrew/opt/llvm/bin/llvm-ar \
    /usr/local/opt/llvm/bin/llvm-ar; do
    if [[ -x "${candidate}" ]]; then
      export AR_wasm32_unknown_unknown="${candidate}"
      break
    fi
  done
fi
if [[ "$(uname -s)" == "Darwin" && -z "${CC_wasm32_unknown_unknown:-}" ]]; then
  echo "error: Homebrew LLVM clang not found (/opt/homebrew/opt/llvm/bin/clang)." >&2
  echo "       Install with: brew install llvm" >&2
  exit 1
fi

# Clone or update the pinned tailcat-rs checkout.
if [[ ! -d "${BUILD_DIR}/.git" ]]; then
  rm -rf "${BUILD_DIR}"
  git clone "${TAILCAT_RS_REPO}" "${BUILD_DIR}"
fi
CURRENT_SHA="$(git -C "${BUILD_DIR}" rev-parse HEAD 2>/dev/null || true)"
if [[ "${CURRENT_SHA}" != "${TAILCAT_RS_COMMIT}" ]]; then
  git -C "${BUILD_DIR}" fetch origin "${TAILCAT_RS_COMMIT}" || git -C "${BUILD_DIR}" fetch origin
  git -C "${BUILD_DIR}" checkout --detach "${TAILCAT_RS_COMMIT}"
fi

# Extract the exact wasm-bindgen version pinned in tailcat-rs/wasm/Cargo.toml.
WASM_BINDGEN_VERSION="$(sed -n 's/^wasm-bindgen[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "${BUILD_DIR}/wasm/Cargo.toml" | head -n 1)"
if [[ -z "${WASM_BINDGEN_VERSION}" ]]; then
  echo "error: could not parse wasm-bindgen version from ${BUILD_DIR}/wasm/Cargo.toml" >&2
  exit 1
fi
echo "    wasm-bindgen: ${WASM_BINDGEN_VERSION}"

# Ensure wasm32-unknown-unknown target is installed.
if ! rustup target list --toolchain "${TOOLCHAIN}" --installed | grep -qx 'wasm32-unknown-unknown'; then
  echo "==> Installing wasm32-unknown-unknown target for toolchain ${TOOLCHAIN}..."
  rustup target add --toolchain "${TOOLCHAIN}" wasm32-unknown-unknown
fi

# Ensure matching wasm-bindgen-cli version is installed.
INSTALLED_WBG=""
if command -v wasm-bindgen >/dev/null 2>&1; then
  INSTALLED_WBG="$(wasm-bindgen --version | awk '{print $2}')"
fi
if [[ "${INSTALLED_WBG}" != "${WASM_BINDGEN_VERSION}" ]]; then
  echo "==> Installing wasm-bindgen-cli ${WASM_BINDGEN_VERSION}..."
  RUSTUP_TOOLCHAIN="${TOOLCHAIN}" cargo install wasm-bindgen-cli --version "${WASM_BINDGEN_VERSION}" --locked --force
fi

# Build tailcat-web cdylib for wasm32-unknown-unknown.
echo "==> Compiling tailcat-web (wasm32-unknown-unknown, release)..."
RUSTUP_TOOLCHAIN="${TOOLCHAIN}" cargo build \
  --locked \
  --release \
  --target wasm32-unknown-unknown \
  --manifest-path "${BUILD_DIR}/wasm/Cargo.toml" \
  --target-dir "${BUILD_DIR}/wasm/target"

WASM_INPUT="${BUILD_DIR}/wasm/target/wasm32-unknown-unknown/release/tailcat_web.wasm"
TMP_OUT="${BUILD_DIR}/dist-tmp"
rm -rf "${TMP_OUT}"
mkdir -p "${TMP_OUT}" "${OUT_DIR}"

echo "==> Running wasm-bindgen..."
wasm-bindgen "${WASM_INPUT}" \
  --target web \
  --out-name tailcat \
  --out-dir "${TMP_OUT}"

mv "${TMP_OUT}/tailcat_bg.wasm" "${TMP_OUT}/main.wasm"
gzip -9 -c "${TMP_OUT}/main.wasm" > "${TMP_OUT}/main.wasm.gz"

# Replace only generated bundle files so web/public/tailcat/README.md stays intact.
rm -f "${OUT_DIR}/tailcat.js" "${OUT_DIR}/tailcat.d.ts" "${OUT_DIR}/tailcat_bg.wasm.d.ts" \
  "${OUT_DIR}/main.wasm" "${OUT_DIR}/main.wasm.gz" "${OUT_DIR}/main.wasm.zst"
cp "${TMP_OUT}/tailcat.js" "${OUT_DIR}/tailcat.js"
cp "${TMP_OUT}/main.wasm" "${OUT_DIR}/main.wasm"
cp "${TMP_OUT}/main.wasm.gz" "${OUT_DIR}/main.wasm.gz"

echo "==> Built tailcat-rs WASM assets into ${OUT_DIR}:"
ls -lh "${OUT_DIR}/tailcat.js" "${OUT_DIR}/main.wasm" "${OUT_DIR}/main.wasm.gz"
