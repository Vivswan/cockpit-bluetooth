#!/usr/bin/python3
"""Pairing for the fake bluetoothd: agent callbacks and a scripted Pair on python-dbusmock's bluez5 template.

Runs after 00_adapter.py and 10_devices.py. It installs, on the running mock, what a browser test needs
to drive the page's pairing agent the way bluetoothd would:

    org.bluez.Mock on /org/bluez          what it does
    ArmNextPair(sss device, prompt, value) the next Pair on the device asks the agent that prompt, then pairs or fails as the agent answered;
                                           for RequestPinCode a non-empty value is the PIN that pairs, any other answer fails the Pair;
                                           a Display* prompt is shown and the Pair then waits for FinishPair or CancelPairing
    MarkPaired(s device)                   Device1.Paired and Bonded turn true on a device whose Pair waits, as they do once the bond is stored
    FinishPair(s device)                   the waiting Pair on the device ends as paired
    FailNextPair(ss device, error_name)    the next Pair on the device fails with that org.bluez.Error.* name
    Simulate<Agent1 method>(...)           calls that Agent1 method on the default agent, as an incoming request would
    SimulateCancel(s device)               calls Agent1.Cancel on the agent holding the device's prompt, else the default agent
    SimulateRelease()                      calls Agent1.Release on the default agent and forgets it, as a stopping bluetoothd does
    SetPairingBehaviour(os device, kind)   what a Pair on the device does when nothing is armed, until the device object is removed
    LastAgentReply (property, s)           "<method>:ok", "<method>:<value>" or "<method>:<error name>" of the latest agent answer
    DefaultAgent (property, s)             the default agent's path, "" while none: what an incoming request would reach
    AgentCalls (property, as)              every Agent1 call made, oldest first: "<method> <agent connection> <device path>"
    OwnerChangesSeen (property, u)         NameOwnerChanged signals the agent receiver handled since the install: one per bus event

The kinds a behaviour can be, for a hand test that clicks Pair and types what it sees: pin asks RequestPinCode and
pairs on exactly 0000; passkey-confirm asks RequestConfirmation with 000000; just-works pairs with no prompt;
refuse fails with AuthenticationFailed. A wrong PIN fails with AuthenticationFailed, as BlueZ does. Nothing stored
is today's behaviour, and an armed one-shot (ArmNextPair, FailNextPair) runs first. Whatever removes the device
object (Adapter1.RemoveDevice, RemoveAdapterWithDevices, ExpireDevice) forgets both, and a Pair held on the device
fails as DoesNotExist after its agent heard Cancel.

RegisterAgent and UnregisterAgent are replaced by versions that remember the sender, so the agent's
connection is known without scanning the bus. On every device, present and future, Pair becomes
asynchronous so it can wait on the agent while the mock keeps serving; CancelPairing stays synchronous
and returns once it has dispatched Agent1.Cancel and failed the held Pair.

Python stdlib and dbus-python only (both ship with dbusmock). Idempotent: a second run changes nothing
while the mock object carries the first; after Reset it installs again and drops the first run's receiver,
so each bus event reaches one receiver, which OwnerChangesSeen counts.
"""

from __future__ import annotations

import inspect
import sys
from typing import TYPE_CHECKING

import dbus

if TYPE_CHECKING:
    from collections.abc import Callable

    from dbusmock.mockobject import DBusMockObject

BLUEZ = "org.bluez"
MANAGER_PATH = "/org/bluez"
MOCK_IFACE = "org.freedesktop.DBus.Mock"
BLUEZ_MOCK_IFACE = "org.bluez.Mock"


# One function by necessity: dbusmock exec's its source under foreign globals, so every helper is nested in it.
def install(bluez: DBusMockObject, objects: dict[str, DBusMockObject]) -> None:
    """Install the pairing hooks on the mock's /org/bluez object; runs inside the mock process.

    dbusmock exec's this function's source with its own module globals, so the body names only dbus, its
    two arguments and what it defines itself, and every helper is nested here.

    Args:
        bluez: the mock object at /org/bluez, the AgentManager1 of the bluez5 template.
        objects: dbusmock's table of every exported object by path.
    """

    if getattr(bluez, "pairing", None) is not None:
        return

    agent_iface = "org.bluez.Agent1"
    agent_manager_iface = "org.bluez.AgentManager1"
    device_iface = "org.bluez.Device1"
    bluez_mock_iface = "org.bluez.Mock"
    agent_call_timeout_s = 120.0
    # An agent error reply -> how bluetoothd fails the Pair that waited on it.
    pair_failures = {
        "org.bluez.Error.Rejected": "org.bluez.Error.AuthenticationRejected",
        "org.bluez.Error.Canceled": "org.bluez.Error.AuthenticationCanceled",
    }
    # Prompt a Pair may be armed with -> the signature of its arguments after the device path.
    prompt_extra_signatures = {
        "RequestPinCode": "",
        "RequestPasskey": "",
        "RequestConfirmation": "u",
        "RequestAuthorization": "",
        "AuthorizeService": "s",
        "DisplayPinCode": "s",
        "DisplayPasskey": "uq",
    }

    bus = bluez.connection

    class AgentWork:
        """What each agent still shows, mirroring the helper's own table.

        One entry per device, a request awaiting an answer or a display, and Agent1.Cancel ends all of it (it
        takes no device). Each entry has an identity of its own, so the callback of one call never removes the
        entry a later call put at the same device.

        Attributes:
            held: agent (sender, path) -> {device path: ("request" | "display", entry token)}.
        """

        def __init__(self) -> None:
            self.held: dict[tuple[str, str], dict[str, tuple[str, object]]] = {}

        def sent(self, agent: tuple[str, str], device: str, display: bool) -> object | None:
            """Record a call about to go out and return its entry's token; None when the helper will refuse it."""

            entries = self.held.setdefault(agent, {})
            current = entries.get(device)
            if current is not None and current[0] == "request":
                return None

            token = object()
            entries[device] = ("display" if display else "request", token)
            return token

        def ended(self, agent: tuple[str, str], device: str, token: object) -> None:
            """The request was answered, or the display refused: its own entry goes, a newer one stays."""

            entries = self.held.get(agent)
            if entries is not None and entries.get(device, (None, None))[1] is token:
                del entries[device]

        def cancelled(self, agent: tuple[str, str]) -> None:
            """Cancel, Release, UnregisterAgent or a dropped connection: the agent shows nothing any more."""

            self.held.pop(agent, None)

        def display_closed(self, agent: tuple[str, str], device: str) -> None:
            """The agent's own Pair for the device ended, which closes the display it showed for it."""

            entries = self.held.get(agent)
            if entries is not None and entries.get(device, (None, None))[0] == "display":
                del entries[device]

        def holder(self, device: str) -> tuple[str, str] | None:
            """The agent showing something about the device, one with a request before one with a display."""

            for kind in ("request", "display"):
                for agent, entries in self.held.items():
                    if entries.get(device, (None, None))[0] == kind:
                        return agent

            return None

    # An instruction is what a Pair follows: ("fail", error name), or ("prompt", method, signature, args, expected)
    # with the reply value that pairs, None for any. A stored behaviour is an instruction too, None for just-works.
    behaviour_instructions: dict[str, tuple | None] = {
        "pin": ("prompt", "RequestPinCode", "o", [], "0000"),
        "passkey-confirm": ("prompt", "RequestConfirmation", "ou", [dbus.UInt32(0)], None),
        "just-works": None,
        "refuse": ("fail", "org.bluez.Error.AuthenticationFailed"),
    }
    # agents: sender -> agent path. next_pair: device path -> the one-shot instruction. behaviour: device path ->
    # the stored instruction. pending: device path -> the held Pair, with the token its callback answers to.
    # agent_calls: every Agent1 call, oldest first. The table on the mock object marks it installed; the one on the
    # connection is what the class-wide removal hook reads, whichever installation is current.
    state: dict[str, dict | list] = {"agents": {}, "next_pair": {}, "behaviour": {}, "pending": {}, "agent_calls": []}
    bluez.pairing = state
    bus.pairing = state
    work = AgentWork()

    def error(name: str, text: str) -> dbus.exceptions.DBusException:
        return dbus.exceptions.DBusException(text, name=name)

    def short_name(error_name: str) -> str:
        return error_name.rsplit(".", 1)[1]

    def log_call(obj: DBusMockObject, wrapper: Callable[..., object], args: tuple[object, ...]) -> None:
        """Log a call as the replaced method did: mock_method writes the log line, call_log and MethodCalled."""

        obj.mock_method(wrapper._dbus_interface, wrapper.__name__, wrapper._dbus_in_signature, *args)

    def set_last_reply(text: str) -> None:
        bluez.UpdateProperties(bluez_mock_iface, {"LastAgentReply": dbus.String(text)})

    def publish_default_agent() -> None:
        """The default agent as the manager has it now, for the dev panel's incoming rows; the template moves it on every manager call."""

        bluez.UpdateProperties(bluez_mock_iface, {"DefaultAgent": dbus.String(bluez.default_agent or "")})

    def record_agent_call(method: str, sender: str, args: list[object]) -> None:
        device = str(args[0]) if args and isinstance(args[0], dbus.ObjectPath) else ""
        state["agent_calls"].append(f"{method} {sender} {device}".rstrip())
        bluez.UpdateProperties(bluez_mock_iface, {"AgentCalls": dbus.Array(state["agent_calls"], signature="s")})

    def default_agent() -> tuple[str, str]:
        for sender, path in state["agents"].items():
            if path == bluez.default_agent:
                return sender, path

        raise error("org.bluez.Error.AgentNotAvailable", "No default agent is registered from a known connection")

    def own_agent(sender: str | None) -> tuple[str, str] | None:
        """The agent the caller registered, or None."""

        path = state["agents"].get(sender)

        return None if path is None else (sender, path)

    def agent_for(sender: str | None) -> tuple[str, str]:
        """The caller's own agent when it has one, else the default agent, as agent_get() picks it."""

        return own_agent(sender) or default_agent()

    def call_agent(
        target: tuple[str, str],
        method: str,
        signature: str,
        args: list[object],
        on_done: Callable[[str | None, tuple[object, ...]], None],
    ) -> None:
        """Call the agent without blocking the mock's loop; record the call in AgentCalls and the answer in LastAgentReply.

        on_done gets the error name (None for a reply) and the reply's values (empty for an error).
        """

        sender, path = target
        record_agent_call(method, sender, args)

        def replied(*values: object) -> None:
            set_last_reply(method + ":" + (str(values[0]) if values else "ok"))
            on_done(None, values)

        def failed(exception: dbus.exceptions.DBusException) -> None:
            set_last_reply(method + ":" + exception.get_dbus_name())
            on_done(exception.get_dbus_name(), ())

        bus.call_async(
            sender, path, agent_iface, method, signature, args, replied, failed, timeout=agent_call_timeout_s
        )

    def replace_method(obj: DBusMockObject, iface: str, name: str, wrapper: Callable[..., object]) -> None:
        """Swap a mocked method for a real dbus-python handler; dbusmock dispatches through this table."""

        wrapper.__name__ = name
        obj.methods[iface][name] = (wrapper._dbus_in_signature, wrapper._dbus_out_signature, None, wrapper)

    def drop_agent_work(target: tuple[str, str]) -> None:
        """End what the agent still holds, as bluetoothd does: its prompts are forgotten, its held Pairs fail."""

        work.cancelled(target)

        for device_path, held in list(state["pending"].items()):
            if held["target"] == target:
                del state["pending"][device_path]
                held["fail"](error("org.bluez.Error.AuthenticationFailed", "Authentication Failed"))

    def forget_agent(sender: str, path: str) -> None:
        """Drop an agent the way bluetoothd does when it is destroyed or its connection goes."""

        state["agents"].pop(sender, None)
        if path in bluez.agent_paths:
            unregister_template(bluez, path)
            publish_default_agent()

        drop_agent_work((sender, path))

    # -- AgentManager1, remembering who registered -----------------------------------------

    register_template = bluez.methods[agent_manager_iface]["RegisterAgent"][2]
    unregister_template = bluez.methods[agent_manager_iface]["UnregisterAgent"][2]
    request_default_template = bluez.methods[agent_manager_iface]["RequestDefaultAgent"][2]

    @dbus.service.method(agent_manager_iface, in_signature="os", out_signature="", sender_keyword="sender")
    def register_agent(manager: DBusMockObject, agent_path: str, capability: str, sender: str | None = None) -> None:
        log_call(manager, register_agent, (agent_path, capability))
        register_template(manager, agent_path, capability)
        state["agents"][sender] = str(agent_path)
        publish_default_agent()

    @dbus.service.method(agent_manager_iface, in_signature="o", out_signature="", sender_keyword="sender")
    def unregister_agent(manager: DBusMockObject, agent_path: str, sender: str | None = None) -> None:
        log_call(manager, unregister_agent, (agent_path,))
        unregister_template(manager, agent_path)
        state["agents"].pop(sender, None)
        drop_agent_work((sender, str(agent_path)))
        publish_default_agent()

    @dbus.service.method(agent_manager_iface, in_signature="o", out_signature="")
    def request_default_agent(manager: DBusMockObject, agent_path: str) -> None:
        log_call(manager, request_default_agent, (agent_path,))
        request_default_template(manager, agent_path)
        publish_default_agent()

    def on_name_owner_changed(name: str, _old_owner: str, new_owner: str) -> None:
        bus.pairing_owner_changes = getattr(bus, "pairing_owner_changes", 0) + 1
        bluez.UpdateProperties(bluez_mock_iface, {"OwnerChangesSeen": dbus.UInt32(bus.pairing_owner_changes)})
        if new_owner == "" and name in state["agents"]:
            forget_agent(name, state["agents"][name])

    replace_method(bluez, agent_manager_iface, "RegisterAgent", register_agent)
    replace_method(bluez, agent_manager_iface, "UnregisterAgent", unregister_agent)
    replace_method(bluez, agent_manager_iface, "RequestDefaultAgent", request_default_agent)

    # The receiver lives on the connection, which outlives a Reset; an earlier installation's goes before this one's,
    # so every bus event reaches one receiver and the count on the connection says how many handled it.
    stale_watch = getattr(bus, "pairing_owner_watch", None)
    if stale_watch is not None:
        stale_watch.remove()
    bus.pairing_owner_watch = bus.add_signal_receiver(
        on_name_owner_changed,
        signal_name="NameOwnerChanged",
        dbus_interface="org.freedesktop.DBus",
        path="/org/freedesktop/DBus",
    )
    bus.pairing_owner_changes = 0

    # -- Device1.Pair that waits on the agent, and CancelPairing that withdraws it ------------

    def keeping_services(device: DBusMockObject, pair_it: Callable[[], None]) -> None:
        """Pair as the template does, but keep the services the device already listed.

        bluetoothd adds what it discovers to the UUIDs a device reported; the template's PairDevice replaces them
        with a phone's nine. A device added with its own services keeps exactly those; one added with none gets
        the template's.
        """

        own = [str(uuid) for uuid in device.props[device_iface]["UUIDs"]]
        pair_it()
        if own:
            device.UpdateProperties(device_iface, {"UUIDs": dbus.Array(own, signature="s")})

    def complete_as_template(device: DBusMockObject, ok: Callable[[], None], fail: Callable[[Exception], None]) -> None:
        """Finish a Pair the way the template's own Pair does, answering the held call."""

        try:
            keeping_services(device, lambda: device.pairing_template(device))
        except dbus.exceptions.DBusException as exception:
            fail(exception)
            return

        ok()

    def complete_pair(device: DBusMockObject, held: dict) -> None:
        """End a held Pair as paired; one whose device MarkPaired already marked skips the template's already-paired check."""

        if not held["marked"]:
            complete_as_template(device, held["ok"], held["fail"])
            return

        adapter_name = str(device.props[device_iface]["Adapter"]).rsplit("/", 1)[1]
        address = str(device.props[device_iface]["Address"])
        keeping_services(device, lambda: device.PairDevice(adapter_name, address))
        held["ok"]()

    def pair_refusal(device: DBusMockObject, path: str) -> dbus.exceptions.DBusException | None:
        """Why bluetoothd would refuse a Pair before asking anyone, or None."""

        if device.paired:
            return error("org.bluez.Error.AlreadyExists", "Already Exists")
        if path in state["pending"]:
            return error("org.bluez.Error.InProgress", "In Progress")

        return None

    def prompted_pair(
        device: DBusMockObject,
        target: tuple[str, str],
        instruction: tuple,
        finish_ok: Callable[[], None],
        finish_fail: Callable[[Exception], None],
    ) -> None:
        """Hold the Pair, ask the agent the prompt, and end the Pair as the agent answered.

        The held entry carries a token of its own; the answer acts only while that entry is still the one at
        the path, so a late answer to an earlier Pair never ends a later one on the same device. A reply other
        than the instruction's expected value fails the Pair as a wrong code does in BlueZ. A display the agent
        showed leaves the Pair waiting, for MarkPaired and FinishPair to end as the other side would.
        """

        path = device.path
        token = object()
        display = instruction[1].startswith("Display")

        def answered(error_name: str | None, values: tuple[object, ...]) -> None:
            if shown is not None and (error_name is not None or not display):
                work.ended(target, path, shown)
            held = state["pending"].get(path)
            if held is None or held["token"] is not token:
                return

            if error_name is None and display:
                return

            del state["pending"][path]
            if error_name is not None:
                failure = pair_failures.get(error_name, "org.bluez.Error.AuthenticationFailed")
                held["fail"](error(failure, short_name(failure)))
                return

            if expected is not None and (not values or str(values[0]) != expected):
                held["fail"](error("org.bluez.Error.AuthenticationFailed", "Authentication Failed"))
                return

            complete_pair(device, held)

        _kind, method, signature, args, expected = instruction
        shown = work.sent(target, path, display)
        state["pending"][path] = {
            "token": token,
            "ok": finish_ok,
            "fail": finish_fail,
            "target": target,
            "marked": False,
        }
        call_agent(target, method, signature, [dbus.ObjectPath(path), *args], answered)

    @dbus.service.method(
        device_iface, in_signature="", out_signature="", sender_keyword="sender", async_callbacks=("ok", "fail")
    )
    def pair(
        device: DBusMockObject,
        ok: Callable[[], None],
        fail: Callable[[Exception], None],
        sender: str | None = None,
    ) -> None:
        log_call(device, pair, ())
        path = device.path
        caller = own_agent(sender)

        # However the Pair ends, the helper that called it closes the display it showed for the device.
        def finish_ok() -> None:
            ok()
            if caller is not None:
                work.display_closed(caller, path)

        def finish_fail(exception: Exception) -> None:
            fail(exception)
            if caller is not None:
                work.display_closed(caller, path)

        refusal = pair_refusal(device, path)
        if refusal is not None:
            finish_fail(refusal)
            return

        instruction = state["next_pair"].pop(path, None) or state["behaviour"].get(path)
        if instruction is None:
            complete_as_template(device, finish_ok, finish_fail)
            return

        if instruction[0] == "fail":
            finish_fail(error(instruction[1], short_name(instruction[1])))
            return

        try:
            target = agent_for(sender)
        except dbus.exceptions.DBusException as exception:
            finish_fail(exception)
            return

        prompted_pair(device, target, instruction, finish_ok, finish_fail)

    @dbus.service.method(device_iface, in_signature="", out_signature="")
    def cancel_pairing(device: DBusMockObject) -> None:
        log_call(device, cancel_pairing, ())

        held = state["pending"].pop(device.path, None)
        if held is None:
            raise error("org.bluez.Error.DoesNotExist", "Does Not Exist")

        call_agent(held["target"], "Cancel", "", [], lambda _name, _values: None)
        work.cancelled(held["target"])
        held["fail"](error("org.bluez.Error.AuthenticationCanceled", "Authentication Canceled"))

    def hook_device(device: DBusMockObject) -> None:
        device.pairing_template = device.methods[device_iface]["Pair"][2]
        replace_method(device, device_iface, "Pair", pair)
        replace_method(device, device_iface, "CancelPairing", cancel_pairing)

    root = objects["/"]
    # A template method is dispatched straight to its handler (the tuple's last element), not through mock_method.
    add_device_template = root.methods[bluez_mock_iface]["AddDevice"][3]

    @dbus.service.method(bluez_mock_iface, in_signature="sss", out_signature="s")
    def add_device(root_obj: DBusMockObject, adapter_name: str, address: str, alias: str) -> str:
        path = add_device_template(root_obj, adapter_name, address, alias)
        hook_device(objects[path])
        return path

    replace_method(root, bluez_mock_iface, "AddDevice", add_device)
    for obj in list(objects.values()):
        if device_iface in obj.props:
            hook_device(obj)

    # -- the device object's removal forgets everything about it ------------------------------

    def forget_device(path: str) -> None:
        """What bluetoothd drops with the device: its armed and stored instructions, and the Pair held on it."""

        state["next_pair"].pop(path, None)
        state["behaviour"].pop(path, None)
        held = state["pending"].pop(path, None)
        if held is None:
            return

        call_agent(held["target"], "Cancel", "", [], lambda _name, _values: None)
        work.cancelled(held["target"])
        held["fail"](error("org.bluez.Error.DoesNotExist", "Device removed during pairing"))

    state["forget_device"] = forget_device

    # Every removal, from RemoveDevice to RemoveAdapterWithDevices and ExpireDevice, goes through RemoveObject on
    # some mock object. The hook is on the class, once, and reads the current installation off the connection.
    # dbus-python finds a method by the class attribute and its _dbus_* marks, so the wrapper carries the original's.
    mock_class = type(bluez)
    if getattr(mock_class, "pairing_remove_object", None) is None:
        remove_object_template = mock_class.RemoveObject

        def remove_object(obj: DBusMockObject, path: str) -> None:
            current = getattr(obj.connection, "pairing", None)
            if current is not None:
                current["forget_device"](str(path))

            remove_object_template(obj, path)

        remove_object.__name__ = remove_object_template.__name__
        for name in dir(remove_object_template):
            if name.startswith("_dbus_"):
                setattr(remove_object, name, getattr(remove_object_template, name))
        mock_class.RemoveObject = remove_object
        mock_class.pairing_remove_object = remove_object_template

    # -- the test-only surface on /org/bluez -------------------------------------------------

    def device_path_of(device_path: str) -> str:
        obj = objects.get(str(device_path))
        if obj is None or device_iface not in obj.props:
            raise error(bluez_mock_iface + ".NoSuchDevice", f"No device at {device_path}")

        return obj.path

    def arm_next_pair(_manager: DBusMockObject, device_path: str, prompt: str, value: str) -> None:
        extra = prompt_extra_signatures.get(prompt)
        if extra is None:
            raise error(
                bluez_mock_iface + ".InvalidArguments",
                "prompt must be one of " + ", ".join(sorted(prompt_extra_signatures)),
            )

        args: list[object] = []
        if prompt == "RequestConfirmation":
            args = [dbus.UInt32(int(value))]
        if prompt in ("AuthorizeService", "DisplayPinCode"):
            args = [dbus.String(value)]
        if prompt == "DisplayPasskey":
            args = [dbus.UInt32(int(value)), dbus.UInt16(0)]

        # an empty value leaves the PIN unchecked, as a PIN prompt armed before this fake held one did
        expected = str(value) if prompt == "RequestPinCode" and str(value) else None
        state["next_pair"][device_path_of(device_path)] = ("prompt", prompt, "o" + extra, args, expected)

    def waiting_pair(device_path: str) -> tuple[str, dict]:
        path = device_path_of(device_path)
        held = state["pending"].get(path)
        if held is None:
            raise error(bluez_mock_iface + ".InvalidArguments", f"No Pair waits on {path}")

        return path, held

    def mark_paired(_manager: DBusMockObject, device_path: str) -> None:
        """The bond is stored while the Pair still runs: Paired and Bonded turn true; the Pair remembers it was marked."""

        path, held = waiting_pair(device_path)
        held["marked"] = True
        objects[path].UpdateProperties(device_iface, {"Paired": dbus.Boolean(True), "Bonded": dbus.Boolean(True)})

    def finish_pair(_manager: DBusMockObject, device_path: str) -> None:
        path, held = waiting_pair(device_path)
        del state["pending"][path]
        complete_pair(objects[path], held)

    def fail_next_pair(_manager: DBusMockObject, device_path: str, error_name: str) -> None:
        state["next_pair"][device_path_of(device_path)] = ("fail", str(error_name))

    def set_pairing_behaviour(_manager: DBusMockObject, device_path: str, kind: str) -> None:
        if kind not in behaviour_instructions:
            raise error(
                bluez_mock_iface + ".InvalidArguments",
                "kind must be one of " + ", ".join(sorted(behaviour_instructions)),
            )

        state["behaviour"][device_path_of(device_path)] = behaviour_instructions[kind]

    def simulate(method: str, signature: str, to_args: Callable[..., list[object]]) -> Callable[..., None]:
        """A Simulate* method: the default agent gets the prompt; a display stays on record until Cancel."""

        display = method.startswith("Display")

        def run(_manager: DBusMockObject, device_path: str, *args: object) -> None:
            path = str(device_path)
            target = default_agent()
            shown = work.sent(target, path, display)

            def done(error_name: str | None, _values: tuple[object, ...]) -> None:
                if shown is not None and (error_name is not None or not display):
                    work.ended(target, path, shown)

            call_agent(target, method, signature, [dbus.ObjectPath(path), *to_args(*args)], done)

        return run

    def simulate_cancel(_manager: DBusMockObject, device_path: str) -> None:
        """Agent1.Cancel, once, to the agent showing something about the device, else to the default agent."""

        path = str(device_path)
        held = state["pending"].get(path)
        target = held["target"] if held is not None else work.holder(path)
        if target is None:
            target = default_agent()

        call_agent(target, "Cancel", "", [], lambda _name, _values: None)
        work.cancelled(target)

    def simulate_release(_manager: DBusMockObject) -> None:
        sender, path = default_agent()
        call_agent((sender, path), "Release", "", [], lambda _name, _values: None)
        forget_agent(sender, path)

    def passkey(value: int) -> dbus.UInt32:
        return dbus.UInt32(int(value))

    bluez.AddProperties(
        bluez_mock_iface,
        {
            "LastAgentReply": dbus.String(""),
            "DefaultAgent": dbus.String(""),
            "AgentCalls": dbus.Array([], signature="s"),
            "OwnerChangesSeen": dbus.UInt32(0),
        },
    )
    bluez.AddMethods(
        bluez_mock_iface,
        [
            ("ArmNextPair", "sss", "", arm_next_pair),
            ("MarkPaired", "s", "", mark_paired),
            ("FinishPair", "s", "", finish_pair),
            ("FailNextPair", "ss", "", fail_next_pair),
            ("SetPairingBehaviour", "os", "", set_pairing_behaviour),
            ("SimulateRequestPinCode", "s", "", simulate("RequestPinCode", "o", list)),
            ("SimulateDisplayPinCode", "ss", "", simulate("DisplayPinCode", "os", lambda pin: [dbus.String(pin)])),
            ("SimulateRequestPasskey", "s", "", simulate("RequestPasskey", "o", list)),
            (
                "SimulateDisplayPasskey",
                "suq",
                "",
                simulate("DisplayPasskey", "ouq", lambda key, entered: [passkey(key), dbus.UInt16(int(entered))]),
            ),
            (
                "SimulateRequestConfirmation",
                "su",
                "",
                simulate("RequestConfirmation", "ou", lambda key: [passkey(key)]),
            ),
            ("SimulateRequestAuthorization", "s", "", simulate("RequestAuthorization", "o", list)),
            (
                "SimulateAuthorizeService",
                "ss",
                "",
                simulate("AuthorizeService", "os", lambda uuid: [dbus.String(uuid)]),
            ),
            ("SimulateCancel", "s", "", simulate_cancel),
            ("SimulateRelease", "", "", simulate_release),
        ],
    )


def main() -> int:
    """Ship install() into the running mock and run it there once."""

    bus = dbus.SystemBus()
    manager = bus.get_object(BLUEZ, MANAGER_PATH)
    # The future import keeps the shipped annotations unevaluated, as in this file; the mock's globals lack their names.
    code = "from __future__ import annotations\n" + inspect.getsource(install) + "\ninstall(self, objects)\n"

    dbus.Interface(manager, MOCK_IFACE).AddMethod(BLUEZ_MOCK_IFACE, "InstallPairingHooks", "", "", code)
    dbus.Interface(manager, BLUEZ_MOCK_IFACE).InstallPairingHooks()

    return 0


if __name__ == "__main__":
    sys.exit(main())
