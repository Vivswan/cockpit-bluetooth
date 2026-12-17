"""The runner's answer classes on a private bus: bluetoothd's own refusals are answers, every other error ends the run.

What would drift silently: an error that is not bluetoothd's (the bus's own, dbus-python's, a mock's) recorded as a
refusal, so a client timeout, a dropped connection or a mock's Python error would enter a recording as bluetoothd's
answer. Run: uv run pytest test/unit/contract/test_runner.py -q
"""

from __future__ import annotations

import os
import shutil
import subprocess
import unittest
from collections.abc import Callable

try:
    import dbus
    from dbusmock import DBusTestCase, SpawnedMock
except ImportError as import_error:  # the uv environment and the containers have both; elsewhere the class skips
    dbus = None
    DBusTestCase = unittest.TestCase
    MISSING = str(import_error)
else:  # the code under test imports after the dependencies, so its own import error fails the file
    from runner import Environment, Session

    MISSING = ""

ADAPTER = "hci0"
ADAPTER_PATH = "/org/bluez/" + ADAPTER
ADAPTER_IFACE = "org.bluez.Adapter1"
MOCK_IFACE = "org.bluez.Mock"
MOCK_CONTROL_IFACE = "org.freedesktop.DBus.Mock"
NOBODY = "org.bluez.nobody"
# The error names libdbus and dbus-python raise on their own, the bus's, one no library knows yet, and no name at all.
PROPAGATED_NAMES = (
    "org.freedesktop.DBus.Error.IOError",
    "org.freedesktop.DBus.Error.NoReply",
    "org.freedesktop.DBus.Error.Timeout",
    "org.freedesktop.DBus.Error.TimedOut",
    "org.freedesktop.DBus.Error.Disconnected",
    "org.freedesktop.DBus.Error.NoServer",
    "org.freedesktop.DBus.Error.ServiceUnknown",
    "org.freedesktop.DBus.Error.NoNetwork",
    "org.example.NewTransport",
    None,
)
# Two methods the mock adapter answers like bluetoothd and like a broken mock, whose Python error dbus-python names
# org.freedesktop.DBus.Python.<exception>: (name, code).
MOCK_METHODS = (
    ("Refuse", 'raise dbus.exceptions.DBusException("Does Not Exist", name="org.bluez.Error.DoesNotExist")'),
    ("Broken", "undefined_name"),
)


def raising(name: str | None) -> Callable[[], None]:
    """A call that fails with the given D-Bus error name, as a call site inside error_name would."""

    def call() -> None:
        raise dbus.exceptions.DBusException("raised by the test", name=name)

    return call


@unittest.skipIf(dbus is None, f"needs python-dbusmock and dbus-python: {MISSING}")
@unittest.skipIf(
    shutil.which("dbus-daemon") is None, "needs dbus-daemon on PATH: python-dbusmock starts the private bus with it"
)
class RunnerAnswers(DBusTestCase):
    """One bluez5 mock with one bare adapter carrying the two mock methods, and a Session on the same private bus."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.start_system_bus()

    def setUp(self) -> None:
        server = SpawnedMock.spawn_with_template("bluez5", {}, stdout=subprocess.DEVNULL)
        self.addCleanup(server.terminate)
        dbus.Interface(server.obj, MOCK_IFACE).AddAdapter(ADAPTER, "Test box")
        bus = self.get_dbus(system_bus=True)
        self.addCleanup(bus.close)
        control = dbus.Interface(bus.get_object("org.bluez", ADAPTER_PATH), MOCK_CONTROL_IFACE)
        for name, code in MOCK_METHODS:
            control.AddMethod(ADAPTER_IFACE, name, "", "", code)

        self.session = Session(os.environ["DBUS_SYSTEM_BUS_ADDRESS"], Environment())

    def propagates(self, name: str | None, call: Callable[[], object]) -> None:
        """The call's error reaches the caller with its own name instead of becoming an answer."""

        with self.subTest(name=name):
            with self.assertRaises(dbus.exceptions.DBusException) as caught:
                self.session.error_name(call)
            self.assertEqual(caught.exception.get_dbus_name(), name)

    def test_only_a_bluez_refusal_is_an_answer(self) -> None:
        session = self.session
        adapter = session.adapter
        for name in PROPAGATED_NAMES:
            self.propagates(name, raising(name))

        # the same through real call sites: the bus, a method the service lacks, a mock's own Python error
        self.propagates(
            "org.freedesktop.DBus.Error.ServiceUnknown", lambda: session.bus.get_object(NOBODY, "/", introspect=False)
        )
        self.propagates(
            "org.freedesktop.DBus.Error.UnknownMethod", lambda: session.call(adapter, ADAPTER_IFACE, "NoSuchMethod")
        )
        self.propagates("org.freedesktop.DBus.Python.NameError", lambda: session.call(adapter, ADAPTER_IFACE, "Broken"))

        # bluetoothd's own refusal, raised by a call site and by the service, and a reply
        self.assertEqual(session.error_name(raising("org.bluez.Error.Failed")), "org.bluez.Error.Failed")
        refused = session.error_name(lambda: session.call(adapter, ADAPTER_IFACE, "Refuse"))
        self.assertEqual(refused, "org.bluez.Error.DoesNotExist")
        self.assertEqual(session.error_name(lambda: session.get(adapter, ADAPTER_IFACE, "Powered")), "replied")
