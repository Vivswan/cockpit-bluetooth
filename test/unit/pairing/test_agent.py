"""Wire behaviour of src/pairing/agent.py toward bluetoothd and the page, on a private bus.

What would drift silently: when the agent is registered (only during a Pair of ours or the opt-in, and
Pair only after RegisterAgent answered), the Agent1 error names bluetoothd reads back (Canceled at the
deadline and on Cancel, AccessDenied for a stranger, Rejected for a second request), what survives a
bluetoothd restart, that a bonded device is never sent CancelPairing, and the JSON lines the page parses
(test/unit/pairing/protocol.test.ts reads the same shapes). The fake bluetoothd below scripts one prompt
per Pair the way bluetoothd's agent.c routes them.

Run: uv run pytest test/unit/pairing (the managed environment; the properties beside these need hypothesis and pytest)
"""

from __future__ import annotations

import errno
import json
import os
import select
import shutil
import subprocess
import sys
import time
import unittest
from collections.abc import Callable

from agent_loader import AGENT_SOURCE, load_agent_module

try:
    import gi

    gi.require_version("Gio", "2.0")
    from gi.repository import Gio, GLib

    MISSING = ""
except (ImportError, ValueError) as import_error:  # the containers have PyGObject; elsewhere the classes below skip
    Gio = None  # type: ignore[assignment]
    GLib = None  # type: ignore[assignment]
    MISSING = str(import_error)

DEVICE = "/org/bluez/hci0/dev_00_11_22_33_44_03"
OTHER_DEVICE = "/org/bluez/hci0/dev_00_11_22_33_44_04"
HID_UUID = "00001124-0000-1000-8000-00805f9b34fb"
CONNECTION_FLAGS = (
    None
    if Gio is None
    else Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION
)
WAIT_SECONDS = 5.0
TICK_MS = 20
SHORT_DEADLINE_MS = 200

MANAGER_XML = """
<node>
  <interface name="org.bluez.AgentManager1">
    <method name="RegisterAgent"><arg type="o" direction="in"/><arg type="s" direction="in"/></method>
    <method name="RequestDefaultAgent"><arg type="o" direction="in"/></method>
    <method name="UnregisterAgent"><arg type="o" direction="in"/></method>
  </interface>
</node>
"""
DEVICE_XML = """
<node>
  <interface name="org.bluez.Device1">
    <method name="Pair"/>
    <method name="CancelPairing"/>
  </interface>
</node>
"""


def agent1_requests() -> tuple[tuple[str, GLib.Variant], ...]:
    """Every Agent1 request bluetoothd makes of an agent, with arguments as bluetoothd sends them."""
    return (
        ("RequestPinCode", GLib.Variant("(o)", [DEVICE])),
        ("DisplayPinCode", GLib.Variant("(os)", [DEVICE, "0042"])),
        ("RequestPasskey", GLib.Variant("(o)", [DEVICE])),
        ("DisplayPasskey", GLib.Variant("(ouq)", [DEVICE, 123456, 0])),
        ("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 123456])),
        ("RequestAuthorization", GLib.Variant("(o)", [DEVICE])),
        ("AuthorizeService", GLib.Variant("(os)", [DEVICE, HID_UUID])),
    )


# An agent error reply -> how bluetoothd then fails the Pair that waited on it.
PAIR_FAILURES = {
    "org.bluez.Error.Rejected": "org.bluez.Error.AuthenticationRejected",
    "org.bluez.Error.Canceled": "org.bluez.Error.AuthenticationCanceled",
}


def tick() -> bool:
    """Wakes the main context so a blocking iteration returns in time to check a deadline."""

    return GLib.SOURCE_CONTINUE


def broken_pipe(_text: str) -> None:
    """A page whose pipe is closed: every write fails as the kernel fails it."""

    raise BrokenPipeError(errno.EPIPE, "Broken pipe")


class CountedInvocation:
    """Stands between the agent and a GDBus invocation, counting how often the agent answers it."""

    def __init__(self, invocation: Gio.DBusMethodInvocation, method: str) -> None:
        self.invocation = invocation
        self.method = method
        self.returns = 0

    def return_value(self, value: GLib.Variant | None) -> None:
        self.returns += 1
        self.invocation.return_value(value)

    def return_dbus_error(self, name: str, message: str) -> None:
        self.returns += 1
        self.invocation.return_dbus_error(name, message)


def is_barrier_log(line: dict) -> bool:
    """The warn line the agent writes when the barrier's stranger calls it."""

    return line["type"] == "log" and line["text"].startswith("refusing Agent1.Cancel from")


class FakeBluetoothd:
    """Owns org.bluez on the private bus, records every call, and scripts one prompt per Pair.

    Attributes:
        bus: its current connection, the one the agent must see as the org.bluez owner.
        old_buses: connections of earlier lives, kept open so a stale answer can still arrive.
        calls: every AgentManager1 and Device1 call as (method, unpacked args), in order, across restarts.
        pair_owners: the unique name each Pair arrived at, in order.
        agent_replies: every agent answer as (method, reply signature, unpacked values) or (method, error name).
        agents: (sender, path) per RegisterAgent still registered, in order.
        pair_prompt: the Agent1 method and its parameters the next Pair asks, None for an instant pairing.
        pair_invocations: the Pair calls held open while their prompts are out, by device path.
        old_pair_invocations: the Pair calls an earlier life left unanswered, for a late answer.
        hold_manager: an AgentManager1 method to leave unanswered, None to answer every call at once.
        held_invocation: the manager call left unanswered, for the test to answer through answer_held.
        held_change: what the held call changes once it succeeds, as (method, sender, args, the connection it came in on).
        fail_cancel: an error name CancelPairing answers with instead of cancelling, None to cancel.
    """

    def __init__(self, address: str) -> None:
        self.address = address
        self.old_buses: list[Gio.DBusConnection] = []
        self.calls: list[tuple[str, tuple]] = []
        self.pair_owners: list[str] = []
        self.agent_replies: list[tuple] = []
        self.agents: list[tuple[str, str]] = []
        self.pair_prompt: tuple[str, GLib.Variant] | None = None
        self.pair_invocations: dict[str, Gio.DBusMethodInvocation] = {}
        self.old_pair_invocations: dict[str, Gio.DBusMethodInvocation] = {}
        self.hold_manager: str | None = None
        self.held_invocation: Gio.DBusMethodInvocation | None = None
        self.held_change: tuple | None = None
        self.fail_cancel: str | None = None
        self.name_id = 0
        self.acquired = False
        self.bus = self.connect()

    def connect(self) -> Gio.DBusConnection:
        bus = Gio.DBusConnection.new_for_address_sync(self.address, CONNECTION_FLAGS, None, None)
        manager_info = Gio.DBusNodeInfo.new_for_xml(MANAGER_XML).interfaces[0]
        device_info = Gio.DBusNodeInfo.new_for_xml(DEVICE_XML).interfaces[0]
        bus.register_object("/org/bluez", manager_info, self.on_manager_call, None, None)
        for device in (DEVICE, OTHER_DEVICE):
            bus.register_object(device, device_info, self.on_device_call, None, None)

        return bus

    def own(self) -> None:
        self.acquired = False
        self.name_id = Gio.bus_own_name_on_connection(
            self.bus, "org.bluez", Gio.BusNameOwnerFlags.NONE, self.on_name_acquired, None
        )

    def on_name_acquired(self, _bus: Gio.DBusConnection, _name: str) -> None:
        self.acquired = True

    def claim_now(self) -> None:
        """Own the name synchronously: the agent's NameOwnerChanged is then queued but not yet dispatched."""

        self.call_daemon("RequestName", GLib.Variant("(su)", ["org.bluez", 0]))
        self.acquired = True

    def unown(self) -> None:
        """Give the name up and return only once the daemon has processed the release."""

        if self.name_id:
            Gio.bus_unown_name(self.name_id)
            self.name_id = 0

        self.call_daemon("ReleaseName", GLib.Variant("(s)", ["org.bluez"]))
        self.acquired = False

    def call_daemon(self, method: str, parameters: GLib.Variant) -> None:
        self.bus.call_sync(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            method,
            parameters,
            None,
            Gio.DBusCallFlags.NONE,
            5000,
            None,
        )

    def restart(self) -> None:
        """Come back as a new process would: a new connection owning the name at once, nothing remembered.

        The old connection stays open and unanswered, so the test can deliver a stale answer later.
        The name is claimed synchronously, so the agent has not yet seen NameOwnerChanged on return.
        """

        self.unown()
        self.old_buses.append(self.bus)
        self.old_pair_invocations = self.pair_invocations
        self.agents = []
        self.pair_invocations = {}
        self.bus = self.connect()
        self.claim_now()

    def close(self) -> None:
        if self.acquired:
            self.unown()
        for bus in [*self.old_buses, self.bus]:
            bus.close_sync(None)

    def on_manager_call(
        self,
        bus: Gio.DBusConnection,
        sender: str,
        _path: str,
        _iface: str,
        method: str,
        parameters: GLib.Variant,
        invocation: Gio.DBusMethodInvocation,
    ) -> None:
        args = parameters.unpack()
        self.calls.append((method, args))

        if method == self.hold_manager:
            self.held_invocation = invocation
            self.held_change = (method, sender, args, bus)
            return

        self.apply(method, sender, args)
        invocation.return_value(None)

    def apply(self, method: str, sender: str, args: tuple) -> None:
        """What a successful manager call changes: the registration table, as bluetoothd keeps it."""

        if method == "RegisterAgent":
            self.agents.append((sender, args[0]))
        if method == "UnregisterAgent":
            self.agents = [agent for agent in self.agents if agent[1] != args[0]]

    def answer_held(self, error_name: str | None = None) -> None:
        """Answer the held call: a success changes the registration as the call asked, a failure changes nothing."""

        invocation, change = self.held_invocation, self.held_change
        self.held_invocation = self.held_change = None
        if error_name is not None:
            invocation.return_dbus_error(error_name, "Held")
            return

        # A call held by an earlier life answers from that life; its change never reaches the current table.
        method, sender, args, bus = change
        if bus is self.bus:
            self.apply(method, sender, args)
        invocation.return_value(None)

    def on_device_call(
        self,
        bus: Gio.DBusConnection,
        _sender: str,
        path: str,
        _iface: str,
        method: str,
        _parameters: GLib.Variant,
        invocation: Gio.DBusMethodInvocation,
    ) -> None:
        self.calls.append((method, (path,)))

        if method == "Pair":
            self.pair_owners.append(bus.get_unique_name())
            self.on_pair(path, invocation)
            return

        self.on_cancel_pairing(path, invocation)

    def on_pair(self, path: str, invocation: Gio.DBusMethodInvocation) -> None:
        if path in self.pair_invocations:
            invocation.return_dbus_error("org.bluez.Error.InProgress", "In Progress")
            return

        self.pair_invocations[path] = invocation
        if self.pair_prompt is None:
            self.finish_pair(None, path)
            return

        method, parameters = self.pair_prompt
        values = list(parameters.unpack())
        values[0] = path
        parameters = GLib.Variant(parameters.get_type_string(), values)
        self.call_agent(method, parameters, lambda method, outcome: self.on_prompt_answered(path, method, outcome))

    def on_prompt_answered(self, path: str, method: str, outcome: tuple) -> None:
        if method.startswith("Display"):
            return

        self.finish_pair(outcome[1] if len(outcome) == 2 else None, path)

    def finish_pair(self, error_name: str | None, path: str = DEVICE) -> None:
        """Answer the held Pair: success, or the authentication error bluetoothd maps the agent's error to."""

        invocation = self.pair_invocations.pop(path, None)
        if invocation is None:
            return

        if error_name is None:
            invocation.return_value(None)
            return

        failure = PAIR_FAILURES.get(error_name, "org.bluez.Error.AuthenticationFailed")
        invocation.return_dbus_error(failure, failure.rsplit(".", 1)[1])

    def on_cancel_pairing(self, path: str, invocation: Gio.DBusMethodInvocation) -> None:
        if self.fail_cancel is not None:
            invocation.return_dbus_error(self.fail_cancel, "Failed")
            return

        if path not in self.pair_invocations:
            invocation.return_dbus_error("org.bluez.Error.DoesNotExist", "Does Not Exist")
            return

        self.call_agent("Cancel", None)
        self.finish_pair("org.bluez.Error.Canceled", path)
        invocation.return_value(None)

    def set_paired(self, path: str = DEVICE, name: str = "Paired") -> None:
        """Announce Device1.Paired (or Bonded) turning true, as bluetoothd does once the bond is stored."""

        changed = GLib.Variant("(sa{sv}as)", ["org.bluez.Device1", {name: GLib.Variant("b", True)}, []])
        self.bus.emit_signal(None, path, "org.freedesktop.DBus.Properties", "PropertiesChanged", changed)

    def call_agent(
        self, method: str, parameters: GLib.Variant | None, on_done: Callable[..., None] | None = None
    ) -> None:
        """Call the last registered agent and record its reply with its signature, or its error name."""

        sender, path = self.agents[-1]

        def done(bus: Gio.DBusConnection, result: Gio.AsyncResult) -> None:
            try:
                reply = bus.call_finish(result)
                outcome: tuple = (method, reply.get_type_string(), reply.unpack())
            except GLib.Error as error:
                outcome = (method, Gio.DBusError.get_remote_error(error))

            self.agent_replies.append(outcome)
            if on_done is not None:
                on_done(method, outcome)

        self.bus.call(
            sender, path, "org.bluez.Agent1", method, parameters, None, Gio.DBusCallFlags.NONE, 5000, None, done
        )


@unittest.skipIf(Gio is None, f"needs PyGObject: {MISSING}")
@unittest.skipIf(
    shutil.which("dbus-daemon") is None, "needs dbus-daemon on PATH: Gio.TestDBus starts the private bus with it"
)
class AgentOnPrivateBus(unittest.TestCase):
    """One fake bluetoothd and one agent per test, both on a dbus-daemon this class starts."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.test_bus = Gio.TestDBus.new(Gio.TestDBusFlags.NONE)
        cls.test_bus.up()
        cls.address = cls.test_bus.get_bus_address()
        cls.agent_module = load_agent_module()
        cls.context = GLib.MainContext.default()
        cls.stranger = Gio.DBusConnection.new_for_address_sync(cls.address, CONNECTION_FLAGS, None, None)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.stranger.close_sync(None)
        cls.test_bus.down()

    def setUp(self) -> None:
        self.ticker = GLib.timeout_add(TICK_MS, tick)
        self.fake = FakeBluetoothd(self.address)
        self.fake.own()
        self.pump(lambda: self.fake.acquired)
        self.lines: list[dict] = []
        self.read = 0
        self.start_agent(self.agent_module.REQUEST_DEADLINE_MS)

    def tearDown(self) -> None:
        self.stop_agent()
        self.fake.close()
        GLib.source_remove(self.ticker)

    def start_agent(self, deadline_ms: int) -> None:
        bus = Gio.DBusConnection.new_for_address_sync(self.address, CONNECTION_FLAGS, None, None)
        self.agent = self.agent_module.Agent(bus, lambda text: self.lines.append(json.loads(text)), deadline_ms)
        self.agent.start()

    def stop_agent(self) -> None:
        self.agent.shutdown()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")
        self.agent.bus.disconnect_by_func(self.agent.on_bus_closed)
        self.agent.bus.close_sync(None)

    def count_invocations(self) -> list[CountedInvocation]:
        """Restart the agent as one whose every Agent1 invocation is counted at the bus boundary."""

        self.stop_agent()
        counted: list[CountedInvocation] = []
        base = self.agent_module.Agent

        class CountingAgent(base):
            def on_method_call(self, *args: object) -> None:
                *head, method, parameters, invocation = args
                proxy = CountedInvocation(invocation, method)
                counted.append(proxy)
                super().on_method_call(*head, method, parameters, proxy)

        bus = Gio.DBusConnection.new_for_address_sync(self.address, CONNECTION_FLAGS, None, None)
        deadline_ms = self.agent_module.REQUEST_DEADLINE_MS
        self.agent = CountingAgent(bus, lambda text: self.lines.append(json.loads(text)), deadline_ms)
        self.agent.start()

        return counted

    def assert_each_answered_once(self, counted: list[CountedInvocation], methods: list[str]) -> None:
        """Exactly these Agent1 calls reached the agent, and each invocation was answered exactly once."""

        self.assertEqual(sorted(proxy.method for proxy in counted), sorted(methods))
        self.assertEqual([proxy.returns for proxy in counted], [1] * len(counted))

    def pump(self, condition: Callable[[], bool], what: str = "the condition") -> None:
        deadline = time.monotonic() + WAIT_SECONDS
        while not condition():
            if time.monotonic() > deadline:
                self.fail(f"timed out waiting for {what}; lines so far: {self.lines}")

            self.context.iteration(True)

    def settled(self) -> None:
        """Pump until the agent has nothing left to do on the bus.

        A stranger's Agent1.Cancel is refused by the agent on its main loop, so its answer proves the agent has
        handled every message delivered to it before the call, the fake's replies included. The round trip
        repeats while it brought new calls, replies or lines, since each such reply may have started another call.
        """

        while True:
            before = self.progress()
            self.barrier()
            if self.progress() == before:
                return

    def progress(self) -> tuple[int, int, int]:
        return len(self.fake.calls), len(self.fake.agent_replies), len(self.trace())

    def barrier(self) -> None:
        """One refused Agent1.Cancel from the stranger: the exact AccessDenied back, and the refusal logged."""

        logged = sum(1 for line in self.lines if is_barrier_log(line))
        outcome: list[str | None] = []

        def finished(bus: Gio.DBusConnection, result: Gio.AsyncResult) -> None:
            try:
                bus.call_finish(result)
                outcome.append(None)
            except GLib.Error as error:
                outcome.append(Gio.DBusError.get_remote_error(error))

        self.stranger.call(
            self.agent.bus.get_unique_name(),
            self.agent_module.AGENT_PATH,
            "org.bluez.Agent1",
            "Cancel",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            5000,
            None,
            finished,
        )
        self.pump(lambda: bool(outcome), "the barrier")
        self.assertEqual(outcome, ["org.freedesktop.DBus.Error.AccessDenied"])
        self.pump(lambda: sum(1 for line in self.lines if is_barrier_log(line)) > logged, "the barrier's refusal log")

    def wait_for(self, condition: Callable[[], bool], what: str) -> None:
        """A state-dependent assertion waits for the transition that brings the state about."""

        self.pump(condition, what)

    def trace(self) -> list[dict]:
        """Every line but the refusals the barrier causes."""

        return [line for line in self.lines if not is_barrier_log(line)]

    def send(self, message: dict) -> None:
        self.agent.handle_line(json.dumps(message))

    def next_message(self, message_type: str) -> dict:
        """Pump until a message of the type arrives after the last one taken, and take it."""

        def matches(line: dict) -> bool:
            return line["type"] == message_type and not is_barrier_log(line)

        self.pump(lambda: any(matches(line) for line in self.lines[self.read :]), f"a {message_type} message")
        index = next(i for i in range(self.read, len(self.lines)) if matches(self.lines[i]))
        self.read = index + 1

        return self.lines[index]

    def types_since(self, start: int) -> list[str]:
        """The type of every line since `start`, once the agent has nothing left to do."""

        self.settled()

        return [line["type"] for line in self.lines[start:] if not is_barrier_log(line)]

    def hello(self) -> dict:
        self.send({"type": "hello", "id": "h1"})

        return self.next_message("ready")

    def opt_in(self) -> None:
        """Say hello and take the opt-in, so incoming requests reach this agent."""

        self.hello()
        self.send({"type": "set-default", "id": "d0", "on": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d0"})

    def call_names(self) -> list[str]:
        return [call[0] for call in self.fake.calls]

    def agent_replies(self, count: int) -> list[tuple]:
        """Pump until the fake has recorded that many agent replies, which trail the page's lines."""

        self.pump(lambda: len(self.fake.agent_replies) >= count, f"{count} agent replies")

        return self.fake.agent_replies

    def answered_ids(self) -> list[str]:
        return [line["id"] for line in self.lines if line["type"] in ("result", "error")]

    def test_hello_brings_ready_and_registers_nothing(self) -> None:
        ready = self.hello()

        self.assertEqual(
            ready,
            {
                "type": "ready",
                "id": "h1",
                "agent_path": self.agent_module.AGENT_PATH,
                "unique_name": self.agent.bus.get_unique_name(),
                "bluez_owner": self.fake.bus.get_unique_name(),
            },
        )
        self.assertEqual(self.types_since(0), ["ready"])
        self.assertEqual(self.fake.calls, [])

        self.send({"type": "hello", "id": "h2"})
        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("h2", "org.bluez.Error.AlreadyExists"))

    def test_the_opt_in_registers_the_agent_as_default_and_dropping_it_unregisters(self) -> None:
        agent_path = self.agent_module.AGENT_PATH
        self.hello()

        self.send({"type": "set-default", "id": "d1", "on": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d1"})
        self.assertEqual(
            self.fake.calls,
            [("RegisterAgent", (agent_path, "KeyboardDisplay")), ("RequestDefaultAgent", (agent_path,))],
        )
        self.assertEqual(self.fake.agents, [(self.agent.bus.get_unique_name(), agent_path)])

        self.send({"type": "set-default", "id": "d2", "on": False})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d2"})
        self.assertEqual(self.call_names(), ["RegisterAgent", "RequestDefaultAgent", "UnregisterAgent"])
        self.assertEqual(self.fake.agents, [])
        self.assertIsNone(self.agent.lifecycle.registration)

    def test_a_pair_registers_first_pairs_once_registered_and_unregisters_after(self) -> None:
        self.hello()
        self.fake.hold_manager = "RegisterAgent"
        self.fake.pair_prompt = ("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))

        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RegisterAgent")
        self.assertEqual(self.types_since(1), [])
        self.assertEqual(self.call_names(), ["RegisterAgent"], "Pair waits for the registration")

        self.fake.answer_held()
        request = self.next_message("request")
        self.assertEqual((request["kind"], request["incoming"]), ("confirm", False))
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair"])

        self.send({"type": "reply", "req": request["req"], "ok": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p1"})
        self.wait_for(lambda: self.agent.lifecycle.registration is None, "the registration to end")
        self.assertEqual(self.types_since(1), ["request", "result"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "UnregisterAgent"])
        self.assertEqual(self.fake.agents, [])

    def test_pairs_share_one_registration_that_ends_with_the_last(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))

        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        first = self.next_message("request")
        self.send({"type": "pair", "id": "p2", "device": OTHER_DEVICE})
        second = self.next_message("request")
        self.assertEqual((first["device"], second["device"]), (DEVICE, OTHER_DEVICE))
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "Pair"])

        self.send({"type": "reply", "req": first["req"], "ok": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p1"})
        self.assertEqual(self.types_since(0)[-1], "result")
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "Pair"], "p2 still needs the agent")

        self.send({"type": "reply", "req": second["req"], "ok": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p2"})
        self.wait_for(lambda: self.agent.lifecycle.registration is None, "the registration to end")
        self.assertEqual(self.types_since(0)[-1], "result")
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "Pair", "UnregisterAgent"])

    def test_a_pending_unregister_completes_before_the_next_pair_registers_again(self) -> None:
        self.hello()
        self.fake.hold_manager = "UnregisterAgent"
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p1"})
        self.pump(lambda: self.fake.held_invocation is not None, "the held UnregisterAgent")

        self.send({"type": "pair", "id": "p2", "device": DEVICE})
        self.assertEqual(self.types_since(0), ["ready", "result"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "UnregisterAgent"])

        self.fake.hold_manager = None
        self.fake.answer_held()
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p2"})
        self.wait_for(lambda: self.agent.lifecycle.registration is None, "the registration to end")
        self.assertEqual(self.types_since(0), ["ready", "result", "result"])
        self.assertEqual(
            self.call_names(),
            ["RegisterAgent", "Pair", "UnregisterAgent", "RegisterAgent", "Pair", "UnregisterAgent"],
        )

    def test_a_pair_whose_registration_fails_carries_the_registration_error(self) -> None:
        self.hello()
        self.fake.hold_manager = "RegisterAgent"
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RegisterAgent")

        self.fake.answer_held("org.bluez.Error.AlreadyExists")

        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("p1", "org.bluez.Error.AlreadyExists"))
        self.assertEqual(self.types_since(0), ["ready", "error"])
        self.assertEqual(self.call_names(), ["RegisterAgent"])
        self.assertIsNone(self.agent.lifecycle.registration)

    def test_overlapping_opt_in_changes_are_refused_until_the_first_lands(self) -> None:
        self.hello()
        self.send({"type": "set-default", "id": "d1", "on": True})
        self.send({"type": "set-default", "id": "d2", "on": False})

        refused = self.next_message("error")
        self.assertEqual((refused["id"], refused["name"]), ("d2", "org.bluez.Error.InProgress"))
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d1"})

        self.send({"type": "set-default", "id": "d3", "on": False})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d3"})
        self.assertEqual(self.call_names(), ["RegisterAgent", "RequestDefaultAgent", "UnregisterAgent"])

    def test_the_opt_in_during_our_pair_asks_for_default_only_and_dropping_it_waits_for_the_pair(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("RequestPinCode", GLib.Variant("(o)", [DEVICE]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        ours = self.next_message("request")

        self.send({"type": "set-default", "id": "d1", "on": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d1"})
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "RequestDefaultAgent"])

        self.fake.call_agent("RequestAuthorization", GLib.Variant("(o)", [OTHER_DEVICE]))
        incoming = self.next_message("request")
        self.assertEqual((incoming["device"], incoming["incoming"]), (OTHER_DEVICE, True))

        # Off while our Pair runs: the incoming prompt ends, ours stays, the agent stays registered and default,
        # and the answer waits for the unregistration that ends with the Pair.
        self.send({"type": "set-default", "id": "d2", "on": False})
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": incoming["req"]})
        self.assertEqual(self.agent_replies(1), [("RequestAuthorization", "org.bluez.Error.Canceled")])
        self.assertEqual(self.types_since(0), ["ready", "request", "result", "request", "request-cancelled"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "RequestDefaultAgent"])
        self.assertTrue(self.agent.lifecycle.registration.default)

        self.send({"type": "set-default", "id": "d3", "on": True})
        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("d3", "org.bluez.Error.InProgress"))

        self.send({"type": "reply", "req": ours["req"], "pin": "0042"})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p1"})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d2"})
        self.assertEqual(self.types_since(0)[-2:], ["result", "result"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "RequestDefaultAgent", "UnregisterAgent"])
        self.assertIsNone(self.agent.lifecycle.registration)

    def test_hello_while_bluetoothd_is_still_claiming_its_name_is_ready_once_it_has(self) -> None:
        self.stop_agent()
        self.fake.unown()
        self.start_agent(self.agent_module.REQUEST_DEADLINE_MS)
        self.fake.calls = []

        self.fake.claim_now()
        self.send({"type": "hello", "id": "h1"})
        owner = self.fake.bus.get_unique_name()

        self.assertEqual(self.next_message("ready")["bluez_owner"], None)
        self.assertEqual(self.next_message("bluez"), {"type": "bluez", "owner": owner})
        self.assertEqual(self.next_message("ready")["bluez_owner"], owner)
        self.assertEqual(self.types_since(0), ["ready", "bluez", "ready"])
        self.assertEqual(self.call_names(), [])

    def test_each_prompt_reaches_the_page_and_each_answer_reaches_bluetoothd(self) -> None:
        self.hello()
        deadline = self.agent_module.REQUEST_DEADLINE_MS
        base = {"type": "request", "device": DEVICE, "incoming": False, "deadline_ms": deadline}
        cases = [
            (
                "pin keeps its zeros",
                "RequestPinCode",
                GLib.Variant("(o)", [DEVICE]),
                {"kind": "request-pin"},
                {"pin": "0042"},
                ("(s)", ("0042",)),
                {"type": "result"},
            ),
            (
                "passkey goes as uint32",
                "RequestPasskey",
                GLib.Variant("(o)", [DEVICE]),
                {"kind": "request-passkey"},
                {"passkey": 7},
                ("(u)", (7,)),
                {"type": "result"},
            ),
            (
                "confirm match",
                "RequestConfirmation",
                GLib.Variant("(ou)", [DEVICE, 42817]),
                {"kind": "confirm", "passkey": 42817},
                {"ok": True},
                ("()", ()),
                {"type": "result"},
            ),
            (
                "reject",
                "RequestConfirmation",
                GLib.Variant("(ou)", [DEVICE, 42817]),
                {"kind": "confirm", "passkey": 42817},
                {"ok": False, "reason": "rejected"},
                ("org.bluez.Error.Rejected",),
                {
                    "type": "error",
                    "name": "org.bluez.Error.AuthenticationRejected",
                    "message": "AuthenticationRejected",
                },
            ),
            (
                "escape",
                "RequestAuthorization",
                GLib.Variant("(o)", [DEVICE]),
                {"kind": "authorize"},
                {"ok": False, "reason": "canceled"},
                ("org.bluez.Error.Canceled",),
                {
                    "type": "error",
                    "name": "org.bluez.Error.AuthenticationCanceled",
                    "message": "AuthenticationCanceled",
                },
            ),
            (
                "allow a service once",
                "AuthorizeService",
                GLib.Variant("(os)", [DEVICE, HID_UUID]),
                {"kind": "authorize-service", "uuid": HID_UUID},
                {"ok": True},
                ("()", ()),
                {"type": "result"},
            ),
        ]

        for index, (name, method, parameters, fields, reply, agent_reply, outcome) in enumerate(cases, start=1):
            with self.subTest(name):
                self.fake.pair_prompt = (method, parameters)
                self.send({"type": "pair", "id": f"p{index}", "device": DEVICE})

                self.assertEqual(self.next_message("request"), {**base, "req": f"r{index}", **fields})

                self.send({"type": "reply", "req": f"r{index}", **reply})
                self.assertEqual(self.next_message(outcome["type"]), {**outcome, "id": f"p{index}"})
                self.assertEqual(self.agent_replies(index)[-1], (method, *agent_reply))

    def test_a_second_request_for_a_busy_device_is_rejected_without_a_prompt(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")

        self.fake.call_agent("RequestAuthorization", GLib.Variant("(o)", [DEVICE]))

        self.assertEqual(self.agent_replies(1), [("RequestAuthorization", "org.bluez.Error.Rejected")])
        self.assertEqual(self.next_message("log")["level"], "warn")
        self.assertEqual([line["type"] for line in self.lines].count("request"), 1)

        self.send({"type": "reply", "req": "r1", "ok": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p1"})

    def test_cancel_pairing_goes_to_bluetoothd_only_while_our_pair_runs_there(self) -> None:
        self.hello()
        self.send({"type": "cancel", "id": "c0", "device": DEVICE})
        error = self.next_message("error")

        self.assertEqual((error["id"], error["name"]), ("c0", "org.bluez.Error.DoesNotExist"))
        self.assertNotIn("CancelPairing", self.call_names())

        self.fake.pair_prompt = ("RequestPinCode", GLib.Variant("(o)", [DEVICE]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")
        self.send({"type": "cancel", "id": "c1", "device": DEVICE})

        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r1"})
        self.assertEqual(self.next_message("error")["name"], "org.bluez.Error.AuthenticationCanceled")
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "c1"})
        self.wait_for(lambda: self.agent.lifecycle.registration is None, "the registration to end")
        self.assertEqual(self.types_since(0)[-1], "result")
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "CancelPairing", "UnregisterAgent"])
        self.assertEqual(
            sorted(self.agent_replies(2)), [("Cancel", "()", ()), ("RequestPinCode", "org.bluez.Error.Canceled")]
        )

    def test_a_cancel_before_the_pair_reached_bluetoothd_ends_it_here(self) -> None:
        self.hello()
        self.fake.hold_manager = "RegisterAgent"
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RegisterAgent")

        self.send({"type": "cancel", "id": "c1", "device": DEVICE})
        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("p1", "org.bluez.Error.AuthenticationCanceled"))
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "c1"})

        self.fake.answer_held()
        self.fake.hold_manager = None
        self.wait_for(lambda: self.agent.lifecycle.registration is None, "the registration to end")
        self.assertEqual(self.types_since(0), ["ready", "error", "result"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "UnregisterAgent"], "the Pair never went out")

    def test_an_unanswered_request_is_canceled_at_the_deadline(self) -> None:
        self.stop_agent()
        self.start_agent(SHORT_DEADLINE_MS)
        self.opt_in()

        self.fake.call_agent("RequestAuthorization", GLib.Variant("(o)", [DEVICE]))
        request = self.next_message("request")

        self.assertEqual(
            request,
            {
                "type": "request",
                "req": "r1",
                "kind": "authorize",
                "device": DEVICE,
                "incoming": True,
                "deadline_ms": SHORT_DEADLINE_MS,
            },
        )
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r1"})
        self.assertEqual(self.next_message("log")["level"], "info")
        self.assertEqual(self.agent_replies(1), [("RequestAuthorization", "org.bluez.Error.Canceled")])

        self.send({"type": "reply", "req": "r1", "ok": True})
        late = self.next_message("log")
        self.assertEqual((late["level"], "no longer pending" in late["text"]), ("info", True))
        self.assertEqual(len(self.fake.agent_replies), 1)

    def test_a_stranger_cannot_call_the_agent(self) -> None:
        self.opt_in()
        stranger = Gio.DBusConnection.new_for_address_sync(self.address, CONNECTION_FLAGS, None, None)
        outcome = []

        def done(bus: Gio.DBusConnection, result: Gio.AsyncResult) -> None:
            try:
                outcome.append(bus.call_finish(result).unpack())
            except GLib.Error as error:
                outcome.append(Gio.DBusError.get_remote_error(error))

        stranger.call(
            self.agent.bus.get_unique_name(),
            self.agent_module.AGENT_PATH,
            "org.bluez.Agent1",
            "RequestAuthorization",
            GLib.Variant("(o)", [DEVICE]),
            None,
            Gio.DBusCallFlags.NONE,
            5000,
            None,
            done,
        )
        self.pump(lambda: bool(outcome), "the stranger's answer")
        stranger.close_sync(None)

        self.assertEqual(outcome, ["org.freedesktop.DBus.Error.AccessDenied"])
        self.assertEqual(self.next_message("log")["level"], "warn")
        self.assertNotIn("request", [line["type"] for line in self.lines])

    def test_a_display_is_answered_at_once_updated_in_place_and_closed_with_the_pair(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("DisplayPinCode", GLib.Variant("(os)", [DEVICE, "042817"]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})

        self.assertEqual(
            self.next_message("request"),
            {
                "type": "request",
                "req": "r1",
                "kind": "display-pin",
                "device": DEVICE,
                "incoming": False,
                "pin": "042817",
            },
        )
        self.assertEqual(self.agent_replies(1), [("DisplayPinCode", "()", ())])
        self.fake.finish_pair(None)
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r1"})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p1"})

        self.fake.pair_prompt = ("DisplayPasskey", GLib.Variant("(ouq)", [DEVICE, 42817, 0]))
        self.send({"type": "pair", "id": "p2", "device": DEVICE})
        shown = {
            "type": "request",
            "req": "r2",
            "kind": "display-passkey",
            "device": DEVICE,
            "incoming": False,
            "passkey": 42817,
            "entered": 0,
        }

        self.assertEqual(self.next_message("request"), shown)
        self.assertEqual(self.agent_replies(2)[-1], ("DisplayPasskey", "()", ()))

        self.fake.call_agent("DisplayPasskey", GLib.Variant("(ouq)", [DEVICE, 42817, 3]))
        self.assertEqual(self.next_message("request"), {**shown, "entered": 3})

        self.fake.finish_pair(None)
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r2"})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p2"})

    def test_once_the_device_is_paired_the_page_hears_it_and_no_cancel_pairing_goes_out(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("DisplayPasskey", GLib.Variant("(ouq)", [DEVICE, 42817, 0]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")

        self.fake.set_paired()
        self.assertEqual(self.next_message("paired"), {"type": "paired", "id": "p1", "device": DEVICE})
        self.fake.set_paired()
        self.fake.set_paired(OTHER_DEVICE)

        self.send({"type": "cancel", "id": "c1", "device": DEVICE})
        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("c1", "org.bluez.Error.AlreadyExists"))
        self.assertEqual(self.types_since(0), ["ready", "request", "paired", "error"], "paired is said once")
        self.assertNotIn("CancelPairing", self.call_names())

        self.agent.shutdown()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r1"})
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "UnregisterAgent"])

    def test_bonded_alone_finishes_the_pair_too(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("DisplayPasskey", GLib.Variant("(ouq)", [DEVICE, 42817, 0]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")

        self.fake.set_paired(DEVICE, "Bonded")

        self.assertEqual(self.next_message("paired"), {"type": "paired", "id": "p1", "device": DEVICE})
        self.send({"type": "cancel", "id": "c1", "device": DEVICE})
        self.assertEqual(self.next_message("error")["name"], "org.bluez.Error.AlreadyExists")
        self.assertNotIn("CancelPairing", self.call_names())

    def test_a_failed_cancel_pairing_leaves_the_pair_cancellable_again(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("RequestPinCode", GLib.Variant("(o)", [DEVICE]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")
        self.fake.fail_cancel = "org.bluez.Error.NotReady"

        self.send({"type": "cancel", "id": "c1", "device": DEVICE})
        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("c1", "org.bluez.Error.NotReady"))

        self.fake.fail_cancel = None
        self.send({"type": "cancel", "id": "c2", "device": DEVICE})
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r1"})
        self.assertEqual(self.next_message("error")["id"], "p1")
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "c2"})
        self.assertEqual(self.call_names()[:4], ["RegisterAgent", "Pair", "CancelPairing", "CancelPairing"])

    def test_a_failed_unregister_is_not_retried_until_something_changes(self) -> None:
        self.hello()
        self.fake.hold_manager = "UnregisterAgent"
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p1"})
        self.pump(lambda: self.fake.held_invocation is not None, "the held UnregisterAgent")
        self.fake.hold_manager = None

        self.fake.answer_held("org.freedesktop.DBus.Error.NoReply")
        self.wait_for(lambda: self.agent.lifecycle.blocked is not None, "the failure to land")
        self.assertEqual(self.types_since(0), ["ready", "result"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "UnregisterAgent"], "no retry on its own")
        self.assertIsInstance(self.agent.lifecycle.registration, self.agent_module.Registered)
        self.assertEqual(self.fake.agents, [(self.agent.bus.get_unique_name(), self.agent_module.AGENT_PATH)])

        # the next need uses the registration that is still there (its prompt reaches us), and its end tries again
        self.fake.pair_prompt = ("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))
        self.send({"type": "pair", "id": "p2", "device": DEVICE})
        request = self.next_message("request")
        self.send({"type": "reply", "req": request["req"], "ok": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p2"})
        self.wait_for(lambda: self.agent.lifecycle.registration is None, "the registration to end")
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "UnregisterAgent", "Pair", "UnregisterAgent"])
        self.assertEqual(self.fake.agents, [])

    def test_shutdown_waits_for_the_call_in_flight_and_undoes_what_its_answer_confirms(self) -> None:
        self.hello()
        self.fake.hold_manager = "RegisterAgent"
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RegisterAgent")

        self.agent.shutdown()
        self.assertEqual(self.agent.exit_calls, 1, "the wait for the answer")
        self.fake.hold_manager = None
        self.fake.answer_held()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")

        self.assertEqual(self.types_since(0), ["ready"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "UnregisterAgent"], "confirmed, so undone")
        self.assertEqual(self.fake.agents, [])

    def test_shutdown_waits_for_the_registration_it_awaits_not_for_an_earlier_owner_s_stale_reply(self) -> None:
        self.hello()
        self.fake.hold_manager = "RegisterAgent"
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RegisterAgent at the old owner")
        stale = self.fake.held_invocation
        self.fake.held_invocation = None

        self.fake.restart()
        self.next_message("ready")
        self.send({"type": "pair", "id": "p2", "device": DEVICE})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RegisterAgent at the new owner")

        self.agent.shutdown()
        self.assertEqual(self.agent.exit_calls, 1)
        stale.return_value(None)
        self.settled()
        self.assertEqual(self.agent.exit_calls, 1, "the old owner's answer is not the one awaited")

        self.fake.hold_manager = None
        self.fake.answer_held()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")
        self.assertEqual(self.call_names(), ["RegisterAgent", "RegisterAgent", "UnregisterAgent"])
        self.assertEqual(self.fake.agents, [])

    def test_a_registration_bluetoothd_forgot_ends_the_incoming_prompts_when_the_helper_learns_it(self) -> None:
        self.opt_in()
        self.fake.call_agent("DisplayPasskey", GLib.Variant("(ouq)", [OTHER_DEVICE, 42817, 0]))
        shown = self.next_message("request")
        self.send({"type": "set-default", "id": "d1", "on": False})
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": shown["req"]})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d1"})

        # the daemon forgot the agent: the next RequestDefaultAgent says so, and a display shown meanwhile ends
        self.fake.hold_manager = "RequestDefaultAgent"
        self.send({"type": "set-default", "id": "d2", "on": True})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RequestDefaultAgent")
        self.fake.call_agent("DisplayPasskey", GLib.Variant("(ouq)", [OTHER_DEVICE, 42817, 1]))
        later = self.next_message("request")
        self.fake.hold_manager = None
        self.fake.answer_held("org.bluez.Error.DoesNotExist")

        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": later["req"]})
        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("d2", "org.bluez.Error.DoesNotExist"))
        self.assertIsNone(self.agent.lifecycle.registration)

    def test_shutdown_stops_waiting_for_an_answer_that_never_comes(self) -> None:
        self.hello()
        self.fake.hold_manager = "RegisterAgent"
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RegisterAgent")

        self.agent.shutdown()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit deadline")

        self.assertEqual(self.call_names(), ["RegisterAgent"], "the closing connection cleans it up")
        self.fake.hold_manager = None
        self.fake.answer_held()

    def test_bluetoothd_restart_ends_prompts_fails_our_pair_and_drops_the_opt_in(self) -> None:
        self.opt_in()
        self.fake.pair_prompt = ("DisplayPasskey", GLib.Variant("(ouq)", [DEVICE, 42817, 0]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")
        old_owner = self.fake.bus.get_unique_name()
        start = len(self.lines)

        self.fake.restart()
        new_owner = self.fake.bus.get_unique_name()
        self.assertNotEqual(new_owner, old_owner)
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r1"})
        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("p1", "org.freedesktop.DBus.Error.NameHasNoOwner"))
        self.assertEqual(self.next_message("bluez"), {"type": "bluez", "owner": None})
        self.assertEqual(self.next_message("bluez"), {"type": "bluez", "owner": new_owner})
        self.assertEqual(self.next_message("ready")["bluez_owner"], new_owner)
        self.assertEqual(self.types_since(start), ["request-cancelled", "error", "bluez", "bluez", "ready"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "RequestDefaultAgent", "Pair"])
        self.assertFalse(self.agent.lifecycle.default_wanted)
        self.assertIsNone(self.agent.lifecycle.registration)

        # the old life's late answer to p1 must not end the replacement's p2
        self.fake.pair_prompt = ("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))
        self.send({"type": "pair", "id": "p2", "device": DEVICE})
        self.assertEqual(self.next_message("request")["incoming"], False)
        self.fake.old_pair_invocations[DEVICE].return_value(None)
        self.send({"type": "cancel", "id": "c2", "device": DEVICE})
        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r2"})
        self.assertEqual(self.next_message("error")["id"], "p2")
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "c2"})
        self.assertEqual(self.fake.pair_owners, [old_owner, new_owner])
        self.assertEqual(self.answered_ids(), ["d0", "p1", "p2", "c2"])

    def test_the_same_owner_reclaiming_the_name_gets_the_registration_it_no_longer_needs_undone(self) -> None:
        self.opt_in()
        owner = self.fake.bus.get_unique_name()
        start = len(self.lines)

        self.fake.unown()
        self.assertEqual(self.next_message("bluez"), {"type": "bluez", "owner": None})
        self.assertFalse(self.agent.lifecycle.default_wanted)
        self.fake.claim_now()
        self.assertEqual(self.next_message("bluez"), {"type": "bluez", "owner": owner})
        ready = self.next_message("ready")

        self.assertEqual((ready["id"], ready["bluez_owner"]), ("h1", owner))
        self.assertEqual(self.types_since(start), ["bluez", "bluez", "ready"])
        self.assertEqual(self.call_names(), ["RegisterAgent", "RequestDefaultAgent", "UnregisterAgent"])
        self.assertEqual(self.fake.agents, [])

    def owner_leaves_during_the_opt_in(self) -> tuple[str, int]:
        """Ask for the opt-in and have the owner release and reclaim its name while RequestDefaultAgent waits.

        Returns the owner's unique name and the index in self.lines after the hello's ready, for a trace.
        """

        self.hello()
        start = len(self.lines)
        self.fake.hold_manager = "RequestDefaultAgent"
        self.send({"type": "set-default", "id": "d1", "on": True})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RequestDefaultAgent")

        owner = self.fake.bus.get_unique_name()
        self.fake.unown()
        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("d1", "org.freedesktop.DBus.Error.NameHasNoOwner"))
        self.assertEqual(self.next_message("bluez"), {"type": "bluez", "owner": None})
        self.fake.claim_now()
        self.assertEqual(self.next_message("bluez"), {"type": "bluez", "owner": owner})

        return owner, start

    def test_an_opt_in_the_owner_left_during_is_answered_once_and_undone_when_the_owner_returns(self) -> None:
        for name, answer in (
            ("the held call lands", lambda fake: fake.answer_held()),
            ("the held call fails", lambda fake: fake.answer_held("org.bluez.Error.Rejected")),
        ):
            with self.subTest(name):
                owner, start = self.owner_leaves_during_the_opt_in()

                answer(self.fake)
                self.fake.hold_manager = None

                ready = self.next_message("ready")
                self.assertEqual((ready["id"], ready["bluez_owner"]), ("h1", owner))
                self.assertEqual(self.types_since(start), ["error", "bluez", "bluez", "ready"])
                self.assertEqual(self.call_names(), ["RegisterAgent", "RequestDefaultAgent", "UnregisterAgent"])
                self.assertEqual(self.answered_ids(), ["d1"])
                self.assertIsNone(self.agent.lifecycle.registration)

                self.tearDown()
                self.setUp()

    def test_a_pair_sent_before_the_restart_was_seen_fails_and_the_next_one_goes_to_the_new_owner(self) -> None:
        self.hello()

        self.fake.restart()
        self.send({"type": "pair", "id": "p1", "device": DEVICE})

        self.assertEqual(
            self.next_message("error"),
            {
                "type": "error",
                "id": "p1",
                "name": "org.freedesktop.DBus.Error.NameHasNoOwner",
                "message": "bluetoothd went away during pairing",
            },
        )
        new_owner = self.fake.bus.get_unique_name()
        self.assertEqual(self.next_message("ready")["bluez_owner"], new_owner)
        self.assertEqual(self.types_since(0), ["ready", "error", "bluez", "bluez", "ready"])
        self.assertEqual(self.call_names(), ["RegisterAgent"], "sent to the old owner, which still answered it")
        self.assertEqual(self.fake.pair_owners, [], "the Pair itself never went out")
        self.assertIsNone(self.agent.lifecycle.registration)

        self.send({"type": "cancel", "id": "c1", "device": DEVICE})
        self.assertEqual(self.next_message("error")["name"], "org.bluez.Error.DoesNotExist")
        self.send({"type": "pair", "id": "p2", "device": DEVICE})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p2"})
        self.wait_for(lambda: self.agent.lifecycle.registration is None, "the registration to end")
        self.assertEqual(self.types_since(0)[-1], "result")
        self.assertEqual(self.fake.pair_owners, [new_owner])
        self.assertEqual(self.call_names()[1:], ["RegisterAgent", "Pair", "UnregisterAgent"])

    def test_an_opt_in_in_flight_at_a_restart_is_answered_once(self) -> None:
        self.hello()
        self.send({"type": "set-default", "id": "d1", "on": True})
        self.fake.restart()

        error = self.next_message("error")
        self.assertEqual((error["id"], error["name"]), ("d1", "org.freedesktop.DBus.Error.NameHasNoOwner"))
        self.assertEqual(self.next_message("ready")["bluez_owner"], self.fake.bus.get_unique_name())
        self.assertEqual(self.answered_ids(), ["d1"])
        self.assertEqual(self.types_since(0)[-1], "ready")
        self.assertFalse(self.agent.lifecycle.default_wanted)

    def test_release_ends_the_prompts_and_the_opt_in_and_a_new_opt_in_registers_again(self) -> None:
        self.opt_in()
        self.fake.call_agent("RequestAuthorization", GLib.Variant("(o)", [DEVICE]))
        request = self.next_message("request")

        self.fake.call_agent("Release", None)

        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": request["req"]})
        self.assertEqual(self.next_message("released"), {"type": "released"})
        self.assertEqual(
            sorted(self.agent_replies(2)), [("Release", "()", ()), ("RequestAuthorization", "org.bluez.Error.Canceled")]
        )
        self.assertEqual(self.types_since(0)[-1], "released")
        self.assertEqual(self.call_names(), ["RegisterAgent", "RequestDefaultAgent"])

        self.send({"type": "set-default", "id": "d1", "on": True})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "d1"})
        self.assertEqual(
            self.call_names(), ["RegisterAgent", "RequestDefaultAgent", "RegisterAgent", "RequestDefaultAgent"]
        )

    def test_cancel_pairing_goes_out_once_even_when_shutdown_follows_a_cancel(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("RequestPinCode", GLib.Variant("(o)", [DEVICE]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")

        self.send({"type": "cancel", "id": "c1", "device": DEVICE})
        self.send({"type": "cancel", "id": "c2", "device": DEVICE})
        self.assertEqual(self.next_message("error")["id"], "c2")
        self.agent.shutdown()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")

        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "CancelPairing", "UnregisterAgent"])

    def test_shutdown_cancels_the_prompt_our_pair_and_the_registration(self) -> None:
        counted = self.count_invocations()
        self.hello()
        self.fake.pair_prompt = ("RequestPinCode", GLib.Variant("(o)", [DEVICE]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")

        self.agent.shutdown()
        self.agent.shutdown()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")

        self.assertEqual(self.next_message("request-cancelled"), {"type": "request-cancelled", "req": "r1"})
        self.assertEqual(self.call_names(), ["RegisterAgent", "Pair", "CancelPairing", "UnregisterAgent"])
        self.assertEqual(self.fake.agents, [])
        self.assertEqual(
            sorted(self.agent_replies(2)), [("Cancel", "()", ()), ("RequestPinCode", "org.bluez.Error.Canceled")]
        )
        self.assert_each_answered_once(counted, ["RequestPinCode", "Cancel"])

    def test_a_request_arriving_during_shutdown_is_answered_canceled_at_once(self) -> None:
        """The exit's UnregisterAgent is still out, so bluetoothd may still ask: the answer is Canceled, now."""

        counted = self.count_invocations()
        self.opt_in()
        self.fake.hold_manager = "UnregisterAgent"
        self.agent.shutdown()
        self.pump(lambda: self.fake.held_invocation is not None, "the exit's UnregisterAgent, held")

        self.fake.call_agent("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))

        self.assertEqual(self.agent_replies(1), [("RequestConfirmation", "org.bluez.Error.Canceled")])
        self.fake.answer_held()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")
        self.assert_each_answered_once(counted, ["RequestConfirmation"])

    def test_lines_that_are_not_valid_messages_are_logged_and_the_prompt_stays_open(self) -> None:
        self.hello()
        self.fake.pair_prompt = ("RequestPinCode", GLib.Variant("(o)", [DEVICE]))
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.next_message("request")

        self.agent.handle_line("{not json")
        self.send({"type": "dance"})
        self.send({"type": "reply", "req": "r1", "pin": "has space"})
        self.send({"type": "reply", "req": "r1", "pin": "0123456789ABCDEFG"})
        warnings = [self.next_message("log")["level"] for _ in range(4)]

        self.assertEqual(warnings, ["warn"] * 4)
        self.assertEqual(self.fake.agent_replies, [])

        self.send({"type": "reply", "req": "r1", "pin": "0123456789ABCDEF"})
        self.assertEqual(self.next_message("result"), {"type": "result", "id": "p1"})
        self.assertEqual(self.agent_replies(1), [("RequestPinCode", "(s)", ("0123456789ABCDEF",))])

    # -- the page's pipe closes under the running helper: the session ends once, in order, after the current work

    def test_a_write_failing_inside_an_effect_list_shuts_down_after_the_list(self) -> None:
        """The opt-in's result fails to write halfway through RequestDefaultAgent's reply effects.

        The Pair that waited behind the call still starts in that dispatch; the shutdown follows it, cancelling
        that Pair and unregistering. Nothing starts after the unregistration. The fake holds the Pair at a
        prompt, so this order is the only correct one at any speed.
        """

        self.hello()
        self.fake.hold_manager = "RequestDefaultAgent"
        self.send({"type": "set-default", "id": "d1", "on": True})
        self.pump(lambda: self.fake.held_invocation is not None, "the held RequestDefaultAgent")
        self.send({"type": "pair", "id": "p1", "device": DEVICE})
        self.fake.pair_prompt = ("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))
        self.agent.write_line = broken_pipe
        order = self.record_entries_and_exits()

        self.fake.answer_held()

        self.pump(lambda: "UnregisterAgent" in self.call_names(), "the shutdown's UnregisterAgent")
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")
        calls = self.call_names()
        self.assertEqual(
            calls[calls.index("RequestDefaultAgent") :],
            ["RequestDefaultAgent", "Pair", "CancelPairing", "UnregisterAgent"],
        )
        self.assertEqual(order[:3], [("run", "enter"), ("run", "exit"), ("shutdown", "enter")])

    def test_a_write_failing_while_bluetoothd_cancels_two_prompts_answers_each_once(self) -> None:
        """Two held prompts, the page gone, then Agent1.Cancel: each prompt is answered Canceled once.

        Cancel itself is answered, and the shutdown follows the round of cancellations instead of cutting into it.
        """

        counted = self.count_invocations()
        self.opt_in()
        self.fake.call_agent("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))
        self.fake.call_agent("RequestConfirmation", GLib.Variant("(ou)", [OTHER_DEVICE, 42818]))
        self.next_message("request")
        self.next_message("request")
        self.agent.write_line = broken_pipe
        order = self.record_entries_and_exits()

        self.fake.call_agent("Cancel", None)

        self.assertEqual(
            sorted(self.agent_replies(3)),
            [
                ("Cancel", "()", ()),
                ("RequestConfirmation", "org.bluez.Error.Canceled"),
                ("RequestConfirmation", "org.bluez.Error.Canceled"),
            ],
        )
        self.pump(lambda: "UnregisterAgent" in self.call_names(), "the shutdown that follows")
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")
        self.assertEqual(len(self.fake.agent_replies), 3, "no prompt answered twice")
        self.assert_each_answered_once(counted, ["RequestConfirmation", "RequestConfirmation", "Cancel"])
        # bluetoothd's round of cancellations ran to its end before shutdown began; shutdown's own round came after
        self.assertEqual(
            order[:4],
            [("cancel-all", "enter"), ("cancel-all", "exit"), ("shutdown", "enter"), ("cancel-all", "enter")],
        )

    def test_every_request_kind_arriving_during_shutdown_is_answered_canceled_at_once(self) -> None:
        """Whatever bluetoothd asks while the exit's UnregisterAgent is still out is answered Canceled, now.

        The table is the helper's own: a kind the helper serves without an entry here fails first.
        """

        served = sorted([*self.agent_module.ANSWERABLE_KINDS, *self.agent_module.DISPLAY_KINDS])
        requests = agent1_requests()
        self.assertEqual(sorted(method for method, _ in requests), served)
        for method, parameters in requests:
            with self.subTest(method=method):
                counted = self.count_invocations()
                self.opt_in()
                self.fake.hold_manager = "UnregisterAgent"
                self.agent.shutdown()
                self.pump(lambda: self.fake.held_invocation is not None, "the exit's UnregisterAgent, held")
                before = len(self.fake.agent_replies)

                self.fake.call_agent(method, parameters)

                self.assertEqual(self.agent_replies(before + 1)[before:], [(method, "org.bluez.Error.Canceled")])
                self.fake.answer_held()
                self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")
                self.assert_each_answered_once(counted, [method])

    def test_a_request_arriving_during_a_closed_pipe_shutdown_is_answered_canceled_at_once(self) -> None:
        """A display's request line is the write that fails; the shutdown it defers holds at UnregisterAgent."""

        counted = self.count_invocations()
        self.opt_in()
        self.fake.hold_manager = "UnregisterAgent"
        self.agent.write_line = broken_pipe
        self.fake.call_agent("DisplayPasskey", GLib.Variant("(ouq)", [DEVICE, 123456, 0]))
        self.pump(lambda: self.fake.held_invocation is not None, "the deferred shutdown's UnregisterAgent, held")

        self.fake.call_agent("RequestConfirmation", GLib.Variant("(ou)", [OTHER_DEVICE, 42817]))

        self.assertEqual(
            sorted(self.agent_replies(2)),
            [("DisplayPasskey", "()", ()), ("RequestConfirmation", "org.bluez.Error.Canceled")],
        )
        self.fake.answer_held()
        self.pump(lambda: self.agent.exit_calls == 0, "the exit calls")
        self.assert_each_answered_once(counted, ["DisplayPasskey", "RequestConfirmation"])

    def record_entries_and_exits(self) -> list[tuple[str, str]]:
        """Wrap the agent's effect runner, prompt cancellation and shutdown to log when each begins and ends."""

        order: list[tuple[str, str]] = []

        def wrap(name: str, method: Callable[..., object]) -> Callable[..., object]:
            def wrapped(*args: object) -> object:
                order.append((name, "enter"))
                try:
                    return method(*args)
                finally:
                    order.append((name, "exit"))

            return wrapped

        for name, attribute in (("run", "run"), ("cancel-all", "cancel_all_pending"), ("shutdown", "shutdown")):
            setattr(self.agent, attribute, wrap(name, getattr(self.agent, attribute)))

        return order

    def test_a_closed_page_pipe_ends_the_helper_process_in_order(self) -> None:
        """The page's end of stdout is gone: the next line to it fails, and the helper shuts down instead of dying.

        Python ignores SIGPIPE, so the write raises BrokenPipeError; the helper then cancels its Pair, unregisters,
        and exits 0, without a traceback and without the interpreter's own complaint about the final flush.
        """

        env = {**os.environ, "DBUS_SYSTEM_BUS_ADDRESS": self.address}
        helper = subprocess.Popen(
            [sys.executable, str(AGENT_SOURCE)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            text=True,
        )
        assert helper.stdin is not None and helper.stdout is not None and helper.stderr is not None
        try:
            helper.stdin.write(json.dumps({"type": "hello", "id": "h1"}) + "\n")
            helper.stdin.flush()
            readable, _, _ = select.select([helper.stdout], [], [], WAIT_SECONDS)
            self.assertTrue(readable, "no ready line from the helper in time")
            self.assertEqual(json.loads(helper.stdout.readline())["type"], "ready")
            self.fake.pair_prompt = ("RequestConfirmation", GLib.Variant("(ou)", [DEVICE, 42817]))
            helper.stdout.close()

            helper.stdin.write(json.dumps({"type": "pair", "id": "p1", "device": DEVICE}) + "\n")
            helper.stdin.flush()

            # RegisterAgent, Pair, then the prompt: its request line is the write that fails
            self.pump(lambda: "UnregisterAgent" in self.call_names(), "the helper's UnregisterAgent")
            self.assertEqual(helper.wait(timeout=WAIT_SECONDS), 0, "a shutdown, not death by SIGPIPE")
            stderr = helper.stderr.read()
        finally:
            if helper.poll() is None:
                helper.kill()
            helper.wait(timeout=WAIT_SECONDS)
            for stream in (helper.stdin, helper.stdout, helper.stderr):
                if not stream.closed:
                    stream.close()

        self.assertNotIn("Traceback", stderr)
        self.assertNotIn("Exception ignored", stderr)
        calls = self.call_names()
        self.assertEqual(calls[calls.index("Pair") :], ["Pair", "CancelPairing", "UnregisterAgent"])


@unittest.skipIf(Gio is None, f"needs PyGObject: {MISSING}")
class HelperWithoutASystemBus(unittest.TestCase):
    """The helper as a process on a host whose system bus address points at nothing."""

    def test_it_exits_with_the_protocol_error_line_and_no_traceback(self) -> None:
        env = {**os.environ, "DBUS_SYSTEM_BUS_ADDRESS": "unix:path=/nonexistent/system_bus_socket"}

        run = subprocess.run(
            [sys.executable, str(AGENT_SOURCE)], capture_output=True, text=True, env=env, timeout=30, check=False
        )

        self.assertEqual(run.returncode, 1)
        self.assertTrue(run.stderr.startswith("error: cannot reach the system bus"), run.stderr)
        self.assertNotIn("Traceback", run.stderr)
        self.assertEqual(run.stdout, "")


if __name__ == "__main__":
    unittest.main()
