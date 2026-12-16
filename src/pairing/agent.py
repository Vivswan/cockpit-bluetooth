#!/usr/bin/python3
# cockpit-bluetooth-agent
"""BlueZ pairing agent for the Cockpit Bluetooth page.

Cockpit's bridge cannot export D-Bus objects, so the page spawns this helper, one per session,
and talks JSON lines with it over stdin and stdout. The helper is the org.bluez.Agent1 that
bluetoothd calls back, and it calls Device1.Pair itself so bluetoothd routes the prompts here.

The agent is registered with bluetoothd only while the page needs it: during a Pair of ours, and
while the page holds the opt-in (set-default on) that makes this session the default agent. When
neither remains, the agent unregisters, so an idle page never takes the prompts meant for the
computer's own agent. While it is registered for a Pair of ours and no other agent exists,
bluetoothd treats it as default anyway: incoming requests can reach the page during that Pair.

The lines, both ways (src/pairing/protocol.ts holds the schemas):

    page -> helper                 helper -> page
    hello {id, capability?}        ready {id, agent_path, unique_name, bluez_owner}: at hello, and again
                                     whenever bluetoothd's owner returns; bluez_owner null = unavailable
    pair {id, device}              paired {id, device} once Device1.Paired or Bonded turns true, then result
                                     or error {id}
    cancel {id, device}            result or error {id}; refused once the device is paired
    set-default {id, on}           result or error {id} when the standing changed: on, once the agent is the
                                     default agent; off, once it is unregistered, which waits for a Pair of
                                     ours to end (the agent stays default until then)
    reply {req, ...}               request {req, kind, device, incoming, ...}, request-cancelled {req}
    shutdown                       released (bluetoothd dropped the agent), bluez {owner}, log {level, text}

Lifecycle below is the registration and pairing state machine, pure: events in, effects out, no bus
inside, so test/unit/pairing/test_lifecycle.py drives it against a model. Agent runs the effects on
the bus and keeps the prompts bluetoothd has open.
"""

# The target machine may run Python 3.9 (RHEL 9), so import-time expressions must work there.
from __future__ import annotations

import json
import os
import signal
import sys
from collections.abc import Callable
from dataclasses import dataclass

import gi

gi.require_version("Gio", "2.0")
gi.require_version("GLib", "2.0")
from gi.repository import Gio, GLib

BLUEZ = "org.bluez"
AGENT_MANAGER_PATH = "/org/bluez"
AGENT_MANAGER_IFACE = "org.bluez.AgentManager1"
AGENT_IFACE = "org.bluez.Agent1"
DEVICE_IFACE = "org.bluez.Device1"
PROPERTIES_IFACE = "org.freedesktop.DBus.Properties"
DBUS_IFACE = "org.freedesktop.DBus"
DBUS_PATH = "/org/freedesktop/DBus"
AGENT_PATH = f"/org/cockpit/bluetooth/agent{os.getpid()}"
DEFAULT_CAPABILITY = "KeyboardDisplay"

ERROR_REJECTED = "org.bluez.Error.Rejected"
ERROR_CANCELED = "org.bluez.Error.Canceled"
ERROR_AUTHENTICATION_CANCELED = "org.bluez.Error.AuthenticationCanceled"
ERROR_ALREADY_EXISTS = "org.bluez.Error.AlreadyExists"
ERROR_DOES_NOT_EXIST = "org.bluez.Error.DoesNotExist"
ERROR_IN_PROGRESS = "org.bluez.Error.InProgress"
ERROR_NOT_READY = "org.bluez.Error.NotReady"
ERROR_ACCESS_DENIED = "org.freedesktop.DBus.Error.AccessDenied"
ERROR_FAILED = "org.freedesktop.DBus.Error.Failed"
ERROR_NAME_HAS_NO_OWNER = "org.freedesktop.DBus.Error.NameHasNoOwner"

# bluetoothd cancels an unanswered request after 60 s (REQUEST_TIMEOUT in agent.c).
# Answering 5 s earlier lets the page learn why the prompt closed.
REQUEST_DEADLINE_MS = 55_000
# A pairing waits on humans at both ends; the kernel's own bonding timeouts are shorter.
PAIR_TIMEOUT_MS = 180_000
CALL_TIMEOUT_MS = 25_000
EXIT_CALL_TIMEOUT_MS = 2_000
MAX_PASSKEY = 999_999
MAX_PIN_LENGTH = 16

AGENT_XML = """
<node>
  <interface name="org.bluez.Agent1">
    <method name="Release"/>
    <method name="RequestPinCode">
      <arg type="o" name="device" direction="in"/>
      <arg type="s" name="pincode" direction="out"/>
    </method>
    <method name="DisplayPinCode">
      <arg type="o" name="device" direction="in"/>
      <arg type="s" name="pincode" direction="in"/>
    </method>
    <method name="RequestPasskey">
      <arg type="o" name="device" direction="in"/>
      <arg type="u" name="passkey" direction="out"/>
    </method>
    <method name="DisplayPasskey">
      <arg type="o" name="device" direction="in"/>
      <arg type="u" name="passkey" direction="in"/>
      <arg type="q" name="entered" direction="in"/>
    </method>
    <method name="RequestConfirmation">
      <arg type="o" name="device" direction="in"/>
      <arg type="u" name="passkey" direction="in"/>
    </method>
    <method name="RequestAuthorization">
      <arg type="o" name="device" direction="in"/>
    </method>
    <method name="AuthorizeService">
      <arg type="o" name="device" direction="in"/>
      <arg type="s" name="uuid" direction="in"/>
    </method>
    <method name="Cancel"/>
  </interface>
</node>
"""

# Agent1 method -> (request kind on the wire, the reply's D-Bus signature).
ANSWERABLE_KINDS = {
    "RequestPinCode": ("request-pin", "(s)"),
    "RequestPasskey": ("request-passkey", "(u)"),
    "RequestConfirmation": ("confirm", "()"),
    "RequestAuthorization": ("authorize", "()"),
    "AuthorizeService": ("authorize-service", "()"),
}
# Display calls get their empty reply at once; bluetoothd does not wait on them.
DISPLAY_KINDS = {
    "DisplayPinCode": "display-pin",
    "DisplayPasskey": "display-passkey",
}

CallError = tuple[str, str]
CallCallback = Callable[["CallError | None"], None]


@dataclass
class HeldRequest:
    """An Agent1 call waiting for the page's answer, with the deadline that answers it first."""

    req: str
    device: str
    kind: str
    reply_signature: str
    invocation: Gio.DBusMethodInvocation
    deadline_source: int


@dataclass
class DisplayRequest:
    """A display call already answered on the bus, kept so Cancel can close the page's prompt."""

    req: str
    device: str
    kind: str


@dataclass
class PairCall:
    """One Device1.Pair the page asked for.

    Attributes:
        id: the page's message id; result or error carries it.
        device: the device's object path.
        owner: the bluetoothd the Pair went to; None while it waits for the agent to be registered.
        bonded: Device1.Paired or Bonded turned true, so a CancelPairing now would erase the fresh bond.
        canceled_by: the page cancel whose CancelPairing is out for it, so a second one never goes out meanwhile.
    """

    id: str
    device: str
    owner: str | None = None
    bonded: bool = False
    canceled_by: str | None = None


@dataclass
class Registering:
    """One AgentManager1 call in flight toward the registration the page needs.

    Attributes:
        owner: the org.bluez owner the call went to.
        method: RegisterAgent, or RequestDefaultAgent once registered.
        registered: RegisterAgent already landed, so bluetoothd knows the agent.
        serves: the set-default message id the call was made for, None when it was made for a Pair or nothing
            was pending; a failure of the call fails only the opt-in it served.
    """

    owner: str
    method: str
    registered: bool = False
    serves: str | None = None


@dataclass
class Registered:
    """The agent is known to the bluetoothd at `owner` under AGENT_PATH, as its default agent or not."""

    owner: str
    default: bool


@dataclass
class Unregistering:
    """UnregisterAgent in flight; `default` is what the agent still is should the call fail."""

    owner: str
    default: bool


@dataclass
class ManagerCall:
    """Effect: call an AgentManager1 method; the reply belongs to the registration state it was made for."""

    method: str
    owner: str
    registration: Registering | Unregistering


@dataclass
class PairStart:
    """Effect: call Device1.Pair for the page's Pair."""

    call: PairCall


@dataclass
class CancelCall:
    """Effect: call Device1.CancelPairing for the page's cancel of the Pair ("" at shutdown)."""

    call: PairCall
    cancel_id: str


@dataclass
class Line:
    """Effect: one line to the page."""

    message: dict


@dataclass
class Ready:
    """Effect: tell the page the helper is ready; the bus side fills in the names."""


@dataclass
class RegistrationEnded:
    """Effect: the agent is no longer registered, so every prompt bluetoothd still had open is over."""


def remote_error(error: GLib.Error) -> CallError:
    """Split a D-Bus call failure into the remote error name and its bare message.

    Args:
        error: the GLib.Error a call_finish raised.

    Returns:
        The error name (org.freedesktop.DBus.Error.Failed for a local failure) and the message
        without the "GDBus.Error:<name>: " prefix GDBus puts on remote errors.
    """

    name = Gio.DBusError.get_remote_error(error)
    if name is None:
        return ERROR_FAILED, error.message

    return name, error.message.removeprefix(f"GDBus.Error:{name}: ")


def pin_from_reply(message: dict) -> str | None:
    """Return the PIN a request-pin reply carries, or None unless it is 1 to 16 ASCII alphanumerics."""

    pin = message.get("pin")
    if not isinstance(pin, str) or not pin.isalnum() or not pin.isascii():
        return None
    if len(pin) > MAX_PIN_LENGTH:
        return None

    return pin


def passkey_from_reply(message: dict) -> int | None:
    """Return the passkey a request-passkey reply carries, or None unless it is an int from 0 to 999999."""

    passkey = message.get("passkey")
    if isinstance(passkey, bool) or not isinstance(passkey, int):
        return None
    if passkey < 0 or passkey > MAX_PASSKEY:
        return None

    return passkey


def code_answer(request: HeldRequest, message: dict) -> GLib.Variant | None:
    """The PIN or passkey a page reply carries, boxed for the Agent1 return, or None when it is malformed."""

    value = pin_from_reply(message) if request.kind == "request-pin" else passkey_from_reply(message)

    return None if value is None else GLib.Variant(request.reply_signature, [value])


def result_line(message_id: str) -> Line:
    return Line({"type": "result", "id": message_id})


def error_line(message_id: str, name: str, text: str) -> Line:
    return Line({"type": "error", "id": message_id, "name": name, "message": text})


def outcome_line(message_id: str, error: CallError | None) -> Line:
    return result_line(message_id) if error is None else error_line(message_id, *error)


class Lifecycle:
    """The registration and pairing lifecycle, pure: each event returns the effects it causes.

    `reconcile` compares what the page needs (`default_wanted`, `pairs`) with `registration` and makes one
    AgentManager1 call at a time until they agree, re-reading the owner before each call; a reply to a call made
    for a registration state that is no longer current changes nothing. Once they agree, the Pairs that waited
    go out, and an owed ready is sent.

    Attributes:
        owner: the unique name owning org.bluez, None while bluetoothd is away.
        registration: None while the agent is unknown to bluetoothd; else what is in flight or registered.
        default_wanted: the page holds, or asked for, the opt-in that makes this session the default agent.
        change: the set-default still owed an answer, as (message id, on), None when none is.
        pairs: the page's Pair calls, by device path, waiting or in flight.
        blocked: the AgentManager1 method whose last call failed; it is not tried again until the demand changes.
        released: bluetoothd released the agent while a call was in flight; the call's reply ends the registration.
        ready_owed: bluetoothd's owner returned; ready follows once the registration settles.
        stopping: shutdown began; nothing more goes out.
    """

    def __init__(self, owner: str | None) -> None:
        self.owner = owner
        self.registration: Registering | Registered | Unregistering | None = None
        self.default_wanted = False
        self.change: tuple[str, bool] | None = None
        self.pairs: dict[str, PairCall] = {}
        self.blocked: str | None = None
        self.released = False
        self.ready_owed = False
        self.stopping = False

    # -- what the page asks ----------------------------------------------------------------

    def is_default(self) -> bool:
        return isinstance(self.registration, Registered) and self.registration.default

    def want_default(self, message_id: str, on: bool) -> list[object]:
        """set-default: the answer comes when the standing changed, or at once when it already is as asked."""

        if self.change is not None:
            text = "A change to who answers pairing requests is in progress"
            return [error_line(message_id, ERROR_IN_PROGRESS, text)]

        if on == self.default_wanted:
            return [result_line(message_id)]

        if on and self.owner is None:
            return [error_line(message_id, ERROR_NAME_HAS_NO_OWNER, "bluetoothd is not running")]

        self.default_wanted = on
        self.blocked = None
        if not on and self.registration is None:
            return [result_line(message_id)]

        self.change = (message_id, on)
        return self.reconcile()

    def pair(self, message_id: str, device: str) -> list[object]:
        if self.owner is None:
            return [error_line(message_id, ERROR_NAME_HAS_NO_OWNER, "bluetoothd is not running")]

        if device in self.pairs:
            return [error_line(message_id, ERROR_IN_PROGRESS, "Pairing with this device is already in progress")]

        self.pairs[device] = PairCall(message_id, device)
        self.blocked = None
        return self.reconcile()

    def cancel(self, message_id: str, device: str) -> list[object]:
        """CancelPairing goes out only while our own Pair runs at bluetoothd, before the bond exists, and once."""

        call = self.pairs.get(device)
        if call is None:
            return [error_line(message_id, ERROR_DOES_NOT_EXIST, "No pairing is in progress for this device")]

        if call.bonded:
            text = "The device is already paired; the pairing is finishing"
            return [error_line(message_id, ERROR_ALREADY_EXISTS, text)]

        if call.canceled_by is not None:
            return [error_line(message_id, ERROR_IN_PROGRESS, "Cancellation is already in progress")]

        if call.owner is None:
            del self.pairs[device]
            self.blocked = None
            return [
                error_line(call.id, ERROR_AUTHENTICATION_CANCELED, "Pairing was cancelled before it started"),
                result_line(message_id),
                *self.reconcile(),
            ]

        call.canceled_by = message_id
        return [CancelCall(call, message_id)]

    # -- what the bus answers --------------------------------------------------------------

    def manager_reply(self, made: ManagerCall, error: CallError | None) -> list[object]:
        if self.registration is not made.registration:
            return []

        if self.released:
            # Whatever the call did, bluetoothd has since dropped the agent: the registration is over.
            self.released = False
            self.registration = None
            return self.reconcile()

        if self.stopping:
            return self.undo_after_reply(made, error)

        if made.method == "RegisterAgent":
            return self.on_register(made, error)
        if made.method == "RequestDefaultAgent":
            return self.on_request_default(made, error)

        return self.on_unregister(made, error)

    def on_register(self, made: ManagerCall, error: CallError | None) -> list[object]:
        if error is None:
            self.registration = Registered(made.owner, False)
            return self.reconcile()

        # The same call is not repeated for the demand that is left (a Pair already at bluetoothd); a new one retries.
        self.registration = None
        self.blocked = "RegisterAgent"
        waiting = self.waiting_pairs()
        for call in waiting:
            del self.pairs[call.device]
        self.default_wanted = False
        failed = [error_line(call.id, *error) for call in waiting]
        return [*failed, *self.settle_change(on=True, error=error), *self.reconcile()]

    def on_request_default(self, made: ManagerCall, error: CallError | None) -> list[object]:
        if error is None:
            self.registration = Registered(made.owner, True)
            return [*self.settle_change(on=True, error=None), *self.reconcile()]

        # The call failed for the opt-in it was made for; one that arrived later gets a call of its own. With
        # DoesNotExist bluetoothd no longer knows the agent at all, so its prompts are over; else: known, not default.
        serves = made.registration.serves if isinstance(made.registration, Registering) else None
        served = self.change is not None and serves == self.change[0]
        settled = self.settle_change(on=True, error=error) if served else []
        self.default_wanted = self.change is not None
        if error[0] == ERROR_DOES_NOT_EXIST:
            self.registration = None
            return [RegistrationEnded(), *settled, *self.reconcile()]

        self.registration = Registered(made.owner, False)
        return [*settled, *self.reconcile()]

    def on_unregister(self, made: ManagerCall, error: CallError | None) -> list[object]:
        unregistering = made.registration
        if error is None or error[0] == ERROR_DOES_NOT_EXIST:
            self.registration = None
            return [RegistrationEnded(), *self.settle_change(on=False, error=None), *self.reconcile()]

        # The agent is still what it was; the same call is not repeated until something changes. The page's
        # standing follows only when the page asked for this unregistration: its opt-out failed, it reverts.
        was_default = isinstance(unregistering, Unregistering) and unregistering.default
        self.registration = Registered(made.owner, was_default)
        if self.change is not None and not self.change[1]:
            self.default_wanted = was_default
        self.blocked = "UnregisterAgent"
        return [*self.settle_change(on=False, error=error), *self.reconcile()]

    def pair_done(self, call: PairCall, error: CallError | None) -> list[object]:
        if self.pairs.get(call.device) is not call:
            return []

        del self.pairs[call.device]
        self.blocked = None
        return [outcome_line(call.id, error), *self.reconcile()]

    def cancel_done(self, call: PairCall, cancel_id: str, error: CallError | None) -> list[object]:
        """A failed CancelPairing leaves a still running Pair cancellable again; after shutdown nobody listens."""

        if error is not None and self.pairs.get(call.device) is call and call.canceled_by == cancel_id:
            call.canceled_by = None

        return [] if self.stopping else [outcome_line(cancel_id, error)]

    # -- what happens around ---------------------------------------------------------------

    def owner_changed(self, new_owner: str | None) -> list[object]:
        """The org.bluez name changed hands.

        Whatever the old owner held is gone with it: our Pairs, the opt-in the page had, the change in flight. A
        different owner knows nothing of this agent; the same one, back on its connection, still does.
        """

        effects: list[object] = []
        if self.owner is not None:
            gone = list(self.pairs.values())
            self.pairs.clear()
            effects = [error_line(c.id, ERROR_NAME_HAS_NO_OWNER, "bluetoothd went away during pairing") for c in gone]
            self.default_wanted = False
            self.blocked = None
            effects += self.settle_change_by_direction(
                (ERROR_NAME_HAS_NO_OWNER, "bluetoothd went away during the change")
            )

        self.owner = new_owner
        effects.append(Line({"type": "bluez", "owner": new_owner}))
        if new_owner is None:
            return effects

        if self.registration is not None and self.registration.owner != new_owner:
            self.registration = None
            self.released = False
        self.ready_owed = True
        return [*effects, *self.reconcile()]

    def bonded(self, device: str) -> list[object]:
        """Device1.Paired or Bonded turned true for a device we pair: the bond exists, whatever Pair has left to do."""

        call = self.pairs.get(device)
        if call is None or call.owner is None or call.bonded:
            return []

        call.bonded = True
        return [Line({"type": "paired", "id": call.id, "device": device})]

    def release(self) -> list[object]:
        """Release from bluetoothd, as when it stops: the opt-in is over, a Pair of ours may still end.

        An opt-in on its way has failed, an opt-out is done. With a call in flight, its reply ends the
        registration (bluetoothd answers it, with DoesNotExist for what it no longer knows); without one, the
        registration is over at once.
        """

        self.default_wanted = False
        self.blocked = None
        effects = self.settle_change_by_direction((ERROR_NOT_READY, "bluetoothd released the agent"))
        if isinstance(self.registration, (Registering, Unregistering)):
            self.released = True
            return [*effects, Line({"type": "released"})]

        self.registration = None
        return [*effects, Line({"type": "released"}), *self.reconcile()]

    def shutdown(self) -> list[object]:
        """The exit calls: cancel the Pairs that can still be cancelled, undo a registration bluetoothd confirmed.

        A Pair whose device is already paired is left to finish: cancelling it now would erase the bond. A
        RegisterAgent still unanswered, or a registration bluetoothd already released, is left alone:
        bluetoothd drops an agent whose connection closes. A call still in flight is waited for; its reply
        (`manager_reply`) then brings the UnregisterAgent the registration it confirms needs.
        """

        self.stopping = True
        effects: list[object] = [
            CancelCall(call, "")
            for call in self.pairs.values()
            if call.owner is not None and not call.bonded and call.canceled_by is None
        ]
        self.pairs.clear()
        if isinstance(self.registration, (Registering, Unregistering)):
            return effects

        return [*effects, *self.undo_registration()]

    def undo_after_reply(self, made: ManagerCall, error: CallError | None) -> list[object]:
        """The call shutdown waited for answered: what bluetoothd now holds for the agent is undone."""

        if made.method == "UnregisterAgent":
            registered = error is not None and error[0] != ERROR_DOES_NOT_EXIST
        elif made.method == "RegisterAgent":
            registered = error is None
        else:
            registered = error is None or error[0] != ERROR_DOES_NOT_EXIST
        self.registration = Registered(made.owner, False) if registered else None
        return self.undo_registration()

    def undo_registration(self) -> list[object]:
        registration = self.registration
        self.registration = None
        if isinstance(registration, Registered) and not self.released and self.owner is not None:
            unregistering = Unregistering(registration.owner, False)
            return [ManagerCall("UnregisterAgent", registration.owner, unregistering)]

        return []

    # -- the one place that decides the next call -------------------------------------------

    def reconcile(self) -> list[object]:
        owner = self.owner
        registration = self.registration
        if self.stopping or owner is None or isinstance(registration, (Registering, Unregistering)):
            return []

        # An opt-in finds the agent already default (a registration kept through an owner's return): done.
        settled = self.settle_change(on=True, error=None) if self.is_default() else []
        call = self.next_change(owner, registration)
        if call is not None:
            return [*settled, call]

        effects: list[object] = list(settled)
        if registration is not None:
            for waiting in self.waiting_pairs():
                waiting.owner = owner
                effects.append(PairStart(waiting))

        return [*effects, *self.ready_if_owed()]

    def next_change(self, owner: str, registration: Registered | None) -> ManagerCall | None:
        """The one AgentManager1 call that brings the registration closer to what the page needs, or None."""

        wanted = self.default_wanted or bool(self.pairs)
        if registration is None:
            if not wanted or self.blocked == "RegisterAgent":
                return None

            return self.begin(Registering(owner, "RegisterAgent"))

        if not wanted:
            if self.blocked == "UnregisterAgent":
                return None

            unregistering = Unregistering(owner, registration.default)
            self.registration = unregistering
            return ManagerCall("UnregisterAgent", owner, unregistering)

        if self.default_wanted and not registration.default:
            return self.begin(Registering(owner, "RequestDefaultAgent", registered=True))

        return None

    def begin(self, registering: Registering) -> ManagerCall:
        registering.serves = self.change[0] if self.change is not None and self.change[1] else None
        self.registration = registering
        return ManagerCall(registering.method, registering.owner, registering)

    def waiting_pairs(self) -> list[PairCall]:
        return [call for call in self.pairs.values() if call.owner is None]

    def settle_change(self, on: bool, error: CallError | None) -> list[object]:
        """Answer the set-default still owed one, if it asked for `on`: the result, or the error that ended it."""

        if self.change is None or self.change[1] != on:
            return []

        message_id, _on = self.change
        self.change = None
        return [outcome_line(message_id, error)]

    def settle_change_by_direction(self, error: CallError) -> list[object]:
        """The registration ended by itself: an opt-in on its way failed with `error`, an opt-out is done."""

        return [*self.settle_change(on=True, error=error), *self.settle_change(on=False, error=None)]

    def ready_if_owed(self) -> list[object]:
        if not self.ready_owed:
            return []

        self.ready_owed = False
        return [Ready()]


class Agent:
    """The Agent1 object, the page protocol, the lifecycle's effects on the bus, and the prompts bluetoothd has open.

    Attributes:
        bus: the system bus connection the agent is exported on.
        write_line: sends one protocol line to the page.
        deadline_ms: how long a held request waits for the page before the agent cancels it.
        hello_id: the page's hello id, which every ready carries; None until the page says hello.
        capability: the Agent1 capability given to RegisterAgent.
        lifecycle: the registration and pairing state machine.
        pending: the one request per device bluetoothd waits on or has asked to display.
        exit_calls: None while serving; while stopping, the calls still to finish before the loop quits.
        awaited: the registration state whose call shutdown waits for; the wait counts as one exit call, bounded.
        exit_status: what main exits with once the loop ends.
    """

    def __init__(
        self, bus: Gio.DBusConnection, write_line: Callable[[str], None], deadline_ms: int = REQUEST_DEADLINE_MS
    ) -> None:
        self.bus = bus
        self.write_line = write_line
        self.deadline_ms = deadline_ms
        self.hello_id: str | None = None
        self.capability = DEFAULT_CAPABILITY
        self.lifecycle = Lifecycle(None)
        self.pending: dict[str, HeldRequest | DisplayRequest] = {}
        self.exit_calls: int | None = None
        self.awaited: Registering | Unregistering | None = None
        self.exit_status = 0
        self.loop = GLib.MainLoop()
        self.next_req = 0
        self.object_id = 0
        self.subscriptions: list[int] = []

    @property
    def bluez_owner(self) -> str | None:
        return self.lifecycle.owner

    # -- the page side ---------------------------------------------------------------------

    def send(self, message: dict) -> None:
        """Write one JSON line to the page; a closed pipe ends the session like stdin EOF."""

        try:
            self.write_line(json.dumps(message, separators=(",", ":")))
        except OSError:
            self.on_page_gone()

    def on_page_gone(self) -> None:
        """The page's pipe is closed: nothing more is written, and the session ends once the current work is done.

        The failed write may sit halfway through an effect list or a round of prompt cancellations; shutdown runs
        from the main loop once that finished, so no Pair starts after the unregistration and no prompt is
        cancelled twice. A second failed write meanwhile changes nothing.
        """

        if self.write_line is discard_line:
            return

        self.write_line = discard_line
        GLib.idle_add(self.shutdown_once)

    def shutdown_once(self) -> bool:
        self.shutdown()

        return GLib.SOURCE_REMOVE

    def log(self, level: str, text: str) -> None:
        """Log to stderr and mirror the line to the page as a log message."""

        print(f"{level}: {text}", file=sys.stderr, flush=True)
        self.send({"type": "log", "level": level, "text": text})

    def send_error(self, message_id: str, name: str, text: str) -> None:
        self.send(error_line(message_id, name, text).message)

    def handle_line(self, text: str) -> None:
        """Dispatch one line from the page; a line that is not a known message is logged, never fatal."""

        try:
            message = json.loads(text)
        except ValueError:
            self.log("warn", "ignoring a line that is not JSON")
            return

        if not isinstance(message, dict) or not isinstance(message.get("type"), str):
            self.log("warn", "ignoring a message without a type")
            return

        handlers = {
            "hello": self.on_hello,
            "pair": self.on_pair,
            "cancel": self.on_cancel,
            "reply": self.on_reply,
            "set-default": self.on_set_default,
            "shutdown": lambda _message: self.shutdown(),
        }
        handler = handlers.get(message["type"])
        if handler is None:
            self.log("warn", f"ignoring a message of unknown type {message['type']!r}")
            return

        handler(message)

    def on_hello(self, message: dict) -> None:
        message_id = str(message.get("id", ""))

        if self.hello_id is not None:
            self.send_error(message_id, ERROR_ALREADY_EXISTS, "The page has already said hello")
            return

        self.hello_id = message_id
        self.capability = str(message.get("capability") or DEFAULT_CAPABILITY)
        self.lifecycle.ready_owed = False
        self.send_ready()

    def on_pair(self, message: dict) -> None:
        self.run(self.lifecycle.pair(str(message.get("id", "")), str(message.get("device", ""))))

    def on_cancel(self, message: dict) -> None:
        self.run(self.lifecycle.cancel(str(message.get("id", "")), str(message.get("device", ""))))

    def on_set_default(self, message: dict) -> None:
        message_id = str(message.get("id", ""))
        on = bool(message.get("on", False))

        # Off ends the prompts of incoming requests; the prompts of our own Pairs stay, those Pairs go on.
        if not on and self.lifecycle.default_wanted and self.lifecycle.change is None:
            self.cancel_pending_except_ours("The agent stopped answering here")

        self.run(self.lifecycle.want_default(message_id, on))

    def on_reply(self, message: dict) -> None:
        req = str(message.get("req", ""))
        request = self.pending_by_req(req)

        if request is None:
            self.log("info", f"ignoring a reply to request {req}, which is no longer pending")
            return

        if isinstance(request, DisplayRequest):
            del self.pending[request.device]
            return

        answer = self.answer_for(request, message)
        if answer is None:
            self.log("warn", f"ignoring a malformed reply to request {req}")
            return

        self.finish_held(request)
        if isinstance(answer, str):
            request.invocation.return_dbus_error(answer, "The user answered the prompt")
            return

        request.invocation.return_value(answer)

    def answer_for(self, request: HeldRequest, message: dict) -> GLib.Variant | str | None:
        """Turn a page reply into the Agent1 return value, an error name to return, or None when malformed."""

        if message.get("ok") is False:
            return ERROR_CANCELED if message.get("reason") == "canceled" else ERROR_REJECTED

        if request.kind in ("request-pin", "request-passkey"):
            return code_answer(request, message)

        return GLib.Variant("()", []) if message.get("ok") is True else None

    def send_ready(self) -> None:
        if self.hello_id is None:
            return

        self.send(
            {
                "type": "ready",
                "id": self.hello_id,
                "agent_path": AGENT_PATH,
                "unique_name": self.bus.get_unique_name(),
                "bluez_owner": self.bluez_owner,
            }
        )

    # -- the lifecycle's effects on the bus ------------------------------------------------

    def run(self, effects: list[object]) -> None:
        for effect in effects:
            if isinstance(effect, Line):
                self.send(effect.message)
            elif isinstance(effect, Ready):
                self.send_ready()
            elif isinstance(effect, RegistrationEnded):
                self.cancel_all_pending("the agent is no longer registered")
            elif isinstance(effect, ManagerCall):
                self.call_manager(effect, lambda error, made=effect: self.on_manager_reply(made, error))
            elif isinstance(effect, PairStart):
                self.start_pair(effect.call)
            elif isinstance(effect, CancelCall):
                self.cancel_pair(effect.call, effect.cancel_id)

    def on_manager_reply(self, made: ManagerCall, error: CallError | None) -> None:
        """A manager call answered; while stopping, its effects are exit calls and the wait for it is over."""

        effects = self.lifecycle.manager_reply(made, error)
        if self.exit_calls is None:
            self.run(effects)
            return

        for effect in effects:
            if isinstance(effect, ManagerCall):
                self.call_at_exit(
                    effect.owner,
                    AGENT_MANAGER_PATH,
                    AGENT_MANAGER_IFACE,
                    effect.method,
                    GLib.Variant("(o)", [AGENT_PATH]),
                )
        if self.awaited is not None and made.registration is self.awaited:
            self.awaited = None
            self.exit_call_done()

    def start_pair(self, call: PairCall) -> None:
        self.call_bluez(
            call.owner or BLUEZ,
            call.device,
            DEVICE_IFACE,
            "Pair",
            None,
            PAIR_TIMEOUT_MS,
            lambda error: self.on_pair_done(call, error),
        )

    def on_pair_done(self, call: PairCall, error: CallError | None) -> None:
        effects = self.lifecycle.pair_done(call, error)
        if effects:
            shown = self.pending.get(call.device)
            if isinstance(shown, DisplayRequest):
                self.forget_display(shown)

        self.run(effects)

    def cancel_pair(self, call: PairCall, cancel_id: str) -> None:
        self.call_bluez(
            call.owner or BLUEZ,
            call.device,
            DEVICE_IFACE,
            "CancelPairing",
            None,
            CALL_TIMEOUT_MS,
            lambda error: self.run(self.lifecycle.cancel_done(call, cancel_id, error)),
        )

    def call_manager(self, made: ManagerCall, callback: CallCallback) -> None:
        """Call AgentManager1 at the bluetoothd the registration is bound to."""

        if made.method == "RegisterAgent":
            parameters = GLib.Variant("(os)", [AGENT_PATH, self.capability])
        else:
            parameters = GLib.Variant("(o)", [AGENT_PATH])

        self.call_bluez(
            made.owner, AGENT_MANAGER_PATH, AGENT_MANAGER_IFACE, made.method, parameters, CALL_TIMEOUT_MS, callback
        )

    def call_bluez(
        self,
        destination: str,
        path: str,
        iface: str,
        method: str,
        parameters: GLib.Variant | None,
        timeout_ms: int,
        callback: CallCallback,
    ) -> None:
        """Call bluetoothd at `destination`, its unique name.

        The callback gets None on success or (error name, message) on failure.
        """

        def done(bus: Gio.DBusConnection, result: Gio.AsyncResult) -> None:
            try:
                bus.call_finish(result)
            except GLib.Error as error:
                callback(remote_error(error))
                return

            callback(None)

        self.bus.call(
            destination, path, iface, method, parameters, None, Gio.DBusCallFlags.NONE, timeout_ms, None, done
        )

    # -- the bluetoothd side ---------------------------------------------------------------

    def on_method_call(
        self,
        _bus: Gio.DBusConnection,
        sender: str,
        _path: str,
        _iface: str,
        method: str,
        parameters: GLib.Variant,
        invocation: Gio.DBusMethodInvocation,
    ) -> None:
        if sender != self.bluez_owner:
            self.log("warn", f"refusing Agent1.{method} from {sender}, which does not own {BLUEZ}")
            invocation.return_dbus_error(ERROR_ACCESS_DENIED, "Only bluetoothd may call this agent")
            return

        if self.exit_calls is not None and method not in ("Release", "Cancel"):
            # The unregistration is on its way; until it lands bluetoothd may still ask. Nobody is left to answer.
            invocation.return_dbus_error(ERROR_CANCELED, "The agent is shutting down")
            return

        if method == "Release":
            self.cancel_all_pending("bluetoothd released the agent")
            self.run(self.lifecycle.release())
            invocation.return_value(None)
            return

        if method == "Cancel":
            self.cancel_all_pending("bluetoothd canceled the request")
            invocation.return_value(None)
            return

        args = parameters.unpack()
        if method in DISPLAY_KINDS:
            self.on_display_call(method, args, invocation)
            return

        self.on_answerable_call(method, args, invocation)

    def on_display_call(self, method: str, args: tuple, invocation: Gio.DBusMethodInvocation) -> None:
        device = args[0]
        kind = DISPLAY_KINDS[method]

        shown = self.pending.get(device)
        if isinstance(shown, HeldRequest):
            self.refuse_busy(method, device, invocation)
            return

        if shown is not None and shown.kind != kind:
            self.forget_display(shown)
            shown = None

        if shown is None:
            shown = DisplayRequest(self.new_req(), device, kind)
            self.pending[device] = shown

        invocation.return_value(None)
        request = self.request_message(shown.req, kind, device)
        if method == "DisplayPinCode":
            request["pin"] = args[1]
        else:
            request["passkey"] = args[1]
            request["entered"] = args[2]

        self.send(request)

    def on_answerable_call(self, method: str, args: tuple, invocation: Gio.DBusMethodInvocation) -> None:
        device = args[0]
        kind, reply_signature = ANSWERABLE_KINDS[method]

        shown = self.pending.get(device)
        if isinstance(shown, HeldRequest):
            self.refuse_busy(method, device, invocation)
            return

        if shown is not None:
            self.forget_display(shown)

        req = self.new_req()
        deadline = GLib.timeout_add(self.deadline_ms, self.on_deadline, req)
        self.pending[device] = HeldRequest(req, device, kind, reply_signature, invocation, deadline)

        request = self.request_message(req, kind, device)
        request["deadline_ms"] = self.deadline_ms
        if method == "RequestConfirmation":
            request["passkey"] = args[1]
        if method == "AuthorizeService":
            request["uuid"] = args[1]

        self.send(request)

    def refuse_busy(self, method: str, device: str, invocation: Gio.DBusMethodInvocation) -> None:
        self.log("warn", f"refusing Agent1.{method} for {device}: a request for it is already pending")
        invocation.return_dbus_error(ERROR_REJECTED, "A request for this device is already pending")

    def request_message(self, req: str, kind: str, device: str) -> dict:
        incoming = device not in self.lifecycle.pairs
        return {"type": "request", "req": req, "kind": kind, "device": device, "incoming": incoming}

    def on_deadline(self, req: str) -> bool:
        request = self.pending_by_req(req)
        if isinstance(request, HeldRequest):
            request.deadline_source = 0
            self.finish_held(request)
            request.invocation.return_dbus_error(ERROR_CANCELED, "The page did not answer in time")
            self.send({"type": "request-cancelled", "req": req})
            self.log("info", f"request {req} passed its deadline and was canceled")

        return GLib.SOURCE_REMOVE

    def new_req(self) -> str:
        self.next_req += 1
        return f"r{self.next_req}"

    def pending_by_req(self, req: str) -> HeldRequest | DisplayRequest | None:
        for request in self.pending.values():
            if request.req == req:
                return request

        return None

    def finish_held(self, request: HeldRequest) -> None:
        """Forget a held request and its deadline; the caller answers the invocation."""

        del self.pending[request.device]
        if request.deadline_source:
            GLib.source_remove(request.deadline_source)
            request.deadline_source = 0

    def forget_display(self, shown: DisplayRequest) -> None:
        del self.pending[shown.device]
        self.send({"type": "request-cancelled", "req": shown.req})

    def cancel_pending(self, request: HeldRequest | DisplayRequest, reason: str) -> None:
        """Answer a held request with Canceled, or drop a display, and tell the page the prompt ended."""

        if isinstance(request, DisplayRequest):
            self.forget_display(request)
            return

        self.finish_held(request)
        request.invocation.return_dbus_error(ERROR_CANCELED, reason)
        self.send({"type": "request-cancelled", "req": request.req})

    def cancel_all_pending(self, reason: str) -> None:
        for request in list(self.pending.values()):
            self.cancel_pending(request, reason)

    def cancel_pending_except_ours(self, reason: str) -> None:
        """End the prompts of incoming requests; the prompts of our own Pairs stay, those Pairs go on."""

        for request in list(self.pending.values()):
            if request.device not in self.lifecycle.pairs:
                self.cancel_pending(request, reason)

    def on_properties_changed(
        self, _bus: Gio.DBusConnection, _sender: str, path: str, _iface: str, _signal: str, parameters: GLib.Variant
    ) -> None:
        """Device1.Paired or Bonded turning true for a device we pair: the bond exists, whatever Pair has left to do."""

        _interface, changed, _invalidated = parameters.unpack()
        if changed.get("Paired") is True or changed.get("Bonded") is True:
            self.run(self.lifecycle.bonded(path))

    def on_name_owner_changed(
        self, _bus: Gio.DBusConnection, _sender: str, _path: str, _iface: str, _signal: str, parameters: GLib.Variant
    ) -> None:
        _name, old_owner, new_owner = parameters.unpack()

        if old_owner:
            self.cancel_all_pending("bluetoothd went away")

        self.run(self.lifecycle.owner_changed(new_owner or None))

    # -- lifecycle -------------------------------------------------------------------------

    def start(self) -> None:
        """Export the agent, learn who owns org.bluez, and follow owner and Paired changes.

        Raises:
            GLib.Error: the bus could not say who owns org.bluez, which is not the same as nobody owning it.
        """

        self.bus.set_exit_on_close(False)
        self.bus.connect("closed", self.on_bus_closed)

        interface_info = Gio.DBusNodeInfo.new_for_xml(AGENT_XML).interfaces[0]
        self.object_id = self.bus.register_object(AGENT_PATH, interface_info, self.on_method_call, None, None)

        self.subscriptions = [
            self.bus.signal_subscribe(
                DBUS_IFACE,
                DBUS_IFACE,
                "NameOwnerChanged",
                DBUS_PATH,
                BLUEZ,
                Gio.DBusSignalFlags.NONE,
                self.on_name_owner_changed,
            ),
            self.bus.signal_subscribe(
                BLUEZ,
                PROPERTIES_IFACE,
                "PropertiesChanged",
                None,
                DEVICE_IFACE,
                Gio.DBusSignalFlags.NONE,
                self.on_properties_changed,
            ),
        ]

        try:
            reply = self.bus.call_sync(
                DBUS_IFACE,
                DBUS_PATH,
                DBUS_IFACE,
                "GetNameOwner",
                GLib.Variant("(s)", [BLUEZ]),
                None,
                Gio.DBusCallFlags.NONE,
                CALL_TIMEOUT_MS,
                None,
            )
            self.lifecycle.owner = reply.unpack()[0]
        except GLib.Error as error:
            if remote_error(error)[0] != ERROR_NAME_HAS_NO_OWNER:
                raise
            self.lifecycle.owner = None

    def on_bus_closed(self, _bus: Gio.DBusConnection, remote_peer_vanished: bool, error: GLib.Error | None) -> None:
        reason = "the system bus went away" if remote_peer_vanished else f"the bus connection closed: {error}"
        print(f"error: {reason}", file=sys.stderr, flush=True)
        self.exit_status = 1
        self.loop.quit()

    def shutdown(self) -> None:
        """Cancel what is pending, undo the registration on the bus, then stop the loop.

        CancelPairing goes first: bluetoothd then cancels the bonding and withdraws its prompt. A Canceled
        reply sent before it would end the bonding as a failure and leave nothing to cancel. The exit calls
        run with a short timeout; the loop quits when the last one answers. A second call while stopping
        does nothing.
        """

        if self.exit_calls is not None:
            return

        self.exit_calls = 0
        registration = self.lifecycle.registration
        in_flight = registration if isinstance(registration, (Registering, Unregistering)) else None
        effects = self.lifecycle.shutdown()
        for effect in effects:
            if isinstance(effect, CancelCall):
                self.call_at_exit(effect.call.owner or BLUEZ, effect.call.device, DEVICE_IFACE, "CancelPairing", None)

        self.cancel_all_pending("the page went away")

        for effect in effects:
            if isinstance(effect, ManagerCall):
                self.call_at_exit(
                    effect.owner,
                    AGENT_MANAGER_PATH,
                    AGENT_MANAGER_IFACE,
                    effect.method,
                    GLib.Variant("(o)", [AGENT_PATH]),
                )

        if in_flight is not None:
            # That call's reply brings what is left to undo; past the exit timeout the closing connection cleans up.
            self.awaited = in_flight
            self.exit_calls += 1
            GLib.timeout_add(EXIT_CALL_TIMEOUT_MS, self.on_reply_deadline)

        if self.exit_calls == 0:
            self.loop.quit()

    def on_reply_deadline(self) -> bool:
        if self.awaited is not None:
            self.awaited = None
            print(
                "warn: no answer to the call in flight at exit; the connection closes it", file=sys.stderr, flush=True
            )
            self.exit_call_done()

        return GLib.SOURCE_REMOVE

    def exit_call_done(self) -> None:
        self.exit_calls = (self.exit_calls or 1) - 1
        if self.exit_calls == 0:
            self.loop.quit()

    def call_at_exit(
        self, destination: str, path: str, iface: str, method: str, parameters: GLib.Variant | None
    ) -> None:
        def done(error: CallError | None) -> None:
            if error is not None:
                print(f"warn: {method} at exit failed: {error[0]}: {error[1]}", file=sys.stderr, flush=True)

            self.exit_call_done()

        self.exit_calls = (self.exit_calls or 0) + 1
        self.call_bluez(destination, path, iface, method, parameters, EXIT_CALL_TIMEOUT_MS, done)

    def run_loop(self) -> int:
        """Serve until shutdown and return the exit status."""

        self.loop.run()

        if self.object_id:
            self.bus.unregister_object(self.object_id)
        for subscription in self.subscriptions:
            self.bus.signal_unsubscribe(subscription)

        return self.exit_status


class StdinLines:
    """Feeds complete stdin lines to the agent and treats EOF as a shutdown request."""

    def __init__(self, agent: Agent) -> None:
        self.agent = agent
        self.buffer = b""

    def on_readable(self, _channel: GLib.IOChannel, condition: GLib.IOCondition) -> bool:
        data = b""
        if condition & GLib.IOCondition.IN:
            data = os.read(0, 65536)

        if not data:
            self.agent.shutdown()
            return GLib.SOURCE_REMOVE

        self.feed(data)
        return GLib.SOURCE_CONTINUE

    def feed(self, data: bytes) -> None:
        """Buffer a chunk and hand every complete line to the agent, in order; a partial tail waits."""

        self.buffer += data
        while b"\n" in self.buffer:
            line, self.buffer = self.buffer.split(b"\n", 1)
            text = line.decode("utf-8", "replace")
            if text.strip():
                self.agent.handle_line(text)


def discard_line(_text: str) -> None:
    """Stands in for the page once its pipe is closed."""


def write_stdout_line(text: str) -> None:
    """Write one line to the page; a closed pipe raises BrokenPipeError, which `Agent.send` turns into a shutdown."""

    try:
        sys.stdout.write(text + "\n")
        sys.stdout.flush()
    except BrokenPipeError:
        # The page is gone. The interpreter flushes stdout again at exit; pointed at nowhere, that flush is silent.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        raise


def main() -> int:
    """Serve one page session; the exit status is 0 after a shutdown and 1 when the bus failed.

    SIGPIPE keeps Python's default disposition (ignored): a write to the closed pipe raises BrokenPipeError, so
    the agent shuts down in order, unregistering and cancelling, instead of dying by the signal.
    """

    try:
        bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
        agent = Agent(bus, write_stdout_line)
        agent.start()
    except GLib.Error as error:
        name, text = remote_error(error)
        print(f"error: cannot reach the system bus or ask it who owns {BLUEZ}: {name}: {text}", file=sys.stderr)
        return 1

    stdin = StdinLines(agent)
    channel = GLib.IOChannel.unix_new(0)
    GLib.io_add_watch(channel, GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP, stdin.on_readable)

    for signum in (signal.SIGTERM, signal.SIGINT):
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signum, lambda: agent.shutdown() or GLib.SOURCE_REMOVE)

    return agent.run_loop()


if __name__ == "__main__":
    sys.exit(main())
