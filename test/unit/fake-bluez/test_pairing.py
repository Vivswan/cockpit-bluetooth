"""The pairing fake's armed PIN against a real bluez5 mock on a private bus: what 20_pairing.py's ArmNextPair holds.

What would drift silently: the enforcement of a non-empty armed PIN, which nothing else pins. The fake's other tests
arm an empty value (test/unit/pairing/test_fake.py, test/e2e/pairing.spec.ts) and would stay green with the armed PIN
ignored again, while the dev panel's row says 0000 pairs. The stored pin kind (SetPairingBehaviour) keeps its 0000,
which the same instruction field carries. The DefaultAgent property the dev panel's incoming rows read follows the
template's own moves of the default agent, which nothing but this property shows.

Needs python-dbusmock, dbus-python and PyGObject, which the harness containers carry; a host without them skips.
Run: uv run pytest test/unit/fake-bluez -q
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

try:
    import dbus
    import dbus.mainloop.glib
    import gi
    from dbusmock import DBusTestCase, SpawnedMock

    gi.require_version("Gio", "2.0")
    from gi.repository import Gio, GLib
    from test_devices import Signals

    MISSING = ""
except ImportError as import_error:  # the containers have all three; elsewhere the class below skips
    dbus = None
    DBusTestCase = unittest.TestCase
    MISSING = str(import_error)

ROOT = Path(__file__).resolve().parents[3]
SCRIPTS = ROOT / "test" / "fake-bluez"
BLUEZ = "org.bluez"
ADAPTER = "hci0"
MANAGER_PATH = "/org/bluez"
MOCK_IFACE = "org.bluez.Mock"
AGENT_MANAGER_IFACE = "org.bluez.AgentManager1"
DEVICE_IFACE = "org.bluez.Device1"
PROPERTIES_IFACE = "org.freedesktop.DBus.Properties"
AUTHENTICATION_FAILED = "org.bluez.Error.AuthenticationFailed"
AGENT_PATH = "/test/pin_agent"
AGENT_XML = """
<node>
  <interface name="org.bluez.Agent1">
    <method name="Release"/>
    <method name="RequestPinCode">
      <arg type="o" name="device" direction="in"/>
      <arg type="s" name="pincode" direction="out"/>
    </method>
    <method name="Cancel"/>
  </interface>
</node>
"""
# The bound on a Pair, Gio's own: the fake answers within a round trip of the agent's reply, or the test has failed.
PAIR_TIMEOUT_MS = 5000
# One unpaired device per case, so a case never meets the pairing an earlier one left.
ADDRESS_BLOCK = "AA:BB:CC:DD:EE:0"


def default_agent_cleared(args: tuple) -> bool:
    """A PropertiesChanged on org.bluez.Mock that carries DefaultAgent going empty."""

    return args[0] == MOCK_IFACE and "DefaultAgent" in args[1] and str(args[1]["DefaultAgent"]) == ""


class PinAgent:
    """An Agent1 on its own connection that answers RequestPinCode with whatever `pin` says at the time.

    It registers itself and calls Pair, so the mock routes the device's prompt here, as agent_get() picks the caller's own agent.

    Attributes:
        bus: its connection.
        pin: the answer to the next RequestPinCode.
    """

    def __init__(self, address: str) -> None:
        flags = Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION
        self.bus = Gio.DBusConnection.new_for_address_sync(address, flags, None, None)
        self.pin = ""
        info = Gio.DBusNodeInfo.new_for_xml(AGENT_XML).interfaces[0]
        self.bus.register_object(AGENT_PATH, info, self.on_method_call, None, None)
        parameters = GLib.Variant("(os)", [AGENT_PATH, "KeyboardDisplay"])
        self.bus.call_sync(
            BLUEZ,
            MANAGER_PATH,
            AGENT_MANAGER_IFACE,
            "RegisterAgent",
            parameters,
            None,
            Gio.DBusCallFlags.NONE,
            PAIR_TIMEOUT_MS,
            None,
        )

    def on_method_call(
        self,
        _bus: Gio.DBusConnection,
        _sender: str,
        _path: str,
        _iface: str,
        method: str,
        _parameters: GLib.Variant,
        invocation: Gio.DBusMethodInvocation,
    ) -> None:
        if method == "RequestPinCode":
            invocation.return_value(GLib.Variant("(s)", [self.pin]))
            return

        invocation.return_value(None)

    def pair(self, path: str) -> str | None:
        """Call Device1.Pair and serve the prompt it brings; None once paired, else the error name.

        A failure of the call itself (Gio's timeout, a closed connection) has no remote name and is a failure all
        the same: its message, never None.
        """

        loop = GLib.MainLoop()
        outcome: list[str | None] = []

        def done(bus: Gio.DBusConnection, result: Gio.AsyncResult) -> None:
            try:
                bus.call_finish(result)
                outcome.append(None)
            except GLib.Error as error:
                outcome.append(Gio.DBusError.get_remote_error(error) or f"local failure: {error.message}")
            finally:
                loop.quit()

        self.bus.call(
            BLUEZ, path, DEVICE_IFACE, "Pair", None, None, Gio.DBusCallFlags.NONE, PAIR_TIMEOUT_MS, None, done
        )
        loop.run()

        return outcome[0]

    def close(self) -> None:
        if not self.bus.is_closed():
            self.bus.close_sync(None)


@unittest.skipIf(dbus is None, f"needs python-dbusmock, dbus-python and PyGObject: {MISSING}")
@unittest.skipIf(
    shutil.which("dbus-daemon") is None, "needs dbus-daemon on PATH: python-dbusmock starts the private bus with it"
)
class FakeBluezArmedPin(DBusTestCase):
    """One bluez5 mock per test with the three harness files, and the PIN agent registered on the private bus."""

    @classmethod
    def setUpClass(cls) -> None:
        # the signal recorder's receivers need dbus-python's GLib integration, set before any connection is made
        dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
        cls.start_system_bus()

    def setUp(self) -> None:
        self.dbus_con = self.get_dbus(system_bus=True)
        self.addCleanup(self.dbus_con.close)
        server = SpawnedMock.spawn_with_template("bluez5", {}, stdout=subprocess.DEVNULL)
        self.addCleanup(server.terminate)
        self.root = dbus.Interface(server.obj, MOCK_IFACE)
        for script in ("00_adapter.py", "10_devices.py", "20_pairing.py"):
            subprocess.run([sys.executable, str(SCRIPTS / script)], check=True, env=dict(os.environ), timeout=30)

        manager = self.dbus_con.get_object(BLUEZ, MANAGER_PATH)
        self.mock = dbus.Interface(manager, MOCK_IFACE)
        self.properties = dbus.Interface(manager, PROPERTIES_IFACE)
        self.agent = PinAgent(os.environ["DBUS_SYSTEM_BUS_ADDRESS"])
        self.addCleanup(self.agent.close)

    def paired(self, path: str) -> bool:
        device = self.dbus_con.get_object(BLUEZ, path)

        return bool(dbus.Interface(device, PROPERTIES_IFACE).Get(DEVICE_IFACE, "Paired"))

    def default_agent(self) -> str:
        return str(self.properties.Get(MOCK_IFACE, "DefaultAgent"))

    def agent_calls(self) -> list[str]:
        """The mock's record of Agent1 calls, oldest first: "<method> <agent connection> <device>"."""

        return [str(entry) for entry in self.properties.Get(MOCK_IFACE, "AgentCalls")]

    def test_an_armed_pin_pairs_on_that_pin_alone_and_an_empty_arm_takes_any(self) -> None:
        cases = (
            ("armed 0042, answered 0042", ("ArmNextPair", "0042"), "0042", None),
            ("armed 0042, answered 0000", ("ArmNextPair", "0042"), "0000", AUTHENTICATION_FAILED),
            ("armed with no PIN, answered 1234", ("ArmNextPair", ""), "1234", None),
            ("the stored pin kind, answered 0000", ("SetPairingBehaviour", "pin"), "0000", None),
            ("the stored pin kind, answered 1234", ("SetPairingBehaviour", "pin"), "1234", AUTHENTICATION_FAILED),
        )
        for index, (name, (method, value), answer, outcome) in enumerate(cases, start=1):
            with self.subTest(case=name):
                address = f"{ADDRESS_BLOCK}{index}"
                path = str(self.root.AddDevice(ADAPTER, address, f"Device {index}"))
                if method == "ArmNextPair":
                    self.mock.ArmNextPair(path, "RequestPinCode", value)
                else:
                    self.mock.SetPairingBehaviour(dbus.ObjectPath(path), value)
                self.agent.pin = answer

                self.assertEqual(self.agent.pair(path), outcome)

                # this device's prompt reached the agent and its answer came back before the Pair ended: a mismatch
                # fails after the prompt, never instead of it, and an empty arm asks all the same
                self.assertEqual(self.agent_calls()[-1], f"RequestPinCode {self.agent.bus.get_unique_name()} {path}")
                self.assertEqual(str(self.properties.Get(MOCK_IFACE, "LastAgentReply")), f"RequestPinCode:{answer}")
                self.assertEqual(self.paired(path), outcome is None)

    def test_default_agent_follows_every_move_the_manager_makes(self) -> None:
        manager = dbus.Interface(self.dbus_con.get_object(BLUEZ, MANAGER_PATH), AGENT_MANAGER_IFACE)
        other = dbus.ObjectPath("/test/other_agent")

        # the template makes the first agent registered the default; a second registration leaves it
        self.assertEqual(self.default_agent(), AGENT_PATH)
        manager.RegisterAgent(other, "NoInputNoOutput")
        self.assertEqual(self.default_agent(), AGENT_PATH)

        manager.RequestDefaultAgent(other)
        self.assertEqual(self.default_agent(), str(other))

        # the template hands the default to the last agent left
        manager.UnregisterAgent(other)
        self.assertEqual(self.default_agent(), AGENT_PATH)

        # the agent's connection goes, as a closed page's does: the owner-change callback forgets it, and nobody is left
        signals = Signals(self.dbus_con)
        self.agent.close()
        signals.wait("PropertiesChanged", MANAGER_PATH, default_agent_cleared)
        self.assertEqual(self.default_agent(), "")
