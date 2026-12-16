#!/usr/bin/python3
"""Give dbusmock's bluez5 template one adapter and two example devices once org.bluez is on the system bus.

The template starts empty. Runs first among the /harness scripts by name, so the later ones find hci0.
"""

import dbus
from dbusmock import BusType

BLUEZ_NAME = "org.bluez"
MOCK_INTERFACE = "org.bluez.Mock"
ADAPTER = "hci0"
ADAPTER_ALIAS = "Test box"
DEVICES = (
    ("00:11:22:33:44:01", "Example Keyboard"),
    ("00:11:22:33:44:02", "Example Headset"),
)
WAIT_SECONDS = 30.0


def main() -> None:
    """Add the adapter and the example devices through the template's org.bluez.Mock helpers."""
    BusType.SYSTEM.wait_for_bus_object(BLUEZ_NAME, "/", timeout=WAIT_SECONDS)

    bus = BusType.SYSTEM.get_connection()
    mock = dbus.Interface(bus.get_object(BLUEZ_NAME, "/"), MOCK_INTERFACE)
    mock.AddAdapter(ADAPTER, ADAPTER_ALIAS)

    for address, alias in DEVICES:
        mock.AddDevice(ADAPTER, address, alias)


if __name__ == "__main__":
    main()
