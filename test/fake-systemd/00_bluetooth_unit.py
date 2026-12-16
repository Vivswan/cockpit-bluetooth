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

    StartUnit(ss) -> o            a Type=dbus start behind a caller check: the manager's own user (root, where the
                                  harness runs the mock) gets a job that puts the unit in activating and ends (active,
                                  JobRemoved) once org.bluez has an owner, as systemd ends the real bluetooth.service's
                                  start only when BlueZ is on the bus; any other caller gets
                                  org.freedesktop.DBus.Error.AccessDenied, as polkit refuses a plain user on a real host
"""

import os
import sys
from pathlib import Path

import dbus
from dbusmock import MOCK_IFACE, BusType, mockobject
from dbusmock.mockobject import DBusMockObject
from dbusmock.templates import systemd

UNIT = "bluetooth.service"
BLUEZ_NAME = "org.bluez"
ACCESS_DENIED = "org.freedesktop.DBus.Error.AccessDenied"
NO_SUCH_UNIT = "org.freedesktop.systemd1.NoSuchUnit"
WAIT_SECONDS = 30.0


# dbusmock registers a template's method under its Python name, so the two below are spelled as D-Bus spells them.
@dbus.service.method(systemd.MAIN_IFACE, in_signature="ss", out_signature="o", sender_keyword="sender")
def StartUnit(self: DBusMockObject, name: str, _mode: str, sender: str | None = None) -> str:  # noqa: N802
    """A Type=dbus start for the manager's own user, AccessDenied for anyone else; the job ends once org.bluez has an owner."""
    if self.connection.get_unix_user(sender) != os.getuid():
        raise dbus.exceptions.DBusException("Interactive authentication required.", name=ACCESS_DENIED)

    job_id = self.next_job_id
    self.next_job_id += 1
    job_path = f"{systemd.PATH_PREFIX}/Job/{job_id}"
    unit = mockobject.objects[self.units[str(name)]]
    unit.UpdateProperties(systemd.UNIT_IFACE, {"ActiveState": "activating"})
    self.EmitSignal(systemd.MAIN_IFACE, "JobNew", "uos", [job_id, job_path, name])

    def owned(owner: str) -> None:
        # dbus-python reports the current owner first, then every change; the job ends on the first owner it sees
        if owner == "":
            return
        watch.cancel()
        unit.UpdateProperties(systemd.UNIT_IFACE, {"ActiveState": "active"})
        self.EmitSignal(systemd.MAIN_IFACE, "JobRemoved", "uoss", [job_id, job_path, name, "done"])

    watch = self.connection.watch_name_owner(BLUEZ_NAME, owned)
    return job_path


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
