#!/bin/sh
# Builds the RPMs inside a Fedora container: build.sh <-bs|-ba> <spec> <dir with the two tarballs> <output dir>.
# Installs the build dependencies the spec names, so a bare image suffices.
set -eu

mode="$1"
spec="$2"
sources="$3"
output="$(mkdir -p "$4" && cd "$4" && pwd)"
topdir="$(mktemp -d)"
trap 'rm -rf "$topdir"' EXIT

dnf install -y rpm-build 'dnf5-command(builddep)'
dnf builddep -y "$spec"
rpmbuild "$mode" --define "_topdir $topdir" --define "_sourcedir $sources" "$spec"
find "$topdir" -name '*.rpm' -exec cp --verbose -t "$output" {} +
