#!/bin/sh
# Builds a release in dist/: the archive install.sh and the program's updater read, and SHA256SUMS.
#   COMMUNICATOR_RELEASE_PUBKEY  Ed25519 public key to build in; without it the program only says there is an update
#   COMMUNICATOR_SIGNING_KEY     file with the private key (PEM) to sign SHA256SUMS with
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dist="$here/dist"
name=frame-communicator
archive=$name-aarch64-unknown-linux-gnu.tar.gz

"$here/build.sh" build --release --locked -p "$name"
rm -rf "$dist"
mkdir -p "$dist/files/contrib" "$dist/files/licenses"
docker run --rm -v frame-communicator-target:/target:ro -v "$dist/files:/out" frame-communicator-dev \
    cp "/target/release/$name" /out/
cp "$here/install.sh" "$here/README.md" "$dist/files/"
cp "$here/contrib/$name.service" "$here/contrib/$name.desktop" "$dist/files/contrib/"
cp "$here"/licenses/* "$dist/files/licenses/"
# Without macOS's metadata files and attributes in the archive.
COPYFILE_DISABLE=1 tar --no-xattrs -C "$dist/files" -czf "$dist/$archive" "$name" install.sh README.md contrib licenses
(cd "$dist" && shasum -a 256 "$archive" >SHA256SUMS)

if [ -n "${COMMUNICATOR_SIGNING_KEY:-}" ]; then
    docker run --rm -v "$dist:/dist" -v "$COMMUNICATOR_SIGNING_KEY:/key.pem:ro" frame-communicator-dev sh -c \
        'openssl pkeyutl -sign -rawin -inkey /key.pem -in /dist/SHA256SUMS | base64 -w0 >/dist/SHA256SUMS.sig'
fi
ls -l "$dist"
