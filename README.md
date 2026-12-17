# cockpit-bluetooth

Manage Bluetooth from [Cockpit](https://cockpit-project.org): scan, pair, trust, connect, block, rename and forget devices from the browser.

![The Bluetooth page in Cockpit: the adapter card, the paired devices, and a scan running in the other devices card with the nearby devices it found](docs/screenshot.png)

A device's name opens its details beside the cards:

![The details of a paired keyboard open beside the device cards](docs/screenshot-details.png)

## Install

Download the package for your system from the [releases page](https://github.com/Vivswan/cockpit-bluetooth/releases).

- **Fedora, RHEL, CentOS Stream:** `sudo dnf install ./cockpit-bluetooth-*.noarch.rpm`
- **Debian, Ubuntu:** `sudo apt install ./cockpit-bluetooth_*_all.deb`
- **Arch:** with `base-devel` installed, `makepkg -si` on the release's `PKGBUILD`; makepkg downloads the release's `cockpit-bluetooth-<version>.tar.xz` and `cockpit-bluetooth-node-<version>.tar.xz` and checks their sums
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
- `rfkill`, from util-linux, for Unblock when a software switch has turned the radio off. The packages pull it in.

## Development

- **`bun run bootstrap`** installs the dependencies, the pre-commit hook and the Python test environment
- **`bun run check`** runs lint, stylelint, ruff, typecheck, knip and the unit tests
- **`uv sync`** installs the Python test environment alone; building it needs `build-essential`, `pkg-config`, `libdbus-1-dev`, `libgirepository-2.0-dev` and `libcairo2-dev`
- **`uv run pytest`** runs the Python unit tests
- **`bun run e2e`** builds the page and runs the browser tests against a real Cockpit in a container with a fake BlueZ
- **`bun run test:packages`** builds the RPM and the DEB, renders the PKGBUILD, and installs each into a clean `fedora:42`, `debian:trixie`, `centos:stream9` or `archlinux:base` container (where `makepkg -si` builds the package from the PKGBUILD and the two tarballs beside it), then loads the page from each; `HARNESS_PACKAGE_IMAGES=fedora:42,debian:trixie` picks a subset
- **`bun run dev`** keeps the page built on every source change, runs that container behind Cockpit's login page and serves a control panel for the fake world on the loopback (reach it by port forward from another machine), printing both URLs and the login, with Ctrl-C removing the container; verified on Linux podman, unverified on macOS podman machine and Docker, which publish the container's port
- **`make devel-install`** links the built page into `~/.local/share/cockpit` for a running Cockpit
- **`make clean-containers`** removes every container of this checkout, a running `make rpm` or `make deb` build or browser run included, so a build a killed make left behind goes too

## Troubleshooting

| The page says | What it means | What to do |
|---|---|---|
| Bluetooth service is stopped | bluetoothd is installed and not running; Cockpit requests D-Bus activation when the page opens with no service owner | Start Bluetooth service; this usually needs administrative access |
| Bluetooth support is not installed | the `bluez` package is missing | Install Bluetooth support, when Cockpit's package dialog offers it, or install `bluez` yourself |
| Bluetooth service is disabled by system policy | `bluetooth.service` is masked | `systemctl unmask bluetooth.service` |
| Bluetooth service could not be checked | systemd did not answer about `bluetooth.service` | Check again; View logs if it repeats |
| Bluetooth service cannot load | the unit has an error | View logs |
| Bluetooth service is unavailable | the unit reports running, but nothing answers on the bus | View logs; restart the service |
| You don't have permission to manage Bluetooth. | access to the Bluetooth service was denied, by this host's D-Bus policy or by BlueZ | turn on administrative access, which retries through the privileged bridge; Check again retries as you are |
| Connection to this computer was lost. | Cockpit lost contact with Bluetooth, or the system bus did not reply | Check again, or reconnect the session |
| No Bluetooth adapter found | no adapter is present | connect one and Check again |
| Radio switched off by a hardware or software switch. | an rfkill block | Unblock lifts a software block and needs administrative access; a hardware switch is the machine's own; the page reads the switch again every few seconds while the adapter is off |
| Limited access in the top bar | the session has no administrative access | scanning, pairing and connecting work without it where the host's BlueZ policy allows them (the tested distributions do); starting the service usually needs it; unblocking the radio always does |

## Licence

Individual and Small Organization License 1.1.0, see [LICENSE.md](LICENSE.md).
