"""The fake unit's Type=dbus start against dbusmock's stock systemd template on a private bus.

What would drift silently: the start job ends only once org.bluez has an owner, the way systemd ends the real
bluetooth.service's start (Type=dbus, BusName=org.bluez), and never before. Cockpit's service proxy resolves the
page's start on that JobRemoved, and the page then reopens its BlueZ client expecting the owner to be there.

Needs python-dbusmock and dbus-python, which the harness containers carry; a host without them skips with the reason.
Run: uv run pytest test/unit/fake-systemd -q
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
import unittest
from pathlib import Path

try:
    import dbus
    import dbus.mainloop.glib
    import dbus.service
    from dbusmock import DBusTestCase, SpawnedMock
    from gi.repository import GLib

    MISSING = ""
except ImportError as import_error:  # the containers have all three; elsewhere the class below skips
    dbus = None
    DBusTestCase = unittest.TestCase
    MISSING = str(import_error)

ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / "test" / "fake-systemd" / "00_bluetooth_unit.py"
SYSTEMD = "org.freedesktop.systemd1"
MANAGER_PATH = "/org/freedesktop/systemd1"
MANAGER_IFACE = "org.freedesktop.systemd1.Manager"
UNIT_PATH = "/org/freedesktop/systemd1/unit/bluetooth_service"
UNIT_IFACE = "org.freedesktop.systemd1.Unit"
PROPERTIES_IFACE = "org.freedesktop.DBus.Properties"
UNIT = "bluetooth.service"
BLUEZ = "org.bluez"
# The window in which the job must not end without an owner, and the bound on waiting for its end once there is one.
QUIET_SECONDS = 0.5
WAIT_SECONDS = 5.0


@unittest.skipIf(MISSING, f"needs python-dbusmock, dbus-python and PyGObject: {MISSING}")
@unittest.skipIf(
    shutil.which("dbus-daemon") is None, "needs dbus-daemon on PATH: python-dbusmock starts the private bus with it"
)
class FakeBluetoothUnit(DBusTestCase):
    """One systemd mock per test, the unit script loaded into it; the caller is the mock's own user, so StartUnit is allowed."""

    @classmethod
    def setUpClass(cls) -> None:
        dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
        cls.start_system_bus()

    def setUp(self) -> None:
        self.dbus_con = self.get_dbus(system_bus=True)
        self.addCleanup(self.dbus_con.close)
        server = SpawnedMock.spawn_with_template("systemd", {}, stdout=subprocess.DEVNULL)
        self.addCleanup(server.terminate)
        subprocess.run([sys.executable, str(SCRIPT)], check=True, env=dict(os.environ), timeout=30)
        self.manager = dbus.Interface(self.dbus_con.get_object(SYSTEMD, MANAGER_PATH), MANAGER_IFACE)
        self.removed: list[tuple[str, str]] = []
        self.dbus_con.add_signal_receiver(
            lambda _job_id, path, _name, result: self.removed.append((str(path), str(result))),
            "JobRemoved",
            MANAGER_IFACE,
            SYSTEMD,
            MANAGER_PATH,
        )

    def pump(self, seconds: float) -> None:
        loop = GLib.MainLoop()
        GLib.timeout_add(int(seconds * 1000), loop.quit)
        loop.run()

    def wait_removed(self, job: str) -> None:
        """Pumps the loop until the job's JobRemoved arrives, whatever its result; fails after WAIT_SECONDS."""

        deadline = time.monotonic() + WAIT_SECONDS
        while all(path != job for path, _result in self.removed):
            if time.monotonic() > deadline:
                raise AssertionError(f"no JobRemoved for {job} within {WAIT_SECONDS}s; seen: {self.removed}")
            self.pump(0.01)

    def active_state(self) -> str:
        unit = self.dbus_con.get_object(SYSTEMD, UNIT_PATH)
        return str(dbus.Interface(unit, PROPERTIES_IFACE).Get(UNIT_IFACE, "ActiveState"))

    def test_start_job_ends_once_bluez_is_owned_and_never_before(self) -> None:
        job = str(self.manager.StartUnit(UNIT, "replace"))

        self.pump(QUIET_SECONDS)
        self.assertEqual(self.active_state(), "activating")
        self.assertEqual(self.removed, [])

        name = dbus.service.BusName(BLUEZ, self.dbus_con)
        self.addCleanup(name.get_bus)  # keeps the name owned until the test ends
        self.wait_removed(job)
        self.assertEqual(self.active_state(), "active")
        self.assertEqual(self.removed, [(job, "done")])

    def test_start_job_ends_at_once_when_bluez_is_owned_already(self) -> None:
        name = dbus.service.BusName(BLUEZ, self.dbus_con)
        self.addCleanup(name.get_bus)

        job = str(self.manager.StartUnit(UNIT, "replace"))

        self.wait_removed(job)
        self.assertEqual(self.active_state(), "active")
        self.assertEqual(self.removed, [(job, "done")])
