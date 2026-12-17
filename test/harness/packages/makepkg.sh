#!/bin/sh
# Builds and installs the Arch package inside an archlinux:base container: makepkg.sh <PKGBUILD> <source tarball>
# <node tarball>, the release's three files staged locally, so makepkg builds, checks the sums and installs on them
# without a download.
# makepkg refuses root, so a build user runs it, with sudo for pacman alone.
# Only base-devel is installed by hand; makepkg -s installs the depends and makedepends.
set -eu

pkgbuild="$1"
tarball="$2"
node_tarball="$3"

pacman -Syu --noconfirm --needed base-devel
useradd --create-home builder
echo 'builder ALL=(root) NOPASSWD: /usr/bin/pacman' > /etc/sudoers.d/builder
install -d -o builder -g builder /build
install -o builder -g builder -m 644 "$pkgbuild" "$tarball" "$node_tarball" /build/
su builder -c 'cd /build && makepkg -si --noconfirm'
