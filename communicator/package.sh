#!/bin/sh
# Builds a release in dist/: the archive install.sh and the program's updater read, and SHA256SUMS.
# Releases are made and signed by .github/workflows/release-communicator.yml. By hand, for a build to install:
#   VR_LOBBY_RELEASE_PUBKEY  public key to build in; without it the program only says there is an update
#   COMMUNICATOR_VERSION     version to build in, instead of the crate's
set -eu
here=$(cd "$(dirname "$0")" && pwd)
dist="$here/dist"
name=frame-communicator
archive=$name-aarch64-unknown-linux-gnu.tar.gz

"$here/build.sh" build --release --locked -p "$name"
rm -rf "$dist"
mkdir -p "$dist/files/contrib/art" "$dist/files/licenses"
docker run --rm -v frame-communicator-target:/target:ro -v "$dist/files:/out" frame-communicator-dev \
    cp "/target/release/$name" /out/
cp "$here/install.sh" "$here/README.md" "$dist/files/"
cp "$here/contrib/$name.service" "$here/contrib/$name.desktop" "$here/contrib/$name-launch.sh" \
    "$here/contrib/register-steam-shortcut.py" "$dist/files/contrib/"
cp "$here"/contrib/art/*.png "$dist/files/contrib/art/"
cp "$here"/licenses/* "$dist/files/licenses/"
# Without macOS's metadata files and attributes in the archive.
COPYFILE_DISABLE=1 tar --no-xattrs -C "$dist/files" -czf "$dist/$archive" "$name" install.sh README.md contrib licenses
(cd "$dist" && shasum -a 256 "$archive" >SHA256SUMS)
ls -l "$dist"
