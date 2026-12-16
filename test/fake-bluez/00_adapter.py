#!/usr/bin/python3
"""Give dbusmock's bluez5 template one adapter and two example devices once org.bluez is on the system bus.

The template starts empty. Runs first among the /harness scripts by name, so the later ones find hci0.

A test shows the page a stopped daemon with ReleaseName on org.bluez.Mock at /, which gives up org.bluez. The bus
then denies method calls to the mock, which owns no allowed name, so the way back is a broadcast signal it listens
for:

    busctl --system emit / org.bluez.Mock ClaimName
"""

import dbus
from dbusmock import MOCK_IFACE, BusType

BLUEZ_NAME = "org.bluez"
MOCK_INTERFACE = "org.bluez.Mock"
# Runs inside the mock. The match is kept on the connection, which outlives a dbusmock Reset (world.sh runs this
# script again after one), so the listener is registered once; a default argument binds the connection, since a
# lambda in dbusmock's exec sees no `self`.
CLAIM_LISTENER = (
    "conn = self.connection\n"
    "if getattr(conn, 'claim_name_match', None) is None:\n"
    f"    conn.claim_name_match = conn.add_signal_receiver(lambda conn=conn: conn.request_name('{BLUEZ_NAME}'), "
    f"signal_name='ClaimName', dbus_interface='{MOCK_INTERFACE}')\n"
)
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

    dbusmock = dbus.Interface(bus.get_object(BLUEZ_NAME, "/"), MOCK_IFACE)
    dbusmock.AddMethod(MOCK_INTERFACE, "ReleaseName", "", "", f"self.connection.release_name('{BLUEZ_NAME}')")
    dbusmock.AddMethod(MOCK_IFACE, "ListenForClaimName", "", "", CLAIM_LISTENER)
    dbusmock.ListenForClaimName()


if __name__ == "__main__":
    main()
