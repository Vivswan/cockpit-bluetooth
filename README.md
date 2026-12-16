# cockpit-bluetooth

Manage Bluetooth from Cockpit, the Linux web console.

| Job | From the page |
| --- | --- |
| Adapter | power on and off, rename, discoverable and pairable with timeouts, several adapters |
| Scan | start and stop, classic, LE or both, signal strength while scanning |
| Devices | pair, cancel pairing, connect, disconnect, trust, block, rename, forget |
| Pairing prompts | enter or show a PIN, enter or show a passkey, confirm a passkey, allow an incoming request |
| Details | kind badge, address, battery, profiles by name, class and appearance decoded |
| Recovery | start the Bluetooth service, install it when missing, turn a switched-off radio back on |

Every device kind is listed. Audio, input, phone, computer and wearable devices get a badge. The page manages Bluetooth and never drives the device: volume, playback and codecs stay with your audio stack.

## Requirements

| Needs | Minimum or package | Why |
| --- | --- | --- |
| Cockpit | 314 or newer | the page runs inside it |
| BlueZ | 5.50 or newer | features a daemon lacks, like battery readings, are hidden rather than broken |
| Python 3 with PyGObject | `python3-gi` on Debian and Ubuntu, `python3-gobject-base` on Fedora, `python-gobject` on Arch | the pairing prompts come through a small helper the page starts on the host |
| A Bluetooth adapter | any BlueZ supports | without one the page says so and waits for hotplug |

## Install

Every release on the [releases page](https://github.com/Vivswan/cockpit-bluetooth/releases) carries the tarball, an RPM, a DEB and a PKGBUILD. Pick the row for your system, then reload Cockpit and open "Bluetooth" in the menu.

| System | Command |
| --- | --- |
| Fedora, RHEL, CentOS Stream | `sudo dnf install ./cockpit-bluetooth-*.noarch.rpm` |
| Debian, Ubuntu | `sudo apt install ./cockpit-bluetooth_*_all.deb` |
| Arch | with `base-devel` installed: download `PKGBUILD` next to the two tarballs, then `makepkg -si` |
| Any distribution | with `make` and `gettext` installed: `tar xf cockpit-bluetooth-<version>.tar.xz`, `cd cockpit-bluetooth`, `sudo make install PREFIX=/usr` |
| NixOS | the flake, below |

NixOS, in the flake that builds the machine:

```nix
{
  inputs.cockpit-bluetooth.url = "github:Vivswan/cockpit-bluetooth/v<version>";

  outputs = { nixpkgs, cockpit-bluetooth, ... }: {
    nixosConfigurations.<machine> = nixpkgs.lib.nixosSystem {
      modules = [
        ./configuration.nix
        cockpit-bluetooth.nixosModules.default
        {
          services.cockpit.bluetooth.enable = true;
          nixpkgs.config.allowUnfreePackages = [ "cockpit-bluetooth" ];
        }
      ];
    };
  };
}
```

Without the module, on a machine that already has `services.cockpit.enable = true` and `hardware.bluetooth.enable = true`, add the package to `services.cockpit.plugins`: `cockpit-bluetooth.packages.${pkgs.system}.default`.

## Permissions

| Cockpit access | What works |
| --- | --- |
| Limited | every action on adapters and devices: BlueZ's policy since 5.51, as Fedora, Debian, Ubuntu, Arch and NixOS ship it, lets any local user talk to the daemon; plain BlueZ 5.50 limited that to root, console users and the `lp` group |
| Administrative | also starting the Bluetooth service, installing it, and turning a switched-off radio back on; the page offers the switch when a step needs it |

The page talks to BlueZ as the logged-in Cockpit user, or as root while administrative access is on. The host's BlueZ policy decides who may pair: `bluetooth.conf` under `/usr/share/dbus-1/system.d/`, under `/etc/dbus-1/system.d/` on older releases, or inside the `bluez` package on NixOS.

## Troubleshooting

| You see | It means | Do |
| --- | --- | --- |
| "Bluetooth" is missing from Cockpit's menu | the page is not installed where this Cockpit looks, or Cockpit is older than 314 | `cockpit-bridge --version` for the version, `cockpit-bridge --packages` to see whether `bluetooth` is listed |
| "Bluetooth service is stopped" | `bluetooth.service` is not running | press "Start Bluetooth service", or `sudo systemctl start bluetooth`; `sudo systemctl enable bluetooth` keeps it on after a reboot |
| "Radio switched off" | rfkill blocks the adapter, by software or a hardware switch | press "Unblock"; a hardware switch has to be flipped on the machine |
| The page says the pairing helper could not start | the host lacks PyGObject | install it from the table above, then reload the page; every pairing started from the page goes through the helper |
| A device drops its link and does not come back by itself | after a link loss BlueZ reconnects a device only when one of its profiles is listed in `ReconnectUUIDs`, as often as `ReconnectAttempts` allows | check both keys in `/etc/bluetooth/main.conf` |

The page's "View logs" link opens Cockpit's journal filtered to `bluetooth.service`.

## Development

| Command | Does |
| --- | --- |
| `bun run bootstrap` | installs dependencies and the pre-commit hook |
| `bun run check` | lint, stylelint, typecheck, knip, unit tests |
| `bun run e2e` | builds the page and runs the browser tests against a real Cockpit in a container with a fake BlueZ |
| `make devel-install` | links the built page into `~/.local/share/cockpit` for a running Cockpit |

The page is TypeScript and React with PatternFly, built with esbuild as Cockpit's own apps are. The pairing helper is one Python file that uses PyGObject. A NixOS test boots three virtual machines, two of them Bluetooth endpoints with virtual controllers, and pairs them through the page.

## Licence

Individual and Small Organization License 1.1.0, see [LICENSE.md](LICENSE.md).
