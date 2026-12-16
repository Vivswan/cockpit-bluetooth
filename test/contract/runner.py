"""Ask the contract's scenarios on one bus and return the answer tree, {scenario: {question: answer}}.

Works on any bus address where org.bluez answers: a machine's system bus with bluetoothd on it (record.py), or the
private bus a test spawned the fake on (test/unit/contract). It uses dbus-python alone, synchronous calls and no
main loop.

A property a call changes is read back by polling until it shows the wanted value or the deadline passes. The answer
is whatever the last read showed. Only an org.bluez.Error.* reply is an answer; any other error ends the run. The
Recording is the tree with the BlueZ version, written as bluez-<version>.json.
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING
from xml.etree import ElementTree

import dbus
import scenarios

if TYPE_CHECKING:
    from collections.abc import Callable
    from pathlib import Path

BLUEZ = "org.bluez"
# dbus-python exports the Properties and Introspectable names; the object manager's it does not.
OBJECT_MANAGER_IFACE = "org.freedesktop.DBus.ObjectManager"
ADAPTER_IFACE = "org.bluez.Adapter1"
REPLIED = "replied"
# bluetoothd's own refusals (src/error.c); an error outside this space is the bus's, dbus-python's or a mock's.
BLUEZ_ERRORS = BLUEZ + ".Error."
POLL_SECONDS = 0.1
SETTLE_SECONDS = 10.0
# ConnectProfile browses the peer's services before it answers, which outlives dbus-python's 25 s default.
CALL_TIMEOUT_SECONDS = 60.0

Answer = bool | int | str | list[str]
Answers = dict[str, Answer]
Tree = dict[str, Answers]


@dataclass(frozen=True)
class Environment:
    """What the bus's surroundings offer beyond org.bluez.

    Attributes:
        peer_address: the address of a device a scan on the adapter finds, or None where nothing is in range.
        rfkill: sets (True) or lifts (False) the software block on every Bluetooth radio and confirms it on the named
            hci device; None where the session cannot.
    """

    peer_address: str | None = None
    rfkill: Callable[[bool, str], None] | None = None


@dataclass(frozen=True)
class Recording:
    """The answer tree of one bluetoothd, keyed by the version it printed.

    Attributes:
        bluez: what `bluetoothd --version` printed, such as 5.83.
        scenarios: the answer tree.
    """

    bluez: str
    scenarios: Tree

    @classmethod
    def load(cls, path: Path) -> Recording:
        data = json.loads(path.read_text())

        return cls(str(data["bluez"]), data["scenarios"])

    def dump(self, directory: Path) -> Path:
        """Write the recording as bluez-<version>.json under the directory and return its path."""

        directory.mkdir(parents=True, exist_ok=True)
        path = directory / f"bluez-{self.bluez}.json"
        path.write_text(json.dumps({"bluez": self.bluez, "scenarios": self.scenarios}, indent=2) + "\n")

        return path


def plain(value: object) -> Answer:
    """A D-Bus value as the JSON holds it: bool, int, str, or a sorted list of strings; anything else has no place in an answer."""

    if isinstance(value, bool | dbus.Boolean):
        return bool(value)
    if isinstance(value, int):
        return int(value)
    if isinstance(value, str):
        return str(value)
    if isinstance(value, list | tuple) and all(isinstance(item, str) for item in value):
        return sorted(str(item) for item in value)

    raise TypeError(f"no answer form for a {type(value).__name__}: {value!r}")


def bluez_interface(name: str) -> bool:
    """BlueZ versions every API interface with a trailing digit (doc/org.bluez.*.rst: Adapter1, Device1, Battery1).

    That is the rule; the fake's org.bluez.Mock and dbusmock's org.freedesktop.DBus.Mock end in none and stay out.
    """

    return name.startswith(BLUEZ + ".") and name[-1].isdigit()


def settle[T](read: Callable[[], T], wanted: T, timeout: float) -> T:
    """What read shows once it equals wanted, or whatever its last reading was when the deadline passed."""

    deadline = time.monotonic() + timeout
    while True:
        value = read()
        if value == wanted or time.monotonic() > deadline:
            return value

        time.sleep(POLL_SECONDS)


class Session:
    """One connection to a bus where org.bluez answers, and the adapter the scenarios drive: the first by path.

    Attributes:
        bus: the connection.
        environment: what the surroundings offer, for the scenarios that need a peer or an rfkill switch.
        adapter: the adapter's object path.
    """

    def __init__(self, address: str, environment: Environment) -> None:
        self.bus = dbus.bus.BusConnection(address)
        self.environment = environment
        adapters = [path for path, ifaces in self.managed_objects().items() if ADAPTER_IFACE in ifaces]
        if not adapters:
            raise RuntimeError(f"no {ADAPTER_IFACE} on the bus at {address}")

        self.adapter = min(adapters)

    @property
    def peer(self) -> str:
        """The object path the peer gets under the adapter; UnavailableError when the environment names none."""

        address = self.environment.peer_address
        if address is None:
            raise scenarios.UnavailableError("no peer is in range of the adapter")

        return scenarios.device_path(self.adapter, address)

    def interface(self, path: str, iface: str) -> dbus.Interface:
        """A proxy with no implicit Introspect behind it, so every call names its signature and no error hides."""

        return dbus.Interface(self.bus.get_object(BLUEZ, path, introspect=False), iface)

    def managed_objects(self) -> dict[str, list[str]]:
        objects = self.interface("/", OBJECT_MANAGER_IFACE).GetManagedObjects(signature="")

        return {str(path): [str(iface) for iface in ifaces] for path, ifaces in objects.items()}

    def introspect(self, path: str) -> dict[str, list[str]]:
        """The BlueZ API interfaces at path with their method names, sorted."""

        node = ElementTree.fromstring(str(self.interface(path, dbus.INTROSPECTABLE_IFACE).Introspect(signature="")))
        interfaces = [iface for iface in node.findall("interface") if bluez_interface(iface.get("name", ""))]

        return {
            iface.get("name", ""): sorted(method.get("name", "") for method in iface.findall("method"))
            for iface in interfaces
        }

    def property_names(self, path: str, iface: str) -> list[str]:
        return sorted(str(name) for name in self.interface(path, dbus.PROPERTIES_IFACE).GetAll(iface, signature="s"))

    def get(self, path: str, iface: str, name: str) -> Answer:
        return plain(self.interface(path, dbus.PROPERTIES_IFACE).Get(iface, name, signature="ss"))

    def set(self, path: str, iface: str, name: str, value: object) -> None:
        self.interface(path, dbus.PROPERTIES_IFACE).Set(iface, name, value, signature="ssv")

    def call(self, path: str, iface: str, method: str, signature: str = "", *args: object) -> None:
        """Call the method with the arguments, whose D-Bus signature the caller states."""

        self.interface(path, iface).get_dbus_method(method)(*args, signature=signature, timeout=CALL_TIMEOUT_SECONDS)

    def settled(self, path: str, iface: str, name: str, wanted: Answer, timeout: float = SETTLE_SECONDS) -> Answer:
        """The property's value once it shows wanted, or whatever the last read showed when the deadline passed."""

        return settle(lambda: self.get(path, iface, name), wanted, timeout)

    def present(self, path: str) -> bool:
        return path in self.managed_objects()

    def settled_present(self, path: str, wanted: bool, timeout: float = SETTLE_SECONDS) -> bool:
        """Whether the object is there once that matches wanted, or whatever the last look showed at the deadline."""

        return settle(lambda: self.present(path), wanted, timeout)

    def error_name(self, call: Callable[[], object]) -> str:
        """What bluetoothd answered: "replied", or the org.bluez.Error.* name of its refusal; any other error propagates."""

        try:
            call()
        except dbus.exceptions.DBusException as refusal:
            name = refusal.get_dbus_name()
            if name is None or not name.startswith(BLUEZ_ERRORS):
                raise

            return name

        return REPLIED


def run(session: Session) -> Tree:
    """Every scenario's answers in their order; one the session cannot run answers unavailable with the reason."""

    tree: Tree = {}
    for name, ask in scenarios.ordered():
        try:
            tree[name] = ask(session)
        except scenarios.UnavailableError as why:
            tree[name] = {"available": False, "reason": str(why)}

    return tree
