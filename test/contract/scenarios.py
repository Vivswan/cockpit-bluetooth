"""The questions the contract asks of a BlueZ bus, the same on real bluetoothd and on the fake.

One ordered scenario set. Each scenario asks a few questions and answers each with a string, a number, a bool or a
sorted list of strings, so a recording and a fresh run diff line by line. State carries from one scenario to the next,
which makes the order part of the contract.

    scenario              what it asks
    introspection         the org.bluez.* interfaces and their method names on /, /org/bluez and the adapter
    power                 Powered off with Discoverable set, then on again: Powered, Discovering, Discoverable
    discoverable-timeout  Discoverable under a short DiscoverableTimeout, and once it ran out
    pairable              Pairable off and on
    alias                 Alias set, and reset with "" (bluetoothd shows Name again)
    discovery             StartDiscovery, the peer the scan finds, a second StartDiscovery, StopDiscovery
    device                the found peer: Device1's methods, the properties always shown, its state, its refusals, RemoveDevice
    refusals              StopDiscovery with none started, RemoveDevice on an unknown path
    rfkill                Powered on under a software block, where the session can set one

A scenario the session cannot run answers {"available": false, "reason": ...} in place of its questions. No answer
carries a string the machine supplies (a host name, an adapter name, an address): such a
value is compared and recorded as a bool, so a committed recording holds nothing to redact.

A clean runner knows no device until a scan finds one, so the device questions use the peer a fresh scan finds: the
second btvirt controller on a runner, the peer node in the release VM.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import dbus
from rfkill import soft_blocked

if TYPE_CHECKING:
    from collections.abc import Callable

    from runner import Answers, Session

ADAPTER_IFACE = "org.bluez.Adapter1"
DEVICE_IFACE = "org.bluez.Device1"
ROOT_PATH = "/"
MANAGER_PATH = "/org/bluez"
ALIAS = "Contract box"
# Seconds: enough for mgmt to report the change, little for the run to wait until it runs out.
DISCOVERABLE_TIMEOUT = 2
TIMEOUT_MARGIN_SECONDS = 8.0
SCAN_SECONDS = 60.0
# bluetoothd asks for power again as soon as the block clears (src/rfkill.c, btd_adapter_restore_powered); the
# controller then takes a few seconds to come up.
UNBLOCK_SECONDS = 20.0
UNKNOWN_DEVICE = "00:00:00:00:00:00"
# A well-formed UUID no profile answers to, and a string that is no UUID at all.
UNASSIGNED_UUID = "7b0f6fdc-7b42-4a77-9b9d-1f7f0c5d2e11"
NOT_A_UUID = "no-such-profile"
# Device1 properties bluetoothd shows only once the peer reported or supports them: the rows of device_properties[]
# in src/device.c that carry an exists callback (BlueZ 5.83's, and Connectable, which upstream made conditional after
# 5.85). Every other property a device always carries.
CONDITIONAL_DEVICE_PROPERTIES = frozenset(
    {
        "Connectable",
        "Name",
        "Class",
        "Appearance",
        "Icon",
        "RSSI",
        "Modalias",
        "ManufacturerData",
        "ServiceData",
        "TxPower",
        "AdvertisingFlags",
        "AdvertisingData",
        "WakeAllowed",
        "Sets",
        "PreferredBearer",
    }
)
STATE_PROPERTIES = ("Paired", "Bonded", "Connected", "Trusted", "Blocked")


class UnavailableError(Exception):
    """The session lacks what the scenario needs; the scenario answers so instead of failing the run."""


def device_path(adapter: str, address: str) -> str:
    """The object path bluetoothd gives the device with that address under the adapter."""

    return adapter + "/dev_" + address.replace(":", "_").upper()


def introspected(session: Session, label: str, path: str) -> Answers:
    """The org.bluez.* interfaces at path and each one's methods, as "<label> interfaces" and "<label> <iface> methods"."""

    methods = session.introspect(path)
    answers: Answers = {f"{label} interfaces": sorted(methods)}
    for iface, names in sorted(methods.items()):
        answers[f"{label} {iface} methods"] = names

    return answers


def introspection(session: Session) -> Answers:
    answers: Answers = {}
    for label, path in (("/", ROOT_PATH), ("/org/bluez", MANAGER_PATH), ("adapter", session.adapter)):
        answers.update(introspected(session, label, path))

    return answers


def power(session: Session) -> Answers:
    adapter = session.adapter
    session.set(adapter, ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
    answers: Answers = {"Discoverable before off": session.settled(adapter, ADAPTER_IFACE, "Discoverable", True)}

    session.set(adapter, ADAPTER_IFACE, "Powered", dbus.Boolean(False))
    answers["Powered after off"] = session.settled(adapter, ADAPTER_IFACE, "Powered", False)
    answers["Discovering after off"] = session.settled(adapter, ADAPTER_IFACE, "Discovering", False)
    answers["Discoverable after off"] = session.settled(adapter, ADAPTER_IFACE, "Discoverable", False)

    session.set(adapter, ADAPTER_IFACE, "Powered", dbus.Boolean(True))
    answers["Powered after on"] = session.settled(adapter, ADAPTER_IFACE, "Powered", True)
    answers["Discoverable after on"] = session.settled(adapter, ADAPTER_IFACE, "Discoverable", False)

    return answers


def discoverable_timeout(session: Session) -> Answers:
    adapter = session.adapter
    session.set(adapter, ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(DISCOVERABLE_TIMEOUT))
    session.set(adapter, ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
    ran_out = DISCOVERABLE_TIMEOUT + TIMEOUT_MARGIN_SECONDS

    return {
        "DiscoverableTimeout": session.get(adapter, ADAPTER_IFACE, "DiscoverableTimeout"),
        "Discoverable after on": session.settled(adapter, ADAPTER_IFACE, "Discoverable", True),
        "Discoverable once the timeout ran out": session.settled(
            adapter, ADAPTER_IFACE, "Discoverable", False, ran_out
        ),
    }


def pairable(session: Session) -> Answers:
    adapter = session.adapter
    session.set(adapter, ADAPTER_IFACE, "Pairable", dbus.Boolean(False))
    answers: Answers = {"Pairable after off": session.settled(adapter, ADAPTER_IFACE, "Pairable", False)}

    session.set(adapter, ADAPTER_IFACE, "Pairable", dbus.Boolean(True))
    answers["Pairable after on"] = session.settled(adapter, ADAPTER_IFACE, "Pairable", True)

    return answers


def alias(session: Session) -> Answers:
    adapter = session.adapter
    session.set(adapter, ADAPTER_IFACE, "Alias", dbus.String(ALIAS))
    answers: Answers = {
        "Alias after set equals the set value": session.settled(adapter, ADAPTER_IFACE, "Alias", ALIAS) == ALIAS
    }

    name = session.get(adapter, ADAPTER_IFACE, "Name")
    session.set(adapter, ADAPTER_IFACE, "Alias", dbus.String(""))
    answers["Alias equals Name after reset"] = session.settled(adapter, ADAPTER_IFACE, "Alias", name) == name

    return answers


def discovery(session: Session) -> Answers:
    """A scan from one connection: the peer it finds, a second StartDiscovery from the same connection, the stop."""

    adapter = session.adapter
    peer = session.peer
    if session.present(peer):
        session.call(adapter, ADAPTER_IFACE, "RemoveDevice", "o", dbus.ObjectPath(peer))
    answers: Answers = {"peer present before the scan": session.settled_present(peer, False)}

    session.call(adapter, ADAPTER_IFACE, "StartDiscovery")
    answers["Discovering after start"] = session.settled(adapter, ADAPTER_IFACE, "Discovering", True)
    answers["peer found by the scan"] = session.settled_present(peer, True, SCAN_SECONDS)
    answers["second StartDiscovery"] = session.error_name(
        lambda: session.call(adapter, ADAPTER_IFACE, "StartDiscovery")
    )

    session.call(adapter, ADAPTER_IFACE, "StopDiscovery")
    answers["Discovering after stop"] = session.settled(adapter, ADAPTER_IFACE, "Discovering", False)
    answers["peer present after stop"] = session.present(peer)

    return answers


def device(session: Session) -> Answers:
    """The peer the scan left behind: what it exposes, what it refuses, and its removal."""

    adapter = session.adapter
    peer = session.peer
    if not session.present(peer):
        raise UnavailableError("the scan left no peer device to ask")

    # Peer profiles determine MediaControl1 (profiles/audio/control.c), and bearers determine Bearer.BREDR1 and
    # Bearer.LE1 (src/bearer.c, since 5.84).
    answers: Answers = {"device org.bluez.Device1 methods": session.introspect(peer).get(DEVICE_IFACE, [])}
    names = session.property_names(peer, DEVICE_IFACE)
    answers["properties always shown"] = [name for name in names if name not in CONDITIONAL_DEVICE_PROPERTIES]
    for name in STATE_PROPERTIES:
        answers[name] = session.get(peer, DEVICE_IFACE, name) if name in names else "absent"
    answers["Adapter is the adapter"] = session.get(peer, DEVICE_IFACE, "Adapter") == adapter

    answers["CancelPairing with no pairing"] = session.error_name(
        lambda: session.call(peer, DEVICE_IFACE, "CancelPairing")
    )
    answers["ConnectProfile with an invalid UUID"] = session.error_name(
        lambda: session.call(peer, DEVICE_IFACE, "ConnectProfile", "s", NOT_A_UUID)
    )
    answers["ConnectProfile with an unassigned UUID"] = session.error_name(
        lambda: session.call(peer, DEVICE_IFACE, "ConnectProfile", "s", UNASSIGNED_UUID)
    )

    answers["RemoveDevice"] = session.error_name(
        lambda: session.call(adapter, ADAPTER_IFACE, "RemoveDevice", "o", dbus.ObjectPath(peer))
    )
    answers["peer present after RemoveDevice"] = session.settled_present(peer, False)

    return answers


def refusals(session: Session) -> Answers:
    adapter = session.adapter
    unknown = dbus.ObjectPath(device_path(adapter, UNKNOWN_DEVICE))

    return {
        "StopDiscovery with none started": session.error_name(
            lambda: session.call(adapter, ADAPTER_IFACE, "StopDiscovery")
        ),
        "RemoveDevice on an unknown path": session.error_name(
            lambda: session.call(adapter, ADAPTER_IFACE, "RemoveDevice", "o", unknown)
        ),
    }


def rfkill(session: Session) -> Answers:
    block = session.environment.rfkill
    if block is None:
        raise UnavailableError("the session sets no rfkill block")

    adapter = session.adapter
    with soft_blocked(block, adapter.rpartition("/")[2]):
        answers: Answers = {
            "Powered after the block": session.settled(adapter, ADAPTER_IFACE, "Powered", False),
            "Powered on under the block": session.error_name(
                lambda: session.set(adapter, ADAPTER_IFACE, "Powered", dbus.Boolean(True))
            ),
        }
    answers["Powered after the unblock"] = session.settled(adapter, ADAPTER_IFACE, "Powered", True, UNBLOCK_SECONDS)

    return answers


def ordered() -> tuple[tuple[str, Callable[[Session], Answers]], ...]:
    """Every scenario with its name, in the order they run; built here since the table names the functions above."""

    return (
        ("introspection", introspection),
        ("power", power),
        ("discoverable-timeout", discoverable_timeout),
        ("pairable", pairable),
        ("alias", alias),
        ("discovery", discovery),
        ("device", device),
        ("refusals", refusals),
        ("rfkill", rfkill),
    )
