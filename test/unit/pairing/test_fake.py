"""The fake's pairing hooks against two real helpers on a private bus: what dbusmock's bluez5 template cannot do alone.

What would drift silently: which agent a SimulateCancel reaches (bluetoothd's Cancel goes to the agent showing the
prompt and ends everything it shows), what the scripted Pair reports, whether the hooks survive UnregisterAgent,
a dropped connection, Release and a Reset, what a device's removal forgets on each of its paths, that a late answer
to an earlier Pair never ends a later one, and what a stored pairing behaviour makes of a Pair.

Absence is read off the mock's AgentCalls record, never off a quiet wait: the mock appends to it before a call
goes out, so once the call that must have happened is recorded, one that must not have is not.

Needs python-dbusmock, dbus-python and PyGObject, which the harness containers carry; a host without them skips.
Run: uv run pytest test/unit/pairing (the managed environment; the properties beside these need hypothesis and pytest)
"""

from __future__ import annotations

import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import unittest
from collections.abc import Callable
from pathlib import Path

try:
    import dbus
    import dbus.mainloop.glib
    import gi
    from dbusmock import DBusTestCase

    gi.require_version("Gio", "2.0")
    from gi.repository import Gio, GLib

    MISSING = ""
except ImportError as import_error:  # the containers have all three; elsewhere the class below skips
    dbus = None
    DBusTestCase = unittest.TestCase
    MISSING = str(import_error)

ROOT = Path(__file__).resolve().parents[3]
FAKE = ROOT / "test" / "fake-bluez"
# The device fixtures first, as in the harness: ExpireDevice and the case-insensitive RemoveDevice are theirs.
HOOKS = (FAKE / "10_devices.py", FAKE / "20_pairing.py")
AGENT = ROOT / "src" / "pairing" / "agent.py"
# The interpreter running the tests starts the helpers and loads the fake: the uv environment carries their
# dependencies (PyGObject, dbus-python, dbusmock), the system python3 need not.
PYTHON = sys.executable
ADAPTER = "hci0"
MANAGER_PATH = "/org/bluez"
MOCK_IFACE = "org.bluez.Mock"
MOCK_CONTROL_IFACE = "org.freedesktop.DBus.Mock"
AGENT_MANAGER_IFACE = "org.bluez.AgentManager1"
AGENT_IFACE = "org.bluez.Agent1"
DEVICE_IFACE = "org.bluez.Device1"
ADAPTER_IFACE = "org.bluez.Adapter1"
# Four seeded devices; the scenarios name them by letter.
ADDRESSES = {"D": "00:11:22:33:44:01", "E": "00:11:22:33:44:02", "F": "00:11:22:33:44:03", "G": "00:11:22:33:44:04"}
UUID_AUDIO_SOURCE = "0000110a-0000-1000-8000-00805f9b34fb"
UUID_HID_OVER_GATT = "00001812-0000-1000-8000-00805f9b34fb"
# Ends in a letter, so the device path has a case to vary: dbusmock upper-cases it, a caller may not.
LATE_ADDRESS = "00:11:22:33:44:A5"
WAIT_SECONDS = 5.0
PASSKEY = 42817
SLOW_AGENT_PATH = "/test/slow_agent"
SLOW_AGENT_XML = """
<node>
  <interface name="org.bluez.Agent1">
    <method name="Release"/>
    <method name="RequestConfirmation">
      <arg type="o" name="device" direction="in"/>
      <arg type="u" name="passkey" direction="in"/>
    </method>
    <method name="Cancel"/>
  </interface>
</node>
"""


def device_path(address: str) -> str:
    return f"/org/bluez/{ADAPTER}/dev_" + address.replace(":", "_")


class Helper:
    """A real src/pairing/agent.py as a subprocess on the private bus; its lines arrive on a queue.

    Attributes:
        proc: the helper process.
        lines: its parsed stdout lines as they arrive, None once stdout closed.
        unread: messages taken off the queue that no test step has asked for yet, in arrival order.
        name: the helper's unique bus name, known after hello.
    """

    def __init__(self, env: dict) -> None:
        self.proc = subprocess.Popen(
            [PYTHON, str(AGENT)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            text=True,
        )
        self.lines: queue.Queue = queue.Queue()
        self.unread: list[dict] = []
        self.name = ""
        threading.Thread(target=self.pump, daemon=True).start()

    def pump(self) -> None:
        for line in self.proc.stdout:
            self.lines.put(json.loads(line))

        self.lines.put(None)

    def send(self, message: dict) -> None:
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()

    def take(self, deadline: float, waiting_for: str) -> bool:
        """Move one more line into unread; False when none arrives by the deadline. A closed stdout fails."""

        try:
            message = self.lines.get(timeout=max(0.0, deadline - time.monotonic()))
        except queue.Empty:
            return False

        if message is None:
            raise AssertionError(f"the helper closed stdout while {waiting_for}; unread: {self.unread}")

        self.unread.append(message)
        return True

    def next_any(self) -> dict:
        """The oldest unread message, whatever its type, so a test can assert the order of the helper's lines."""

        deadline = time.monotonic() + WAIT_SECONDS
        while not self.unread:
            if not self.take(deadline, "waiting for any message"):
                raise AssertionError(f"no message from the helper within {WAIT_SECONDS}s")

        return self.unread.pop(0)

    def next(self, message_type: str) -> dict:
        """The oldest unread message of the type; others stay unread for later steps. Fails when none arrives in time."""

        deadline = time.monotonic() + WAIT_SECONDS
        while True:
            for index, message in enumerate(self.unread):
                if message["type"] == message_type:
                    return self.unread.pop(index)

            if not self.take(deadline, f"waiting for a {message_type}"):
                raise AssertionError(f"no {message_type} from the helper within {WAIT_SECONDS}s; unread: {self.unread}")

    def hello(self) -> dict:
        self.send({"type": "hello", "id": "h"})
        ready = self.next("ready")
        self.name = ready["unique_name"]

        return ready

    def set_default(self, on: bool) -> None:
        self.send({"type": "set-default", "id": "d", "on": on})
        self.next("result")

    def close(self) -> None:
        if self.proc.poll() is None:
            self.proc.kill()
        self.proc.wait(timeout=5)
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            stream.close()


class SlowAgent:
    """An Agent1 on its own connection that answers RequestConfirmation only when the test says so.

    Attributes:
        bus: its connection; it registers the agent and calls Pair, so the mock routes its prompts here.
        held: the RequestConfirmation invocations not answered yet, oldest first.
        outcomes: how each Pair it called ended, as None or the error name, in order.
    """

    def __init__(self, address: str) -> None:
        flags = Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION
        self.bus = Gio.DBusConnection.new_for_address_sync(address, flags, None, None)
        self.held: list[Gio.DBusMethodInvocation] = []
        self.outcomes: list[str | None] = []
        info = Gio.DBusNodeInfo.new_for_xml(SLOW_AGENT_XML).interfaces[0]
        self.bus.register_object(SLOW_AGENT_PATH, info, self.on_method_call, None, None)
        self.call_sync(
            MANAGER_PATH,
            AGENT_MANAGER_IFACE,
            "RegisterAgent",
            GLib.Variant("(os)", [SLOW_AGENT_PATH, "KeyboardDisplay"]),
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
        if method == "RequestConfirmation":
            self.held.append(invocation)
            return

        invocation.return_value(None)

    def call_sync(self, path: str, iface: str, method: str, parameters: GLib.Variant | None) -> None:
        self.bus.call_sync("org.bluez", path, iface, method, parameters, None, Gio.DBusCallFlags.NONE, 5000, None)

    def pair(self, path: str) -> None:
        """Call Device1.Pair; the outcome lands in `outcomes` when the mock answers."""

        def done(bus: Gio.DBusConnection, result: Gio.AsyncResult) -> None:
            try:
                bus.call_finish(result)
                self.outcomes.append(None)
            except GLib.Error as error:
                self.outcomes.append(Gio.DBusError.get_remote_error(error))

        self.bus.call("org.bluez", path, DEVICE_IFACE, "Pair", None, None, Gio.DBusCallFlags.NONE, 5000, None, done)

    def close(self) -> None:
        self.bus.close_sync(None)


@unittest.skipIf(dbus is None, f"needs python-dbusmock, dbus-python and PyGObject: {MISSING}")
@unittest.skipIf(
    shutil.which("dbus-daemon") is None, "needs dbus-daemon on PATH: python-dbusmock starts the private bus with it"
)
class FakeBluezPairing(DBusTestCase):
    """One bluez5 mock with the device fixtures and the pairing hooks, and two helpers per test.

    A takes the opt-in, so A is the default agent; B says hello only and registers when a test asks it to.
    """

    @classmethod
    def setUpClass(cls) -> None:
        dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
        cls.start_system_bus()
        cls.dbus_con = cls.get_dbus(system_bus=True)

    def setUp(self) -> None:
        self.mock_proc, root = self.spawn_server_template("bluez5", {}, stdout=subprocess.DEVNULL)
        self.addCleanup(self.stop_mock)
        self.root = dbus.Interface(root, MOCK_IFACE)
        self.root_control = dbus.Interface(root, MOCK_CONTROL_IFACE)
        self.env = dict(os.environ)
        self.install_hooks()
        self.seed_devices()

        manager = self.dbus_con.get_object("org.bluez", MANAGER_PATH)
        self.mock = dbus.Interface(manager, MOCK_IFACE)
        self.control = dbus.Interface(manager, MOCK_CONTROL_IFACE)
        self.properties = dbus.Interface(manager, dbus.PROPERTIES_IFACE)
        self.a = Helper(self.env)
        self.addCleanup(self.a.close)
        self.a.hello()
        self.a.set_default(True)
        self.b = Helper(self.env)
        self.addCleanup(self.b.close)
        self.b.hello()

    def install_hooks(self) -> None:
        """The harness files in their order; the pairing hooks twice, which must change nothing."""

        for hooks in (*HOOKS, HOOKS[-1]):
            subprocess.run([PYTHON, str(hooks)], check=True, env=self.env, timeout=30)

    def seed_devices(self) -> None:
        self.root.AddAdapter(ADAPTER, "Workshop computer")
        for letter, address in ADDRESSES.items():
            self.root.AddDevice(ADAPTER, address, f"Device {letter}")

    def stop_mock(self) -> None:
        self.mock_proc.terminate()
        self.mock_proc.wait()

    def path(self, letter: str) -> str:
        return device_path(ADDRESSES[letter])

    def last_reply(self) -> str:
        return str(self.properties.Get(MOCK_IFACE, "LastAgentReply"))

    def wait_last_reply(self, expected: str) -> None:
        deadline = time.monotonic() + WAIT_SECONDS
        while self.last_reply() != expected:
            if time.monotonic() > deadline:
                self.fail(f"LastAgentReply is {self.last_reply()!r}, expected {expected!r}")
            time.sleep(0.05)

    def agent_calls(self, method: str | None = None) -> list[str]:
        """The mock's record of Agent1 calls, "<method> <agent connection> <device>", those of one method if named."""

        calls = [str(entry) for entry in self.properties.Get(MOCK_IFACE, "AgentCalls")]

        return [call for call in calls if method is None or call.split(" ")[0] == method]

    def calls_to(self, helper: Helper, method: str | None = None) -> list[str]:
        return [call for call in self.agent_calls(method) if call.split(" ")[1] == helper.name]

    def method_calls(self, path: str, method: str) -> int:
        """How often the mock saw a method on the object at the path; each object keeps its own log."""

        obj = self.dbus_con.get_object("org.bluez", path)

        return len(dbus.Interface(obj, MOCK_CONTROL_IFACE).GetMethodCalls(method))

    def owner_changes_seen(self) -> int:
        return int(self.properties.Get(MOCK_IFACE, "OwnerChangesSeen"))

    def paired(self, letter: str) -> bool:
        return self.flag(letter, "Paired")

    def flag(self, letter: str, name: str) -> bool:
        device = self.dbus_con.get_object("org.bluez", self.path(letter))

        return bool(dbus.Interface(device, dbus.PROPERTIES_IFACE).Get(DEVICE_IFACE, name))

    def remove_device(self, letter: str) -> None:
        self.remove_device_at(ADAPTER, self.path(letter))

    def remove_device_at(self, adapter_name: str, path: str) -> None:
        adapter = self.dbus_con.get_object("org.bluez", f"/org/bluez/{adapter_name}")
        dbus.Interface(adapter, ADAPTER_IFACE).RemoveDevice(dbus.ObjectPath(path))

    def pair(self, helper: Helper, letter: str, message_id: str) -> dict:
        """Start a Pair from the helper and return the prompt it gets."""

        helper.send({"type": "pair", "id": message_id, "device": self.path(letter)})

        return helper.next("request")

    def hold_pin(self, helper: Helper, letter: str) -> dict:
        """Ask the default agent (the helper given) for a PIN on the device and return the held request."""

        self.mock.SimulateRequestPinCode(self.path(letter))

        return helper.next("request")

    def set_behaviour(self, letter: str, kind: str) -> None:
        self.mock.SetPairingBehaviour(dbus.ObjectPath(self.path(letter)), kind)

    def pump_until(self, condition: Callable[[], bool], what: str) -> None:
        """Iterate the GLib main context, where the slow agent lives, until the condition holds."""

        context = GLib.MainContext.default()
        deadline = time.monotonic() + WAIT_SECONDS
        while not condition():
            if time.monotonic() > deadline:
                self.fail(f"timed out waiting for {what}")
            context.iteration(False)
            time.sleep(0.005)

    def test_a_stored_pin_behaviour_asks_for_a_pin_and_pairs_on_0000_only(self) -> None:
        self.set_behaviour("D", "pin")
        request = self.pair(self.a, "D", "p1")
        self.assertEqual((request["kind"], request["incoming"]), ("request-pin", False))
        self.a.send({"type": "reply", "req": request["req"], "pin": "0"})
        self.assertEqual(
            (self.a.next("error")["name"], self.paired("D")),
            ("org.bluez.Error.AuthenticationFailed", False),
            "the PIN is the four characters 0000, not the number 0",
        )

        request = self.pair(self.a, "D", "p2")
        self.a.send({"type": "reply", "req": request["req"], "pin": "1234"})
        self.assertEqual(
            (self.a.next("error")["name"], self.paired("D")),
            ("org.bluez.Error.AuthenticationFailed", False),
            "four other characters are a wrong PIN too",
        )

        request = self.pair(self.a, "D", "p3")
        self.a.send({"type": "reply", "req": request["req"], "pin": "0000"})
        self.assertEqual(self.a.next("result")["id"], "p3")
        self.assertEqual((self.paired("D"), self.last_reply()), (True, "RequestPinCode:0000"))

    def test_a_stored_passkey_confirm_behaviour_asks_to_confirm_000000(self) -> None:
        self.set_behaviour("E", "passkey-confirm")
        request = self.pair(self.a, "E", "p1")
        self.assertEqual((request["kind"], request["passkey"], request["incoming"]), ("confirm", 0, False))
        self.a.send({"type": "reply", "req": request["req"], "ok": True})
        self.assertEqual(self.a.next("result")["id"], "p1")
        self.assertEqual((self.paired("E"), self.last_reply()), (True, "RequestConfirmation:ok"))

    def test_behaviours_are_per_device_and_just_works_replaces_an_earlier_one(self) -> None:
        self.set_behaviour("F", "refuse")
        self.set_behaviour("G", "refuse")
        self.set_behaviour("F", "just-works")

        self.a.send({"type": "pair", "id": "p1", "device": self.path("F")})
        self.assertEqual(self.a.next("result")["id"], "p1")
        self.assertTrue(self.paired("F"))

        self.a.send({"type": "pair", "id": "p2", "device": self.path("G")})
        self.assertEqual(self.a.next("error")["name"], "org.bluez.Error.AuthenticationFailed")
        self.assertFalse(self.paired("G"))
        self.assertEqual(self.agent_calls(), [], "neither Pair asked the agent anything")

    def test_an_armed_pair_runs_before_the_stored_behaviour_and_removal_forgets_both(self) -> None:
        self.set_behaviour("D", "refuse")
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        request = self.pair(self.a, "D", "p1")
        self.assertEqual(request["kind"], "confirm")
        self.a.send({"type": "reply", "req": request["req"], "ok": False, "reason": "rejected"})
        self.assertEqual(self.a.next("error")["name"], "org.bluez.Error.AuthenticationRejected")
        self.a.send({"type": "pair", "id": "p2", "device": self.path("D")})
        self.assertEqual(
            self.a.next("error")["name"], "org.bluez.Error.AuthenticationFailed", "the stored kind applies next"
        )

        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        self.remove_device("D")
        self.root.AddDevice(ADAPTER, ADDRESSES["D"], "Device D again")
        self.a.send({"type": "pair", "id": "p3", "device": self.path("D")})
        self.assertEqual(self.a.next("result")["id"], "p3", "a device re-added at the address starts clean")
        self.assertTrue(self.paired("D"))
        self.assertEqual(
            self.agent_calls("RequestConfirmation"), [f"RequestConfirmation {self.a.name} {self.path('D')}"]
        )

    def test_each_way_of_removing_the_device_object_forgets_its_behaviour(self) -> None:
        late = str(self.root.AddDevice(ADAPTER, LATE_ADDRESS, "Late device"))
        self.assertNotEqual(late.lower(), late, "the alternate-case removal must name a path spelt differently")
        removals = (
            ("RemoveDevice with the path in another case", lambda: self.remove_device_at(ADAPTER, late.lower())),
            ("ExpireDevice", lambda: self.mock.ExpireDevice(late)),
            ("RemoveAdapterWithDevices", lambda: self.root.RemoveAdapterWithDevices(ADAPTER)),
            ("RemoveObject over the bus", lambda: self.root_control.RemoveObject(late)),
        )

        for name, remove in removals:
            with self.subTest(name):
                self.mock.SetPairingBehaviour(dbus.ObjectPath(late), "refuse")
                self.a.send({"type": "pair", "id": "p1", "device": late})
                self.assertEqual(self.a.next("error")["name"], "org.bluez.Error.AuthenticationFailed")

                remove()
                if name == "RemoveAdapterWithDevices":
                    self.root.AddAdapter(ADAPTER, "Workshop computer")
                self.assertEqual(str(self.root.AddDevice(ADAPTER, LATE_ADDRESS, "Late device again")), late)
                self.a.send({"type": "pair", "id": "p2", "device": late})
                self.assertEqual(self.a.next("result")["id"], "p2")

                self.remove_device_at(ADAPTER, late)
                self.assertEqual(str(self.root.AddDevice(ADAPTER, LATE_ADDRESS, "Late device")), late)

    def test_set_pairing_behaviour_refuses_an_unknown_kind_and_an_unknown_device(self) -> None:
        with self.assertRaises(dbus.exceptions.DBusException) as refused:
            self.set_behaviour("D", "magic")
        self.assertEqual(refused.exception.get_dbus_name(), "org.bluez.Mock.InvalidArguments")

        with self.assertRaises(dbus.exceptions.DBusException) as refused:
            self.mock.SetPairingBehaviour(dbus.ObjectPath(device_path(LATE_ADDRESS)), "pin")
        self.assertEqual(refused.exception.get_dbus_name(), "org.bluez.Mock.NoSuchDevice")

    def test_a_scripted_pair_ends_as_the_agent_answered(self) -> None:
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        request = self.pair(self.a, "D", "p1")
        self.assertEqual((request["kind"], request["passkey"], request["incoming"]), ("confirm", PASSKEY, False))
        self.a.send({"type": "reply", "req": request["req"], "ok": True})
        self.assertEqual(self.a.next("result")["id"], "p1")
        self.assertEqual((self.paired("D"), self.last_reply()), (True, "RequestConfirmation:ok"))

        self.mock.ArmNextPair(self.path("E"), "RequestConfirmation", str(PASSKEY))
        request = self.pair(self.a, "E", "p2")
        self.a.send({"type": "reply", "req": request["req"], "ok": False, "reason": "rejected"})
        self.assertEqual(self.a.next("error")["name"], "org.bluez.Error.AuthenticationRejected")
        self.assertEqual((self.paired("E"), self.last_reply()), (False, "RequestConfirmation:org.bluez.Error.Rejected"))

        self.mock.FailNextPair(self.path("E"), "org.bluez.Error.AuthenticationTimeout")
        self.mock.ArmNextPair(self.path("E"), "RequestPinCode", "")
        request = self.pair(self.a, "E", "p3")
        self.assertEqual(request["kind"], "request-pin", "the latest instruction wins")
        self.a.send({"type": "reply", "req": request["req"], "pin": "0042"})
        self.assertEqual(self.a.next("result")["id"], "p3")
        self.assertEqual((self.paired("E"), self.last_reply()), (True, "RequestPinCode:0042"))

        self.mock.FailNextPair(self.path("F"), "org.bluez.Error.AuthenticationFailed")
        self.a.send({"type": "pair", "id": "p4", "device": self.path("F")})
        self.assertEqual(self.a.next("error")["name"], "org.bluez.Error.AuthenticationFailed")

        self.a.send({"type": "pair", "id": "p5", "device": self.path("D")})
        self.assertEqual(self.a.next("error")["name"], "org.bluez.Error.AlreadyExists")

    def test_a_display_armed_pair_waits_the_device_turns_paired_first_and_finish_pair_ends_it(self) -> None:
        with self.assertRaises(dbus.exceptions.DBusException) as refused:
            self.mock.MarkPaired(self.path("D"))
        self.assertEqual(refused.exception.get_dbus_name(), "org.bluez.Mock.InvalidArguments")

        self.mock.ArmNextPair(self.path("D"), "DisplayPasskey", "123456")
        request = self.pair(self.a, "D", "p1")
        self.assertEqual(
            (request["kind"], request["passkey"], request["entered"], request["incoming"]),
            ("display-passkey", 123456, 0, False),
        )
        self.wait_last_reply("DisplayPasskey:ok")
        self.assertFalse(self.paired("D"))

        bonded_changes: list[bool] = []

        def on_changed(_iface: str, changed: dict, _invalidated: list, path: str | None = None) -> None:
            if path == self.path("D") and "Bonded" in changed:
                bonded_changes.append(bool(changed["Bonded"]))

        watch = self.dbus_con.add_signal_receiver(
            on_changed, signal_name="PropertiesChanged", dbus_interface=dbus.PROPERTIES_IFACE, path_keyword="path"
        )
        self.addCleanup(watch.remove)
        self.mock.MarkPaired(self.path("D"))
        self.assertEqual(self.a.next("paired"), {"type": "paired", "id": "p1", "device": self.path("D")})
        self.assertEqual((self.paired("D"), self.flag("D", "Bonded")), (True, True))
        # the bond is stored, so a disconnect while the Pair still waits keeps the pairing
        self.root.ConnectDevice(ADAPTER, ADDRESSES["D"])
        dbus.Interface(self.dbus_con.get_object("org.bluez", self.path("D")), DEVICE_IFACE).Disconnect()
        self.assertEqual((self.paired("D"), self.flag("D", "Bonded")), (True, True))
        self.a.send({"type": "cancel", "id": "c1", "device": self.path("D")})
        self.assertEqual(self.a.next("error")["name"], "org.bluez.Error.AlreadyExists")

        self.mock.FinishPair(self.path("D"))
        self.assertEqual(self.a.next("request-cancelled")["req"], request["req"])
        self.assertEqual(self.a.next("result")["id"], "p1")
        # the bond MarkPaired stored is the one notification; FinishPair's pairing publishes no second Bonded. Signals
        # from one connection arrive in order, so an RSSI change sent after FinishPair bounds what FinishPair sent.
        rssi_changes: list[int] = []
        marker = self.dbus_con.add_signal_receiver(
            lambda _iface, changed, _invalidated: (
                rssi_changes.append(int(changed["RSSI"])) if "RSSI" in changed else None
            ),
            signal_name="PropertiesChanged",
            dbus_interface=dbus.PROPERTIES_IFACE,
            path=self.path("D"),
        )
        self.addCleanup(marker.remove)
        self.mock.SetRSSI(self.path("D"), -50)
        self.pump_until(lambda: rssi_changes == [-50], "the RSSI marker after FinishPair")
        self.assertEqual(bonded_changes, [True])
        self.assertEqual(self.agent_calls(), [f"DisplayPasskey {self.a.name} {self.path('D')}"])
        self.assertEqual(self.method_calls(self.path("D"), "CancelPairing"), 0)
        self.assertEqual(self.method_calls(self.path("D"), "Pair"), 1)

    def test_the_registration_ending_with_our_pair_ends_an_incoming_display_too(self) -> None:
        # B is default through its own Pair only: the opt-in is A's, so B's registration ends with the Pair
        self.a.set_default(False)
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        request = self.pair(self.b, "D", "p1")
        self.mock.SimulateDisplayPasskey(self.path("E"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        shown = self.b.next("request")
        self.assertEqual((shown["kind"], shown["incoming"]), ("display-passkey", True))

        self.b.send({"type": "reply", "req": request["req"], "ok": True})

        self.assertEqual(self.b.next("result")["id"], "p1")
        self.assertEqual(self.b.next("request-cancelled")["req"], shown["req"])
        self.assertEqual(len(self.control.GetMethodCalls("UnregisterAgent")), 2)

    def test_one_shots_are_per_device_consuming_one_leaves_the_other_armed(self) -> None:
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        self.mock.ArmNextPair(self.path("E"), "RequestPinCode", "")

        # an unarmed device pairs without a prompt: nobody's one-shot is handed out by order of arming
        self.a.send({"type": "pair", "id": "p0", "device": self.path("F")})
        self.assertEqual(self.a.next("result")["id"], "p0")
        self.assertEqual(self.agent_calls(), [])

        confirm = self.pair(self.a, "D", "p1")
        self.assertEqual(confirm["kind"], "confirm")
        self.a.send({"type": "reply", "req": confirm["req"], "ok": True})
        self.assertEqual(self.a.next("result")["id"], "p1")

        pin = self.pair(self.a, "E", "p2")
        self.assertEqual(pin["kind"], "request-pin", "E's own one-shot, untouched by D's Pair")
        self.a.send({"type": "reply", "req": pin["req"], "pin": "0000"})
        self.assertEqual(self.a.next("result")["id"], "p2")
        self.assertEqual((self.paired("D"), self.paired("E")), (True, True))

    def test_a_pair_keeps_the_services_the_device_listed_and_gives_a_bare_device_the_template_s(self) -> None:
        """The fake's Pair must not replace a device's own services: bluetoothd adds what it discovers to them."""

        remote = self.add_device_with_services("00:11:22:33:44:05", "Remote", [UUID_HID_OVER_GATT])
        speaker = self.add_device_with_services("00:11:22:33:44:06", "Speaker", [UUID_AUDIO_SOURCE])

        # the completion after MarkPaired, on a device with a service of its own
        self.mock.ArmNextPair(remote, "DisplayPasskey", "123456")
        self.a.send({"type": "pair", "id": "p1", "device": remote})
        self.assertEqual(self.a.next("request")["kind"], "display-passkey")
        self.mock.MarkPaired(remote)
        self.assertEqual(self.a.next("paired")["id"], "p1")
        self.mock.FinishPair(remote)
        self.assertEqual(self.a.next("result")["id"], "p1")
        self.assertEqual(self.uuids(remote), [UUID_HID_OVER_GATT])

        # the template's own completion, on another; its service is one of the template's nine, kept alone
        self.a.send({"type": "pair", "id": "p2", "device": speaker})
        self.assertEqual(self.a.next("result")["id"], "p2")
        self.assertEqual(self.uuids(speaker), [UUID_AUDIO_SOURCE])

        # a device that listed nothing gets what the template's phone offers
        self.a.send({"type": "pair", "id": "p3", "device": self.path("D")})
        self.assertEqual(self.a.next("result")["id"], "p3")
        self.assertEqual(len(self.uuids(self.path("D"))), 9)
        self.assertIn(UUID_AUDIO_SOURCE, self.uuids(self.path("D")))

    def add_device_with_services(self, address: str, alias: str, uuids: list[str]) -> str:
        path = str(self.root.AddDevice(ADAPTER, address, alias))
        device = self.dbus_con.get_object("org.bluez", path)
        services = {"UUIDs": dbus.Array(uuids, signature="s")}
        dbus.Interface(device, MOCK_CONTROL_IFACE).UpdateProperties(DEVICE_IFACE, services)

        return path

    def uuids(self, path: str) -> list[str]:
        device = self.dbus_con.get_object("org.bluez", path)

        return [str(uuid) for uuid in dbus.Interface(device, dbus.PROPERTIES_IFACE).Get(DEVICE_IFACE, "UUIDs")]

    def test_a_marked_pair_finishes_after_other_property_changes_on_the_device(self) -> None:
        self.mock.ArmNextPair(self.path("E"), "DisplayPinCode", "0042")
        request = self.pair(self.a, "E", "p1")
        self.assertEqual((request["kind"], request["pin"]), ("display-pin", "0042"))
        self.mock.MarkPaired(self.path("E"))
        self.assertEqual(self.a.next("paired")["device"], self.path("E"))

        # the fixtures republish the device's state on the way: the held Pair still ends as paired
        self.mock.SetRSSI(self.path("E"), dbus.Int16(-40))
        self.mock.FinishPair(self.path("E"))

        self.assertEqual(self.a.next("result")["id"], "p1")
        self.assertTrue(self.paired("E"))

    def test_cancel_pairing_withdraws_the_prompt_and_fails_the_pair_as_canceled(self) -> None:
        self.mock.ArmNextPair(self.path("D"), "RequestPasskey", "")
        request = self.pair(self.a, "D", "p1")

        self.a.send({"type": "cancel", "id": "c1", "device": self.path("D")})

        self.assertEqual(self.a.next("request-cancelled")["req"], request["req"])
        self.assertEqual(self.a.next("error")["name"], "org.bluez.Error.AuthenticationCanceled")
        self.assertEqual(self.a.next("result")["id"], "c1")
        self.wait_last_reply("Cancel:ok")
        self.assertFalse(self.paired("D"))
        self.assertEqual(self.method_calls(self.path("D"), "CancelPairing"), 1)

    def test_a_late_answer_to_an_earlier_pair_never_ends_a_later_one_on_the_device(self) -> None:
        slow = SlowAgent(os.environ["DBUS_SYSTEM_BUS_ADDRESS"])
        self.addCleanup(slow.close)
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        slow.pair(self.path("D"))
        self.pump_until(lambda: len(slow.held) == 1, "the first prompt")

        device = self.dbus_con.get_object("org.bluez", self.path("D"))
        dbus.Interface(device, DEVICE_IFACE).CancelPairing()
        self.pump_until(lambda: len(slow.outcomes) == 1, "the first Pair's end")
        self.assertEqual(slow.outcomes, ["org.bluez.Error.AuthenticationCanceled"])

        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        slow.pair(self.path("D"))
        self.pump_until(lambda: len(slow.held) == 2, "the second prompt")

        slow.held[0].return_dbus_error("org.bluez.Error.Canceled", "Late")
        self.wait_last_reply("RequestConfirmation:org.bluez.Error.Canceled")
        self.assertEqual(slow.outcomes, ["org.bluez.Error.AuthenticationCanceled"], "the second Pair still waits")

        slow.held[1].return_value(None)
        self.pump_until(lambda: len(slow.outcomes) == 2, "the second Pair's end")
        self.assertEqual((slow.outcomes[1], self.paired("D")), (None, True))

    def test_incoming_requests_reach_the_default_agent_only(self) -> None:
        self.mock.SimulateRequestAuthorization(self.path("D"))
        request = self.a.next("request")
        self.assertEqual((request["kind"], request["incoming"]), ("authorize", True))
        self.a.send({"type": "reply", "req": request["req"], "ok": True})
        self.wait_last_reply("RequestAuthorization:ok")

        self.b.set_default(True)
        self.mock.SimulateAuthorizeService(self.path("D"), "00001124-0000-1000-8000-00805f9b34fb")
        request = self.b.next("request")
        self.assertEqual(
            (request["kind"], request["uuid"]), ("authorize-service", "00001124-0000-1000-8000-00805f9b34fb")
        )
        self.assertEqual(
            self.agent_calls(),
            [
                f"RequestAuthorization {self.a.name} {self.path('D')}",
                f"AuthorizeService {self.b.name} {self.path('D')}",
            ],
        )

    def test_a_device_added_after_the_hooks_gets_the_scripted_pair(self) -> None:
        late = self.root.AddDevice(ADAPTER, LATE_ADDRESS, "Late device")
        self.mock.ArmNextPair(late, "RequestConfirmation", str(PASSKEY))

        self.a.send({"type": "pair", "id": "p1", "device": late})

        self.assertEqual(self.a.next("request")["kind"], "confirm")

    def test_a_repeated_display_is_one_display_and_one_cancel_ends_it(self) -> None:
        self.mock.SimulateDisplayPasskey(self.path("D"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        shown = self.a.next("request")
        self.mock.SimulateDisplayPasskey(self.path("D"), dbus.UInt32(PASSKEY), dbus.UInt16(3))
        self.assertEqual((self.a.next("request")["req"], shown["kind"]), (shown["req"], "display-passkey"))
        self.b.set_default(True)

        self.mock.SimulateCancel(self.path("D"))
        self.assertEqual(self.a.next("request-cancelled")["req"], shown["req"])

        on_b = self.hold_pin(self.b, "G")
        self.mock.SimulateCancel(self.path("D"))
        self.assertEqual(
            self.b.next("request-cancelled")["req"],
            on_b["req"],
            "nothing is left about D, so the default agent gets the Cancel",
        )
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.a.name}", f"Cancel {self.b.name}"])

    def test_a_refused_second_request_leaves_the_first_held(self) -> None:
        held = self.hold_pin(self.a, "D")
        self.mock.SimulateRequestAuthorization(self.path("D"))
        self.wait_last_reply("RequestAuthorization:org.bluez.Error.Rejected")
        self.b.set_default(True)

        self.mock.SimulateCancel(self.path("D"))

        self.assertEqual(self.a.next("request-cancelled")["req"], held["req"])
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.a.name}"])

    def test_a_request_replaces_the_device_display_and_leaves_nothing_behind(self) -> None:
        self.mock.SimulateDisplayPasskey(self.path("D"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        shown = self.a.next("request")
        held = self.hold_pin(self.a, "D")
        self.assertEqual(self.a.next("request-cancelled")["req"], shown["req"])
        self.a.send({"type": "reply", "req": held["req"], "pin": "0042"})
        self.wait_last_reply("RequestPinCode:0042")
        self.hold_pin(self.a, "F")
        self.b.set_default(True)
        on_b = self.hold_pin(self.b, "G")

        self.mock.SimulateCancel(self.path("D"))

        self.assertEqual(self.b.next("request-cancelled")["req"], on_b["req"])
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.b.name}"])

    def test_a_pair_the_agent_refuses_leaves_its_held_request(self) -> None:
        held = self.hold_pin(self.a, "D")
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        self.a.send({"type": "pair", "id": "p1", "device": self.path("D")})
        self.assertEqual(
            self.a.next("error")["name"], "org.bluez.Error.AuthenticationRejected", "the helper is busy with D"
        )
        self.b.set_default(True)
        self.hold_pin(self.b, "G")

        self.mock.SimulateCancel(self.path("D"))

        self.assertEqual(self.a.next("request-cancelled")["req"], held["req"])
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.a.name}"])

    def test_an_unscripted_pair_closes_the_display_the_agent_showed(self) -> None:
        self.mock.SimulateDisplayPasskey(self.path("D"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        shown = self.a.next("request")
        self.a.send({"type": "pair", "id": "p1", "device": self.path("D")})
        self.assertEqual(self.a.next("request-cancelled")["req"], shown["req"])
        self.assertEqual(self.a.next("result")["id"], "p1")
        self.hold_pin(self.a, "F")
        self.b.set_default(True)
        on_b = self.hold_pin(self.b, "G")

        self.mock.SimulateCancel(self.path("D"))

        self.assertEqual(self.b.next("request-cancelled")["req"], on_b["req"])
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.b.name}"])

    def test_cancel_ends_everything_the_agent_shows(self) -> None:
        self.mock.SimulateDisplayPasskey(self.path("D"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        first = self.a.next("request")
        self.mock.SimulateDisplayPasskey(self.path("E"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        second = self.a.next("request")

        self.mock.SimulateCancel(self.path("D"))
        self.assertEqual(
            sorted([self.a.next("request-cancelled")["req"], self.a.next("request-cancelled")["req"]]),
            sorted([first["req"], second["req"]]),
        )

        self.hold_pin(self.a, "F")
        self.b.set_default(True)
        on_b = self.hold_pin(self.b, "G")
        self.mock.SimulateCancel(self.path("E"))

        self.assertEqual(self.b.next("request-cancelled")["req"], on_b["req"])
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.a.name}", f"Cancel {self.b.name}"])

    def test_an_agent_that_unregisters_shows_nothing_any_more(self) -> None:
        self.mock.SimulateDisplayPasskey(self.path("D"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        shown = self.a.next("request")
        self.b.set_default(True)
        self.a.set_default(False)
        self.assertEqual(
            self.a.next("request-cancelled")["req"], shown["req"], "the helper ends its displays when it unregisters"
        )
        on_b = self.hold_pin(self.b, "G")

        self.mock.SimulateCancel(self.path("D"))

        self.assertEqual(self.b.next("request-cancelled")["req"], on_b["req"])
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.b.name}"])

    def test_an_agent_whose_connection_drops_shows_nothing_any_more(self) -> None:
        self.mock.SimulateDisplayPasskey(self.path("D"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        self.a.next("request")
        self.a.proc.kill()
        self.a.proc.wait(timeout=5)
        self.b.set_default(True)
        on_b = self.hold_pin(self.b, "G")

        self.mock.SimulateCancel(self.path("D"))

        self.assertEqual(self.b.next("request-cancelled")["req"], on_b["req"])
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.b.name}"])

    def test_a_released_agent_shows_nothing_any_more_and_may_opt_in_again(self) -> None:
        self.mock.SimulateDisplayPasskey(self.path("D"), dbus.UInt32(PASSKEY), dbus.UInt16(0))
        shown = self.a.next("request")

        self.mock.SimulateRelease()
        self.assertEqual(self.a.next("request-cancelled")["req"], shown["req"])
        self.assertEqual(self.a.next("released")["type"], "released")
        self.b.set_default(True)
        on_b = self.hold_pin(self.b, "G")
        self.mock.SimulateCancel(self.path("D"))

        self.assertEqual(self.b.next("request-cancelled")["req"], on_b["req"])
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.b.name}"])

        self.a.set_default(True)
        self.hold_pin(self.a, "E")
        self.assertEqual(self.agent_calls("RequestPinCode")[-1], f"RequestPinCode {self.a.name} {self.path('E')}")

    def test_a_device_removed_during_its_prompt_fails_the_pair_after_cancel(self) -> None:
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        request = self.pair(self.a, "D", "p1")

        self.remove_device("D")

        # in this order: the prompt ends (the mock's Cancel reached the helper first), then the Pair fails
        first, second = self.a.next_any(), self.a.next_any()
        self.assertEqual((first["type"], first["req"]), ("request-cancelled", request["req"]))
        self.assertEqual(
            (second["type"], second["id"], second["name"]), ("error", "p1", "org.bluez.Error.DoesNotExist")
        )
        self.assertEqual(self.agent_calls("Cancel"), [f"Cancel {self.a.name}"])

    def test_a_replacement_device_at_the_same_path_is_not_paired_by_the_old_prompt(self) -> None:
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        request = self.pair(self.a, "D", "p1")

        self.remove_device("D")
        self.a.next("error")
        self.root.AddDevice(ADAPTER, ADDRESSES["D"], "Device D again")
        self.a.send({"type": "reply", "req": request["req"], "ok": True})

        self.assertEqual(self.a.next("log")["level"], "info", "the helper no longer holds the request")
        self.assertFalse(self.paired("D"))
        self.a.send({"type": "pair", "id": "p2", "device": self.path("D")})
        self.assertEqual(self.a.next("result")["id"], "p2")

    def test_a_reset_and_reinstalls_leave_one_owner_receiver_and_working_hooks(self) -> None:
        self.root_control.Reset()
        self.install_hooks()
        self.install_hooks()
        self.seed_devices()

        c = Helper(self.env)
        self.addCleanup(c.close)
        c.hello()
        c.set_default(True)
        self.mock.ArmNextPair(self.path("D"), "RequestConfirmation", str(PASSKEY))
        request = self.pair(c, "D", "p1")
        self.assertEqual(request["kind"], "confirm")
        seen = self.owner_changes_seen()

        # one connection goes: one NameOwnerChanged on the bus, handled by one receiver, forgetting the agent once
        c.proc.kill()
        c.proc.wait(timeout=5)
        deadline = time.monotonic() + WAIT_SECONDS
        while self.owner_changes_seen() == seen:
            if time.monotonic() > deadline:
                self.fail("the receiver did not see the helper go")
            time.sleep(0.02)

        self.assertEqual(self.owner_changes_seen(), seen + 1)
        with self.assertRaises(dbus.exceptions.DBusException) as refused:
            self.mock.SimulateRequestPinCode(self.path("E"))
        self.assertEqual(refused.exception.get_dbus_name(), "org.bluez.Error.AgentNotAvailable")

    def test_stdin_eof_unregisters_once(self) -> None:
        self.a.proc.stdin.close()

        self.assertEqual(self.a.proc.wait(timeout=10), 0)
        self.assertEqual(len(self.control.GetMethodCalls("UnregisterAgent")), 1)


if __name__ == "__main__":
    unittest.main()
