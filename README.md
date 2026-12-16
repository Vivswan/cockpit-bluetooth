# cockpit-bluetooth

Manage Bluetooth from [Cockpit](https://cockpit-project.org): scan, pair, trust, connect, block, rename and forget devices from the browser.

## Install

Download the package for your system from the [releases page](https://github.com/Vivswan/cockpit-bluetooth/releases).

- **Fedora, RHEL, CentOS Stream:** `sudo dnf install ./cockpit-bluetooth-*.noarch.rpm`
- **Debian, Ubuntu:** `sudo apt install ./cockpit-bluetooth_*_all.deb`
- **Arch:** with `base-devel` installed, `makepkg -si` with the release's `PKGBUILD` beside the two tarballs
- **NixOS:** the flake, below
- **Any other distribution:** the source tarball, below

Any other distribution, with `make` and `gettext` installed:

```sh
tar xf cockpit-bluetooth-[0-9]*.tar.xz
cd cockpit-bluetooth
sudo make install PREFIX=/usr
```

NixOS, in the flake that builds the machine:

```nix
inputs.cockpit-bluetooth.url = "github:Vivswan/cockpit-bluetooth/v<version>";

# in the machine's modules
cockpit-bluetooth.nixosModules.default
{
  services.cockpit.bluetooth.enable = true;
  nixpkgs.config.allowUnfreePackages = [ "cockpit-bluetooth" ];
}
```

Without the module, on a machine that already has `services.cockpit.enable` and `hardware.bluetooth.enable` on, add `cockpit-bluetooth.packages.${pkgs.system}.default` to `services.cockpit.plugins`.

Then reload Cockpit and open "Bluetooth" in the menu.

## Requirements

- Cockpit 314 or newer
- BlueZ 5.50 or newer
- Python 3 with PyGObject, for the pairing prompts. The packages pull it in. The tarball install needs `python3-gi` on Debian and Ubuntu, `python3-gobject-base` on Fedora or `python-gobject` on Arch.

## Development

- **`bun run bootstrap`** installs the dependencies, the pre-commit hook and the Python test environment
- **`bun run check`** runs lint, stylelint, ruff, typecheck, knip and the unit tests
- **`uv sync`** installs the Python test environment alone; building it needs `build-essential`, `pkg-config`, `libdbus-1-dev`, `libgirepository-2.0-dev` and `libcairo2-dev`
- **`uv run pytest`** runs the Python unit tests
- **`bun run e2e`** builds the page and runs the browser tests against a real Cockpit in a container with a fake BlueZ
- **`bun run dev`** keeps the page built on every source change, runs that container behind Cockpit's login page and serves a control panel for the fake world on the loopback (reach it by port forward from another machine), printing both URLs and the login, with Ctrl-C removing the container; verified on Linux podman, unverified on macOS podman machine and Docker, which publish the container's port
- **`make devel-install`** links the built page into `~/.local/share/cockpit` for a running Cockpit

## Licence

Individual and Small Organization License 1.1.0, see [LICENSE.md](LICENSE.md).
