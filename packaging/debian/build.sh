#!/bin/sh
# Builds the Debian package inside a debian:trixie container:
# build.sh <upstream version> <tarball> <node tarball> <debian dir> <output dir>.
# The source tree gets the node tarball unpacked as node/ and the rendered packaging/debian as debian/; its .in and
# .template sources stay out of the package. Installs the Build-Depends, so a bare image suffices.
set -eu

version="$1"
tarball="$2"
node_tarball="$3"
debian_dir="$4"
output="$(mkdir -p "$5" && cd "$5" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y --no-install-recommends build-essential debhelper devscripts equivs lintian
mkdir -p "$work/cockpit-bluetooth/node"
cp "$tarball" "$work/cockpit-bluetooth_$version.orig.tar.xz"
cp "$node_tarball" "$work/cockpit-bluetooth_$version.orig-node.tar.xz"
tar -xf "$tarball" -C "$work/cockpit-bluetooth" --strip-components=1
tar -xf "$node_tarball" -C "$work/cockpit-bluetooth/node" --strip-components=1
cp -r "$debian_dir/." "$work/cockpit-bluetooth/debian"
rm -f "$work/cockpit-bluetooth/debian/"*.in "$work/cockpit-bluetooth/debian/"*.template
chmod +x "$work/cockpit-bluetooth/debian/rules"
cd "$work/cockpit-bluetooth"
mk-build-deps --install --remove --tool 'apt-get -y --no-install-recommends' debian/control
dpkg-buildpackage -us -uc -b
lintian --fail-on error ../*.changes
cp --verbose ../*.deb "$output"
