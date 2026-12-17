#!/usr/bin/python3
"""Record bluetoothd's answers to the contract's scenarios as bluez-<version>.json, where Bluetooth is disposable.

The scenarios power the adapter off and on and rename it. They RemoveDevice the peer, which drops a stored bond. The
rfkill scenario blocks every Bluetooth radio on the host for a moment.

It runs on the release VM's server node (test/harness/nixos-vm/test.nix), whose fresh recording the nightly compares
with the committed one; the fake's own comparison runs under pytest in checks.yml (test_contract.py). It runs
anywhere else Bluetooth is disposable, a runner with btvirt controllers included.

It needs Python 3.12 or newer, dbus-python, and a running bluetoothd with a powered adapter. bluetoothd's bus policy
lets any user call it.

The rfkill scenario needs the rfkill command and the right to write /dev/rfkill (root). Without them it records as
unavailable. test/contract/rfkill.py owns that switch.

    python3 test/contract/record.py --out <directory> [--bus <address>] [--peer-address AA:BB:CC:DD:EE:FF]

The version is the answering daemon's own: the bus names its process, /proc gives its command line, and
`bluetoothd --version` prints it. Without --peer-address the discovery and device scenarios record as unavailable.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

import dbus
from rfkill import switch
from runner import Environment, Recording, Session, run

SYSTEM_BUS = "unix:path=/run/dbus/system_bus_socket"
VERSION_TIMEOUT_SECONDS = 10


def bluez_version(bus: dbus.bus.BusConnection) -> str:
    """What the bluetoothd owning org.bluez prints for --version, found through its process."""

    daemon = bus.get_object(dbus.BUS_DAEMON_NAME, dbus.BUS_DAEMON_PATH, introspect=False)
    pid = int(dbus.Interface(daemon, dbus.BUS_DAEMON_IFACE).GetConnectionUnixProcessID("org.bluez", signature="s"))
    executable = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")[0].decode()
    printed = subprocess.run(
        [executable, "--version"], check=True, capture_output=True, text=True, timeout=VERSION_TIMEOUT_SECONDS
    )

    return printed.stdout.strip()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Record bluetoothd's answers to the contract scenarios. The adapter is powered off and on and "
        "renamed, the peer is removed (which drops its bond), and every Bluetooth radio on the host is blocked for a "
        "moment: run it where all of that is disposable."
    )
    parser.add_argument("--out", required=True, type=Path, help="the directory bluez-<version>.json is written into")
    parser.add_argument("--bus", default=SYSTEM_BUS, help="the D-Bus address bluetoothd answers on")
    parser.add_argument("--peer-address", default="", help="the address of a device a scan on the adapter finds")
    args = parser.parse_args()

    environment = Environment(peer_address=args.peer_address or None, rfkill=switch())
    session = Session(args.bus, environment)
    recording = Recording(bluez_version(session.bus), run(session))
    print(recording.dump(args.out))

    return 0


if __name__ == "__main__":
    sys.exit(main())
