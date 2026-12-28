#!/usr/bin/env bash
set -euo pipefail

# Build, test, and lint the native Steam Frame Rust workspace inside the
# OrbStack ubuntu:24.04 ARM64 container (glibc 2.39 baseline).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE="${VR_LOBBY_FRAME_IMAGE:-vr-lobby-frame-dev:latest}"
CMD="${1:-build}"

run_in_container() {
  local workdir="/src/frame"
  if [[ "${1:-}" == "--workdir" ]]; then
    workdir="$2"
    shift 2
  fi
  docker run --rm \
    -v "${REPO_ROOT}:/src" \
    -v vr-lobby-cargo-registry:/root/.cargo/registry \
    -v vr-lobby-cargo-git:/root/.cargo/git \
    -w "${workdir}" \
    "${IMAGE}" \
    "$@"
}

case "${CMD}" in
  test)
    shift || true
    run_in_container cargo test --workspace "$@"
    ;;
  clippy)
    shift || true
    run_in_container cargo clippy --workspace --all-targets -- -D warnings "$@"
    ;;
  build)
    shift || true
    run_in_container cargo build --release --workspace "$@"
    mkdir -p "${REPO_ROOT}/frame/dist"
    for bin in vr-lobby-update vr-lobby-daemon vr-lobby-xr iris_decode_smoke steam_ui_smoke; do
      src="${REPO_ROOT}/frame/target/release/${bin}"
      if [[ -f "${src}" ]]; then
        cp "${src}" "${REPO_ROOT}/frame/dist/${bin}"
      fi
    done
    ls -lh "${REPO_ROOT}/frame/dist/"
    ;;
  sidecar-test)
    shift || true
    run_in_container --workdir /src/sidecars/moonlight cargo test "$@"
    ;;
  sidecar-clippy)
    shift || true
    run_in_container --workdir /src/sidecars/moonlight cargo clippy --all-targets -- -D warnings "$@"
    ;;
  sidecar-build)
    shift || true
    run_in_container --workdir /src/sidecars/moonlight cargo build --release "$@"
    mkdir -p "${REPO_ROOT}/frame/dist"
    cp "${REPO_ROOT}/sidecars/moonlight/target/release/vr-lobby-moonlight" "${REPO_ROOT}/frame/dist/vr-lobby-moonlight"
    ls -lh "${REPO_ROOT}/frame/dist/vr-lobby-moonlight"
    ;;
  exec)
    shift
    run_in_container "$@"
    ;;
  *)
    echo "Usage: $0 {test|clippy|build|sidecar-test|sidecar-clippy|sidecar-build|exec <cmd...>}" >&2
    exit 1
    ;;
esac
