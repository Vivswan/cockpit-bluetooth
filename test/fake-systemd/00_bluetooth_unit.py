#!/usr/bin/python3
r"""A dbusmock template for the systemd fake: bluetooth.service, and what Cockpit's service.js asks of the Manager.

Loaded with AddTemplate into the running mock that dbusmock's stock `systemd` template started; run as a script,
it waits for that mock on the system bus and loads itself once (world.sh runs it again after the dev panel's reset
of the BlueZ mock, and the unit is then already there). The unit starts loaded and inactive; a test moves it with
dbusmock's own UpdateProperties on the unit object, for example to a running service:

    busctl --system call org.freedesktop.systemd1 /org/freedesktop/systemd1/unit/bluetooth_service \
        org.freedesktop.DBus.Mock UpdateProperties 'sa{sv}' org.freedesktop.systemd1.Unit 1 ActiveState s active

Added to org.freedesktop.systemd1.Manager, which the stock template leaves without them:

    LoadUnit(s name) -> o         the unit's path, as service.js asks before it watches the unit
    Subscribe(), Unsubscribe()    no-ops; service.js subscribes once per page

Overridden on it:

    StartUnit(ss) -> o            the stock one, behind a caller check: root starts the unit, any other caller gets
                                  org.freedesktop.DBus.Error.AccessDenied, as polkit refuses a plain user on a real host
"""

import sys
from pathlib import Path

import dbus
from dbusmock import MOCK_IFACE, BusType
from dbusmock.mockobject import DBusMockObject
from dbusmock.templates import systemd

UNIT = "bluetooth.service"
ACCESS_DENIED = "org.freedesktop.DBus.Error.AccessDenied"
NO_SUCH_UNIT = "org.freedesktop.systemd1.NoSuchUnit"
WAIT_SECONDS = 30.0


# dbusmock registers a template's method under its Python name, so the two below are spelled as D-Bus spells them.
@dbus.service.method(systemd.MAIN_IFACE, in_signature="ss", out_signature="o", sender_keyword="sender")
def StartUnit(self: DBusMockObject, name: str, mode: str, sender: str | None = None) -> str:  # noqa: N802
    """The stock start for root; AccessDenied for anyone else."""
    if self.connection.get_unix_user(sender) != 0:
        raise dbus.exceptions.DBusException("Interactive authentication required.", name=ACCESS_DENIED)

    return systemd.StartUnit(self, name, mode)


@dbus.service.method(systemd.MAIN_IFACE, in_signature="s", out_signature="o")
def LoadUnit(self: DBusMockObject, name: str) -> dbus.ObjectPath:  # noqa: N802
    """The unit's object path, from the table the stock template keeps."""
    path = self.units.get(str(name))
    if path is None:
        raise dbus.exceptions.DBusException(f"Unit {name} not loaded.", name=NO_SUCH_UNIT)

    return dbus.ObjectPath(path)


def load(mock: DBusMockObject, _parameters: dict[str, object]) -> None:
    """Add the unit and the two subscription no-ops; dbusmock registered the methods above before calling this."""
    systemd.AddMockUnit(mock, UNIT)
    mock.AddMethods(systemd.MAIN_IFACE, [("Subscribe", "", "", ""), ("Unsubscribe", "", "", "")])


def main() -> int:
    """Load this file as a template into the systemd mock on the system bus, unless the unit is already there."""
    BusType.SYSTEM.wait_for_bus_object(systemd.BUS_NAME, systemd.MAIN_OBJ, timeout=WAIT_SECONDS)

    manager = dbus.SystemBus().get_object(systemd.BUS_NAME, systemd.MAIN_OBJ)
    try:
        dbus.Interface(manager, systemd.MAIN_IFACE).GetUnit(UNIT)
    except dbus.exceptions.DBusException:
        dbus.Interface(manager, MOCK_IFACE).AddTemplate(
            str(Path(__file__).resolve()), dbus.Dictionary({}, signature="sv")
        )

    return 0


if __name__ == "__main__":
    sys.exit(main())
