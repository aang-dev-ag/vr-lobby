#!/bin/sh
# Runs cargo for the Frame (ARM64 Linux) in a container: ./build.sh build --release, ./build.sh test, ...
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")
image=frame-communicator-dev
docker image inspect "$image" >/dev/null 2>&1 || docker build -t "$image" - <"$here/Dockerfile.dev"
exec docker run --rm \
    -v "$repo:/src" \
    -v frame-communicator-target:/target \
    -v frame-communicator-cargo:/root/.cargo/registry \
    -e CARGO_TARGET_DIR=/target \
    ${COMM_DUMP_DIR:+-v "$COMM_DUMP_DIR:/dump" -e COMM_DUMP_DIR=/dump} \
    ${VR_LOBBY_RELEASE_PUBKEY:+-e VR_LOBBY_RELEASE_PUBKEY} \
    ${COMMUNICATOR_VERSION:+-e COMMUNICATOR_VERSION} \
    -w /src/communicator \
    "$image" cargo "$@"
