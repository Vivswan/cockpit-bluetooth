#!/usr/bin/python3
"""Devices for the fake bluetoothd: fixtures, batteries, scan-time properties and error injection on the bluez5 template.

Runs after 00_adapter.py and before 20_pairing.py. It installs, on the running mock, what a browser test needs
to show a device in any state the page renders and to make one operation fail the way bluetoothd would:

    org.bluez.Mock on /org/bluez                     what it does
    AddDeviceFull(sssa{sv} adapter, address, alias, properties) -> s   a Device1 with exactly the optional properties given;
                                                     alias "" leaves no Name unless one is given; Alias is then the Name, else the dashed address;
                                                     Bonded follows Paired unless given, CablePairing false by default, as on every device here
    AddFixtureSet(s adapter) -> as                   the five devices the kind badge tells apart: speaker, LE keyboard, phone, watch, unknown
    AddBattery(sys device, percentage, source)       org.bluez.Battery1 on the device, or a new reading; "" leaves Source out
    RemoveBattery(s device)                          the Battery1 interface goes
    SetRSSI(sn device, rssi)                         a discovery report: RSSI appears or changes
    ClearRSSI(s device)                              RSSI and TxPower go, invalidated, as the end of discovery does for every device
    ExpireDevice(s device)                           a temporary device goes, as bluetoothd's expiry removes one after discovery
    FailNext(ssss path, operation, error, message)   the next <method> or "Set <property>" on the adapter or device raises error once
    SetAdapterProperty(ssv adapter, name, value)     an Adapter1 property changes from outside the page
    ArmNearby(uuu count, delay_ms, expire_ms)        while discovering, count nearby devices arrive one per delay_ms, their RSSI wandering;
                                                     expire_ms after discovery ends, those bluetoothd would drop go
    DisarmNearby()                                   no more arrivals; the present ones still expire
    DiscoverableDeadline(s adapter) -> d             the monotonic time the armed discoverable timeout fires at, -1 with none armed

The template's own org.bluez.Mock methods stay on /: AddAdapter, AddDevice, PairDevice, ConnectDevice, DisconnectDevice,
BlockDevice. AddDeviceFull creates through AddDevice, so a hook another harness file puts on it applies to these
devices too; the template's phone defaults the caller did not ask for are then invalidated. Pair and CancelPairing
belong to 20_pairing.py and are never armed here.

Properties.Set, Connect, Disconnect, StartDiscovery, StopDiscovery and RemoveDevice come through this file on every
adapter and device, so they answer and cascade as bluetoothd does (BlueZ 5.50's wording), and the template's
ConnectDevice, DisconnectDevice and BlockDevice take the same transitions. The template's versions fall short: Connect
and Disconnect emit a hidden attribute without storing it, StartDiscovery needs a filter property first, RemoveDevice
names Device1 alone.

ConnectProfile answers as BlueZ 5.87's src/device.c does: the pattern, the power, then the listed profiles. Nothing
arrives on its own unless ArmNearby armed it, so a test that never arms sees a still world.

The mock loads this file as a module, with dbusmock's own template loader (main() ships that one call), so the helpers
are plain functions; 20_pairing.py ships its install() source instead, which is why its helpers nest. Python stdlib,
dbus-python, PyGObject (GLib's clock) and dbusmock only. Idempotent: a second run changes nothing.
"""

from __future__ import annotations

import re
import sys
import time
from collections.abc import Callable, Iterable
from functools import partial
from pathlib import Path
from typing import NamedTuple

import dbus
import dbus.service
from dbusmock.mockobject import DBusMockObject, objects
from gi.repository import GLib

BLUEZ = "org.bluez"
MANAGER_PATH = "/org/bluez"
MOCK_IFACE = "org.freedesktop.DBus.Mock"
BLUEZ_MOCK_IFACE = "org.bluez.Mock"
ADAPTER_IFACE = "org.bluez.Adapter1"
DEVICE_IFACE = "org.bluez.Device1"
BATTERY_IFACE = "org.bluez.Battery1"
OBJECT_MANAGER_IFACE = "org.freedesktop.DBus.ObjectManager"
PAIRING_METHODS = frozenset({"Pair", "CancelPairing"})
UUID_HID_OVER_GATT = "00001812-0000-1000-8000-00805f9b34fb"
UUID_AUDIO_SOURCE = "0000110a-0000-1000-8000-00805f9b34fb"
BASE_UUID_TAIL = "-0000-1000-8000-00805f9b34fb"
# What src/uuid-helper.c's is_uuid128 checks (5.87, :144-151), over the UTF-8 bytes as C sees them: 36 bytes with
# dashes at these four offsets, nothing more.
UUID128_LENGTH = 36
UUID128_DASHES = (8, 13, 18, 23)
DASH = ord("-")
# The hex number bt_name2string takes after that: strtoul in base 16, up to 0xffff, nothing after it.
UUID16 = re.compile(r"(0x)?0*[0-9a-f]{1,4}")

Properties = dict[str, object]
Converter = Callable[[object], object]
# A pending failure, and a refusal: the D-Bus error name and its message.
Failure = tuple[str, str]
# ConnectProfile's refusals, name and text. BlueZ 5.87's src/device.c:2879-2897 checks the pattern first, then
# device_connect_profiles (:2773-2794) the power and the listed profiles; texts from src/error.h:25-28 and
# src/error.c:131-135.
PROFILE_NOT_A_UUID: Failure = ("org.bluez.Error.InvalidArguments", "br-connection-invalid-argument")
PROFILE_ADAPTER_OFF: Failure = ("org.bluez.Error.NotReady", "br-connection-adapter-not-powered")
PROFILE_UNAVAILABLE: Failure = ("org.bluez.Error.BREDR.ProfileUnavailable", "No more profiles to connect to")
strings: Converter = partial(dbus.Array, signature="s")
# Property -> its D-Bus type, from BlueZ's doc/org.bluez.Device.rst and doc/org.bluez.Adapter.rst; Address and
# Adapter stay out, since AddDevice derives the object path from them.
DEVICE_TYPES: dict[str, Converter] = {
    "AddressType": dbus.String,
    "Name": dbus.String,
    "Icon": dbus.String,
    "Class": dbus.UInt32,
    "Appearance": dbus.UInt16,
    "UUIDs": strings,
    "Paired": dbus.Boolean,
    "Bonded": dbus.Boolean,
    "CablePairing": dbus.Boolean,
    "Connected": dbus.Boolean,
    "Trusted": dbus.Boolean,
    "Blocked": dbus.Boolean,
    "WakeAllowed": dbus.Boolean,
    "Alias": dbus.String,
    "LegacyPairing": dbus.Boolean,
    "Modalias": dbus.String,
    "RSSI": dbus.Int16,
    "TxPower": dbus.Int16,
    "ServicesResolved": dbus.Boolean,
}
ADAPTER_TYPES: dict[str, Converter] = {
    "Address": dbus.String,
    "AddressType": dbus.String,
    "Name": dbus.String,
    "Alias": dbus.String,
    "Class": dbus.UInt32,
    "Powered": dbus.Boolean,
    "PowerState": dbus.String,
    "Discoverable": dbus.Boolean,
    "DiscoverableTimeout": dbus.UInt32,
    "Pairable": dbus.Boolean,
    "PairableTimeout": dbus.UInt32,
    "Discovering": dbus.Boolean,
    "UUIDs": strings,
    "Modalias": dbus.String,
    "Roles": strings,
    "ExperimentalFeatures": strings,
}
WRITABLE: dict[str, frozenset[str]] = {
    ADAPTER_IFACE: frozenset(
        {"Alias", "Powered", "Discoverable", "DiscoverableTimeout", "Pairable", "PairableTimeout"}
    ),
    DEVICE_IFACE: frozenset({"Alias", "Trusted", "Blocked", "WakeAllowed"}),
}
# What the template's AddDevice sets on every device and bluetoothd shows only when the device reported or supports it.
TEMPLATE_EXTRAS = (
    "Icon",
    "Class",
    "Appearance",
    "Modalias",
    "RSSI",
    "TxPower",
    "WakeAllowed",
    "ManufacturerData",
    "ServiceData",
    "AdvertisingFlags",
    "AdvertisingData",
)
# (address, alias, properties): one device per kind badge, in the order AddFixtureSet returns them; the LE ones
# carry static random addresses (top bits 11), which bluetoothd keeps like public ones.
FIXTURES: tuple[tuple[str, str, Properties], ...] = (
    ("AA:BB:CC:DD:EE:01", "Kitchen speaker", {"Class": 0x240414, "Paired": True, "Trusted": True}),
    (
        "CA:BB:CC:DD:EE:02",
        "Thin keyboard",
        {
            "AddressType": "random",
            "Appearance": 0x03C1,
            "Icon": "input-keyboard",
            "UUIDs": [UUID_HID_OVER_GATT],
            "Paired": True,
            "Trusted": True,
            "Connected": True,
            "WakeAllowed": True,
        },
    ),
    ("AA:BB:CC:DD:EE:03", "Example phone", {"Class": 0x5A020C, "UUIDs": [UUID_AUDIO_SOURCE], "Paired": True}),
    ("CA:BB:CC:DD:EE:04", "Round watch", {"AddressType": "random", "Appearance": 0x00C0}),
    ("AA:BB:CC:DD:EE:05", "Unknown gadget", {}),
)
# The nearby devices ArmNearby brings: the fixture kinds without their state, named "Nearby <kind>", at the public
# addresses of one example block, up to sixteen (an AA: address cannot be a random one: its top bits are reserved).
NEARBY_ADDRESS_BLOCK = "AA:BB:CC:DD:EE:2"
NEARBY_LIMIT = 16
NEARBY_OMITTED = frozenset({"AddressType", "Paired", "Trusted", "Connected", "WakeAllowed"})
NEARBY_KINDS: tuple[tuple[str, Properties], ...] = tuple(
    (alias.split()[-1], {name: value for name, value in properties.items() if name not in NEARBY_OMITTED})
    for _address, alias, properties in FIXTURES
)
RSSI_FIRST = -48
# How every present nearby device's RSSI moves on each arrival, kept inside a synthetic band of dBm readings.
RSSI_WANDER = (-2, 1, 3, -1, -3, 2)
RSSI_FLOOR = -90
RSSI_CEILING = -30


class Arming(NamedTuple):
    """What ArmNearby asked for: how many devices arrive per scan, how often, and how long they outlive the scan."""

    count: int
    delay_ms: int
    expire_ms: int


def error(name: str, text: str) -> dbus.exceptions.DBusException:
    return dbus.exceptions.DBusException(text, name=name)


def invalid(text: str) -> dbus.exceptions.DBusException:
    return error(BLUEZ_MOCK_IFACE + ".InvalidArguments", text)


def not_ready() -> dbus.exceptions.DBusException:
    return error("org.bluez.Error.NotReady", "Resource Not Ready")


def typed(table: dict[str, Converter], iface: str, name: str, value: object) -> object:
    make = table.get(str(name))
    if make is None:
        raise invalid(f"{name} is no {iface} property this fake knows; one of " + ", ".join(sorted(table)))

    return make(value)


def root() -> DBusMockObject:
    return objects["/"]


def manager() -> DBusMockObject:
    return objects[MANAGER_PATH]


def adapters() -> list[DBusMockObject]:
    return [obj for obj in objects.values() if ADAPTER_IFACE in obj.props]


def device_path(adapter: DBusMockObject, address: str) -> str:
    return adapter.path + "/dev_" + str(address).replace(":", "_").upper()


def target(path: str) -> tuple[DBusMockObject, str]:
    """The adapter or device at the path with its BlueZ interface; anything else is NoSuchDevice."""

    obj = objects.get(str(path))
    if obj is not None:
        for iface in (ADAPTER_IFACE, DEVICE_IFACE):
            if iface in obj.props:
                return obj, iface

    raise error(BLUEZ_MOCK_IFACE + ".NoSuchDevice", f"No adapter or device at {path}")


def device_at(path: str) -> DBusMockObject:
    obj, iface = target(path)
    if iface != DEVICE_IFACE:
        raise error(BLUEZ_MOCK_IFACE + ".NoSuchDevice", f"No device at {path}")

    return obj


def adapter_named(adapter_name: str) -> DBusMockObject:
    obj = objects.get("/org/bluez/" + str(adapter_name))
    if obj is None or ADAPTER_IFACE not in obj.props:
        raise error(BLUEZ_MOCK_IFACE + ".NoSuchAdapter", f"Adapter {adapter_name} does not exist.")

    return obj


def adapter_of(device: DBusMockObject) -> DBusMockObject:
    return objects[str(device.props[DEVICE_IFACE]["Adapter"])]


def device_of(adapter_name: str, address: str) -> DBusMockObject:
    """The template's lookup behind ConnectDevice, DisconnectDevice and BlockDevice, with its error names."""

    adapter = adapter_named(adapter_name)
    device = objects.get(device_path(adapter, address))
    if device is None:
        raise error(BLUEZ_MOCK_IFACE + ".NoSuchDevice", f"Device {address} does not exist.")

    return device


def devices_of(adapter: DBusMockObject) -> list[DBusMockObject]:
    return [obj for path, obj in objects.items() if path.startswith(adapter.path + "/") and DEVICE_IFACE in obj.props]


def private_address(device: DBusMockObject) -> bool:
    """A non-resolvable or resolvable private LE address (top bits 00 or 01), which bluetoothd never stores."""

    props = device.props[DEVICE_IFACE]

    return str(props["AddressType"]) == "random" and int(str(props["Address"])[:2], 16) >> 6 in (0, 1)


def note_lifetime(device: DBusMockObject) -> None:
    """Keep the hidden attribute the template's Pair reads and the flag bluetoothd keeps a device by.

    bluetoothd keeps a device for good once it was paired, connected or blocked, unless its address is private.
    """

    props = device.props[DEVICE_IFACE]
    device.paired = bool(props["Paired"])
    if (props["Paired"] or props["Connected"] or props["Blocked"]) and not private_address(device):
        device.temporary = False


def bonding_properties(props: Properties) -> Properties:
    """Bonded and CablePairing where a device lacks them.

    bluetoothd shows both on every device; a paired device counts as bonded unless said otherwise.
    """

    added: Properties = {}
    if "Bonded" not in props:
        added["Bonded"] = dbus.Boolean(bool(props["Paired"]))
    if "CablePairing" not in props:
        added["CablePairing"] = dbus.Boolean(False)

    return added


def publish(obj: DBusMockObject, iface: str, changed: Properties, invalidated: Iterable[str] = ()) -> None:
    """Store the changes and signal them once. dbusmock's UpdateProperties cannot name invalidated properties."""

    gone = [name for name in invalidated if name in obj.props.get(iface, {})]
    for name in gone:
        del obj.props[iface][name]
    obj.props.setdefault(iface, {}).update(changed)
    if iface == DEVICE_IFACE:
        note_lifetime(obj)

    if changed or gone:
        obj.EmitSignal(dbus.PROPERTIES_IFACE, "PropertiesChanged", "sa{sv}as", [iface, changed, gone])


def temporary(device: DBusMockObject) -> bool:
    """Whether bluetoothd would still expire the device; a pairing through the template's own Pair counts too."""

    note_lifetime(device)

    return device.temporary


def set_connected(device: DBusMockObject, connected: bool) -> None:
    """The connection transition; its end drops the resolved services and a pairing that was never bonded."""

    props = device.props[DEVICE_IFACE]
    if bool(props["Connected"]) == connected:
        return

    changed: Properties = {"Connected": dbus.Boolean(connected)}
    if not connected and props["ServicesResolved"]:
        changed["ServicesResolved"] = dbus.Boolean(False)
    if not connected and props["Paired"] and "Bonded" in props and not props["Bonded"]:
        changed["Paired"] = dbus.Boolean(False)

    publish(device, DEVICE_IFACE, changed)


def drop_scan_properties(device: DBusMockObject) -> None:
    publish(device, DEVICE_IFACE, {}, ("RSSI", "TxPower"))


def remove(device: DBusMockObject) -> None:
    root().object_manager_emit_removed(device.path)
    root().RemoveObject(device.path)


def add_device_full(
    _manager: DBusMockObject, adapter_name: str, address: str, alias: str, properties: Properties
) -> str:
    values = {str(name): typed(DEVICE_TYPES, DEVICE_IFACE, name, value) for name, value in properties.items()}
    if "Paired" in values and "Bonded" not in values:
        values["Bonded"] = dbus.Boolean(bool(values["Paired"]))
    invalidated = [name for name in TEMPLATE_EXTRAS if name not in values]

    # The live AddDevice, so a later harness file's hook on it covers this device too.
    path = root().methods[BLUEZ_MOCK_IFACE]["AddDevice"][3](root(), adapter_name, address, alias)
    if not str(alias):
        # the template named the device after its empty alias; bluetoothd keeps no Name unless one was given, and
        # shows the Name, else the address
        if "Name" not in values:
            invalidated.append("Name")
        effective = {**objects[path].props[DEVICE_IFACE], **values}
        values.setdefault("Alias", dbus.String(alias_fallback(effective, DEVICE_IFACE)))
    publish(objects[path], DEVICE_IFACE, values, invalidated)

    return path


# -- nearby devices: arrivals while discovering, on dbusmock's GLib clock ------------------


def nearby_devices(adapter: DBusMockObject) -> list[DBusMockObject]:
    return [device for device in devices_of(adapter) if device.nearby]


def nearby_address(index: int) -> str:
    return f"{NEARBY_ADDRESS_BLOCK}{index:X}"


def nearby_device(index: int) -> tuple[str, Properties]:
    """The alias and properties of nearby device number index, counted from 0."""

    kind, evidence = NEARBY_KINDS[index % len(NEARBY_KINDS)]
    lap = index // len(NEARBY_KINDS) + 1
    alias = f"Nearby {kind}" if lap == 1 else f"Nearby {kind} {lap}"

    return alias, {**evidence, "RSSI": RSSI_FIRST - 2 * (index % 9)}


def stop_clock(adapter: DBusMockObject, attribute: str) -> None:
    source = getattr(adapter, attribute)
    if source is not None:
        GLib.source_remove(source)
        setattr(adapter, attribute, None)


def stop_clocks(adapter: DBusMockObject) -> None:
    stop_clock(adapter, "nearby_tick")
    stop_clock(adapter, "nearby_expiry")


def still_registered(adapter: DBusMockObject) -> bool:
    """Whether the adapter a clock was started for is still the one at its path, not a replacement."""

    return objects.get(adapter.path) is adapter


def wander_rssi(adapter: DBusMockObject) -> None:
    for position, device in enumerate(nearby_devices(adapter)):
        step = RSSI_WANDER[(position + adapter.nearby_added) % len(RSSI_WANDER)]
        rssi = min(RSSI_CEILING, max(RSSI_FLOOR, int(device.props[DEVICE_IFACE].get("RSSI", RSSI_FIRST)) + step))
        publish(device, DEVICE_IFACE, {"RSSI": dbus.Int16(rssi)})


def add_nearby(adapter: DBusMockObject) -> bool:
    """One tick of the arrivals clock: the present nearby devices wander, one more arrives; False ends the clock."""

    if not still_registered(adapter):
        return GLib.SOURCE_REMOVE

    arming = manager().nearby
    index = next((i for i in range(NEARBY_LIMIT) if device_path(adapter, nearby_address(i)) not in objects), None)
    done = arming is None or not adapter.props[ADAPTER_IFACE]["Discovering"] or adapter.nearby_added >= arming.count
    if done or index is None:
        adapter.nearby_tick = None
        return GLib.SOURCE_REMOVE

    wander_rssi(adapter)
    alias, properties = nearby_device(index)
    path = add_device_full(manager(), Path(adapter.path).name, nearby_address(index), alias, properties)
    objects[path].nearby = True
    adapter.nearby_added += 1

    return GLib.SOURCE_CONTINUE


def expire_nearby(adapter: DBusMockObject) -> bool:
    """The grace period after discovery is over: the nearby devices bluetoothd would drop go."""

    adapter.nearby_expiry = None
    if not still_registered(adapter):
        return GLib.SOURCE_REMOVE

    for device in nearby_devices(adapter):
        if not device.props[DEVICE_IFACE]["Connected"] and temporary(device):
            remove(device)

    return GLib.SOURCE_REMOVE


def start_nearby(adapter: DBusMockObject) -> None:
    """Discovery began: when armed, arrivals start for this scan and a pending expiry is called off."""

    arming = manager().nearby
    if arming is None:
        return

    stop_clocks(adapter)
    adapter.nearby_added = 0
    adapter.nearby_expire_ms = arming.expire_ms
    adapter.nearby_tick = GLib.timeout_add(arming.delay_ms, add_nearby, adapter)


def stop_nearby(adapter: DBusMockObject) -> None:
    """Discovery ended: no more arrivals, and what came expires after the grace period of its arming."""

    stop_clock(adapter, "nearby_tick")
    if nearby_devices(adapter):
        stop_clock(adapter, "nearby_expiry")
        adapter.nearby_expiry = GLib.timeout_add(adapter.nearby_expire_ms, expire_nearby, adapter)


def set_discovering(adapter: DBusMockObject, discovering: bool) -> None:
    """The one transition of Discovering; its end takes every device's RSSI and TxPower, as discovery_cleanup does."""

    if bool(adapter.props[ADAPTER_IFACE]["Discovering"]) == discovering:
        return

    publish(adapter, ADAPTER_IFACE, {"Discovering": dbus.Boolean(discovering)})
    if discovering:
        start_nearby(adapter)
        return

    for device in devices_of(adapter):
        drop_scan_properties(device)
    stop_nearby(adapter)


def alias_fallback(props: Properties, iface: str) -> str:
    """What bluetoothd shows once the alias is cleared: the name, or for a device without one its address with dashes."""

    if iface == DEVICE_IFACE and not props.get("Name"):
        return str(props["Address"]).replace(":", "-")

    return str(props["Name"])


def refuse_write(obj: DBusMockObject, iface: str, name: str) -> None:
    """The answers bluetoothd gives before a write lands: read-only properties, Discoverable with a timeout while off."""

    props = obj.props.get(iface, {})
    if name in props and name not in WRITABLE.get(iface, frozenset()):
        raise error("org.freedesktop.DBus.Error.PropertyReadOnly", f"Property '{name}' is not writable")

    if iface == ADAPTER_IFACE and name == "Discoverable" and props["DiscoverableTimeout"] and not props["Powered"]:
        raise error("org.bluez.Error.Failed", "Not Powered")


def stop_discoverable_timer(adapter: DBusMockObject) -> None:
    stop_clock(adapter, "discoverable_timer")
    adapter.discoverable_deadline = None


def expire_discoverable(adapter: DBusMockObject) -> bool:
    """DiscoverableTimeout ran out: the kernel ends discoverability and bluetoothd reports it."""

    adapter.discoverable_timer = None
    adapter.discoverable_deadline = None
    if still_registered(adapter) and adapter.props[ADAPTER_IFACE]["Discoverable"]:
        publish(adapter, ADAPTER_IFACE, {"Discoverable": dbus.Boolean(False)})

    return GLib.SOURCE_REMOVE


def discoverable_seconds(adapter: DBusMockObject) -> int:
    """The timeout the kernel runs: bluetoothd hands DiscoverableTimeout over as 16 bits (adapter.c, property_set_mode)."""

    return int(adapter.props[ADAPTER_IFACE]["DiscoverableTimeout"]) & 0xFFFF


def time_discoverable(adapter: DBusMockObject) -> None:
    """Arm the kernel's discoverable timeout, ending any earlier one.

    A timer runs only while the adapter is powered and discoverable with a non-zero effective timeout. The kernel
    refuses the timed mode while unpowered, and adapter.c's adapter_start re-applies no mode on power-on.
    """

    stop_discoverable_timer(adapter)
    props = adapter.props[ADAPTER_IFACE]
    seconds = discoverable_seconds(adapter)
    if props["Powered"] and props["Discoverable"] and seconds:
        adapter.discoverable_deadline = time.monotonic() + seconds
        adapter.discoverable_timer = GLib.timeout_add(1000 * seconds, expire_discoverable, adapter)


def power_off(adapter: DBusMockObject) -> None:
    """Powered off ends discovery, a timed discoverability and every connection, as the kernel drops them with the power.

    Under a DiscoverableTimeout the flag goes with the power and nothing brings it back on power-on: bluetoothd
    restores a stored Discoverable only when it registers the adapter (adapter.c, read_info_complete). Without a
    timeout the kernel keeps the flag across the toggle.
    """

    set_discovering(adapter, False)
    stop_discoverable_timer(adapter)
    props = adapter.props[ADAPTER_IFACE]
    # the stored value decides here (adapter.c reads the uint32); the timer alone takes the kernel's 16 bits
    if props["Discoverable"] and int(props["DiscoverableTimeout"]):
        publish(adapter, ADAPTER_IFACE, {"Discoverable": dbus.Boolean(False)})
    for device in devices_of(adapter):
        set_connected(device, False)


def follow(obj: DBusMockObject, iface: str, name: str, value: object, previous: object) -> None:
    """What bluetoothd changes alongside a write.

    A changed Powered or Discoverable has followers and a repeated one none, as adapter.c's property_set_mode returns
    at once when the mode already matches. A DiscoverableTimeout write re-arms the timeout under time_discoverable's
    conditions.
    """

    changed = value != previous
    if iface == ADAPTER_IFACE and name == "Powered" and changed and not value:
        power_off(obj)

    if iface == ADAPTER_IFACE and (name == "DiscoverableTimeout" or (name == "Discoverable" and changed)):
        time_discoverable(obj)

    if iface == DEVICE_IFACE and name == "Blocked" and value:
        set_connected(obj, False)


def fail_if_armed(obj: DBusMockObject, operation: str) -> None:
    failure: Failure | None = obj.failures.pop(operation, None)
    if failure is not None:
        raise error(*failure)


# -- Properties.Set and the rewritten template methods, on adapters and devices present and future --


def set_property(obj: DBusMockObject, interface_name: str, property_name: str, value: object) -> None:
    iface, name = str(interface_name), str(property_name)
    fail_if_armed(obj, "Set " + name)
    refuse_write(obj, iface, name)
    if name == "Alias" and str(value) == "":
        value = dbus.String(alias_fallback(obj.props[iface], iface))

    previous = obj.props.get(iface, {}).get(name)
    DBusMockObject.Set(obj, interface_name, property_name, value)
    if iface == DEVICE_IFACE:
        note_lifetime(obj)
    follow(obj, iface, name, value, previous)


def connect(device: DBusMockObject) -> None:
    if not adapter_of(device).props[ADAPTER_IFACE]["Powered"]:
        raise not_ready()

    set_connected(device, True)


def disconnect(device: DBusMockObject) -> None:
    set_connected(device, False)


def profile_uuid(pattern: str) -> str | None:
    """The folded UUID a pattern names, or None for one bt_name2string (5.87 src/uuid-helper.c:171) refuses.

    One normalisation for the argument and the listed UUIDs. BlueZ compares the argument against a connectable
    profile's remote UUID with strcasecmp (src/device.c find_connectable_service, :2531-2543), so the fold is ASCII
    case alone, over the bytes as C sees them; the fake's listed-UUID shortcut stands in for that.

    Expanding a listed 16-bit hex number is this fake's convenience for a harness: bluetoothd lists the 128-bit form
    itself and expands the argument alone. The page sends the canonical lower-case 128-bit form; the friendly service
    names bt_name2string also takes (a2dp-sink and kin) are left out.
    """

    raw = str(pattern).encode()
    folded = raw.lower().decode()
    if len(raw) == UUID128_LENGTH and all(raw[index] == DASH for index in UUID128_DASHES):
        return folded
    if UUID16.fullmatch(folded):
        return f"{int(folded, 16):08x}" + BASE_UUID_TAIL

    return None


def connect_profile(device: DBusMockObject, pattern: str) -> None:
    """ConnectProfile as device.c answers it; a listed UUID connects the device, as Connect does here."""

    uuid = profile_uuid(pattern)
    if uuid is None:
        raise error(*PROFILE_NOT_A_UUID)
    if not adapter_of(device).props[ADAPTER_IFACE]["Powered"]:
        raise error(*PROFILE_ADAPTER_OFF)
    if uuid not in {profile_uuid(str(listed)) for listed in device.props[DEVICE_IFACE]["UUIDs"]}:
        raise error(*PROFILE_UNAVAILABLE)

    set_connected(device, True)


def start_discovery(adapter: DBusMockObject) -> None:
    props = adapter.props[ADAPTER_IFACE]
    if not props["Powered"]:
        raise not_ready()

    if props["Discovering"]:
        raise error("org.bluez.Error.InProgress", "Operation already in progress")

    set_discovering(adapter, True)


def stop_discovery(adapter: DBusMockObject) -> None:
    props = adapter.props[ADAPTER_IFACE]
    if not props["Powered"]:
        raise not_ready()

    if not props["Discovering"]:
        raise error("org.bluez.Error.Failed", "No discovery started")

    set_discovering(adapter, False)


def remove_device(adapter: DBusMockObject, path: str) -> None:
    # bluetoothd compares object paths case-insensitively and only among the receiving adapter's devices.
    wanted = str(path).lower()
    device = next((obj for obj in devices_of(adapter) if obj.path.lower() == wanted), None)
    if device is None:
        raise error("org.bluez.Error.DoesNotExist", "Does Not Exist")

    if not adapter.props[ADAPTER_IFACE]["Powered"]:
        raise not_ready()

    remove(device)


def replace_code(obj: DBusMockObject, iface: str, name: str, code: Callable[..., object]) -> None:
    """Put new code behind a template method; mock_method reads the code slot on every call, so the dispatch entry stays."""

    in_signature, out_signature, _old, dbus_method = obj.methods[iface][name]
    obj.methods[iface][name] = (in_signature, out_signature, code, dbus_method)


def hook(obj: DBusMockObject) -> None:
    """Give an adapter or device its pending failures, its Properties.Set and the rewritten methods."""

    obj.failures = {}
    obj.AddMethod(dbus.PROPERTIES_IFACE, "Set", "ssv", "", set_property)
    if ADAPTER_IFACE in obj.props:
        obj.nearby_tick = None
        obj.nearby_expiry = None
        obj.nearby_added = 0
        obj.nearby_expire_ms = 0
        obj.discoverable_timer = None
        obj.discoverable_deadline = None
        replace_code(obj, ADAPTER_IFACE, "StartDiscovery", start_discovery)
        replace_code(obj, ADAPTER_IFACE, "StopDiscovery", stop_discovery)
        replace_code(obj, ADAPTER_IFACE, "RemoveDevice", remove_device)
    if DEVICE_IFACE in obj.props:
        obj.temporary = True
        obj.nearby = False
        publish(obj, DEVICE_IFACE, bonding_properties(obj.props[DEVICE_IFACE]))
        replace_code(obj, DEVICE_IFACE, "Connect", connect)
        replace_code(obj, DEVICE_IFACE, "Disconnect", disconnect)
        replace_code(obj, DEVICE_IFACE, "ConnectProfile", connect_profile)


def drop_misplaced_root_methods(root_obj: DBusMockObject) -> None:
    """Take the template's module-level methods off the root's method table.

    dbusmock registers a template's decorated functions (Connect, Pair, StartDiscovery, RegisterAgent) on the object
    it loads the template into, /, under their own interfaces, so / introspected as a Device1 of three methods. A
    bridge channel that watched the bus from / then answered the page's ConnectProfile as unknown.
    """

    for iface in [name for name in root_obj.methods if name.startswith(BLUEZ + ".") and name != BLUEZ_MOCK_IFACE]:
        del root_obj.methods[iface]


def replace_method(obj: DBusMockObject, iface: str, name: str, wrapper: Callable[..., object]) -> None:
    """Swap a mocked method for a real dbus-python handler; dbusmock dispatches through this table."""

    wrapper.__name__ = name
    obj.methods[iface][name] = (wrapper._dbus_in_signature, wrapper._dbus_out_signature, None, wrapper)


@dbus.service.method(BLUEZ_MOCK_IFACE, in_signature="ss", out_signature="")
def connect_device(_root: DBusMockObject, adapter_name: str, address: str) -> None:
    device = device_of(adapter_name, address)
    if device.props[DEVICE_IFACE]["Blocked"]:
        publish(device, DEVICE_IFACE, {"Blocked": dbus.Boolean(False)})
    set_connected(device, True)


@dbus.service.method(BLUEZ_MOCK_IFACE, in_signature="ss", out_signature="")
def disconnect_device(_root: DBusMockObject, adapter_name: str, address: str) -> None:
    set_connected(device_of(adapter_name, address), False)


@dbus.service.method(BLUEZ_MOCK_IFACE, in_signature="ss", out_signature="")
def block_device(_root: DBusMockObject, adapter_name: str, address: str) -> None:
    device = device_of(adapter_name, address)
    if not device.props[DEVICE_IFACE]["Blocked"]:
        publish(device, DEVICE_IFACE, {"Blocked": dbus.Boolean(True)})
    set_connected(device, False)


def wrap_root_methods(root_obj: DBusMockObject) -> None:
    """Put the hooks behind the template's creating and removing helpers on /, which keep their own handlers.

    A template method is dispatched straight to its handler (the tuple's last element), not through mock_method.
    """

    add_adapter_template = root_obj.methods[BLUEZ_MOCK_IFACE]["AddAdapter"][3]
    add_device_template = root_obj.methods[BLUEZ_MOCK_IFACE]["AddDevice"][3]
    remove_adapter_with_devices_template = root_obj.methods[BLUEZ_MOCK_IFACE]["RemoveAdapterWithDevices"][3]

    @dbus.service.method(BLUEZ_MOCK_IFACE, in_signature="ss", out_signature="s")
    def add_adapter(manager: DBusMockObject, adapter_name: str, system_name: str) -> str:
        path = add_adapter_template(manager, adapter_name, system_name)
        hook(objects[path])
        return path

    @dbus.service.method(BLUEZ_MOCK_IFACE, in_signature="sss", out_signature="s")
    def add_device(manager: DBusMockObject, adapter_name: str, address: str, alias: str) -> str:
        path = add_device_template(manager, adapter_name, address, alias)
        hook(objects[path])
        return path

    @dbus.service.method(BLUEZ_MOCK_IFACE, in_signature="s", out_signature="")
    def remove_adapter_with_devices(manager: DBusMockObject, adapter_name: str) -> None:
        adapter = adapter_named(adapter_name)
        stop_clocks(adapter)
        stop_discoverable_timer(adapter)
        for device in devices_of(adapter):
            remove(device)
        remove_adapter_with_devices_template(manager, adapter_name)

    pair_device_template = root_obj.methods[BLUEZ_MOCK_IFACE]["PairDevice"][3]

    @dbus.service.method(BLUEZ_MOCK_IFACE, in_signature="ss", out_signature="")
    def pair_device(obj: DBusMockObject, adapter_name: str, address: str) -> None:
        pair_device_template(obj, adapter_name, address)
        device = device_of(adapter_name, address)
        if not device.props[DEVICE_IFACE]["Bonded"]:
            publish(device, DEVICE_IFACE, {"Bonded": dbus.Boolean(True)})

    # A completed pairing stores keys, and bluetoothd sets Bonded as they arrive (adapter.c's new_link_key_callback and
    # new_long_term_key_callback, through device.c's device_set_bonded, which returns early once bonded). The template's
    # Pair reaches PairDevice through the class attribute dbusmock set, a bus caller through the table: both get it.
    type(root_obj).PairDevice = pair_device
    replace_method(root_obj, BLUEZ_MOCK_IFACE, "PairDevice", pair_device)
    replace_method(root_obj, BLUEZ_MOCK_IFACE, "AddAdapter", add_adapter)
    replace_method(root_obj, BLUEZ_MOCK_IFACE, "AddDevice", add_device)
    replace_method(root_obj, BLUEZ_MOCK_IFACE, "RemoveAdapterWithDevices", remove_adapter_with_devices)
    replace_method(root_obj, BLUEZ_MOCK_IFACE, "ConnectDevice", connect_device)
    replace_method(root_obj, BLUEZ_MOCK_IFACE, "DisconnectDevice", disconnect_device)
    replace_method(root_obj, BLUEZ_MOCK_IFACE, "BlockDevice", block_device)


# -- the test-only surface on /org/bluez -------------------------------------------------


def add_fixture_set(manager: DBusMockObject, adapter_name: str) -> list[str]:
    return [
        add_device_full(manager, adapter_name, address, alias, properties) for address, alias, properties in FIXTURES
    ]


def add_battery(_manager: DBusMockObject, path: str, percentage: int, source: str) -> None:
    device = device_at(path)
    battery: Properties = {"Percentage": dbus.Byte(percentage)}
    if source:
        battery["Source"] = dbus.String(source)

    if BATTERY_IFACE in device.props:
        publish(device, BATTERY_IFACE, battery, [name for name in ("Source",) if name not in battery])
        return

    device.props[BATTERY_IFACE] = battery
    root().EmitSignal(
        OBJECT_MANAGER_IFACE, "InterfacesAdded", "oa{sa{sv}}", [dbus.ObjectPath(device.path), {BATTERY_IFACE: battery}]
    )


def remove_battery(_manager: DBusMockObject, path: str) -> None:
    device = device_at(path)
    if BATTERY_IFACE not in device.props:
        raise error(BLUEZ_MOCK_IFACE + ".NoSuchBattery", f"No battery at {path}")

    del device.props[BATTERY_IFACE]
    root().EmitSignal(OBJECT_MANAGER_IFACE, "InterfacesRemoved", "oas", [dbus.ObjectPath(device.path), [BATTERY_IFACE]])


def set_rssi(_manager: DBusMockObject, path: str, rssi: int) -> None:
    publish(device_at(path), DEVICE_IFACE, {"RSSI": dbus.Int16(rssi)})


def clear_rssi(_manager: DBusMockObject, path: str) -> None:
    drop_scan_properties(device_at(path))


def expire_device(_manager: DBusMockObject, path: str) -> None:
    device = device_at(path)
    if device.props[DEVICE_IFACE]["Connected"] or not temporary(device):
        raise invalid(f"{path} is connected, or was paired, connected or blocked: bluetoothd keeps it")

    remove(device)


def arm_method(obj: DBusMockObject, iface: str, name: str) -> None:
    """Put the armed check in front of the method's code; mock_method reads the code slot on every call."""

    code = obj.methods[iface][name][2]
    if getattr(code, "arms", None) is not None:
        return

    def guarded(target_obj: DBusMockObject, *args: object) -> object:
        fail_if_armed(target_obj, name)
        return code(target_obj, *args) if callable(code) else None

    guarded.arms = name
    replace_code(obj, iface, name, guarded)


def fail_next(_manager: DBusMockObject, path: str, operation: str, error_name: str, message: str) -> None:
    obj, iface = target(path)
    operation = str(operation)
    methods = sorted(set(obj.methods[iface]) - PAIRING_METHODS)
    writes = ["Set " + name for name in sorted(WRITABLE[iface])]

    if operation in methods:
        arm_method(obj, iface, operation)
    elif operation not in writes:
        raise invalid(f"{operation} is not an operation of {iface}; one of " + ", ".join(methods + writes))

    obj.failures[operation] = (str(error_name), str(message))


def set_adapter_property(_manager: DBusMockObject, adapter_name: str, name: str, value: object) -> None:
    adapter = adapter_named(adapter_name)
    name = str(name)
    value = typed(ADAPTER_TYPES, ADAPTER_IFACE, name, value)

    if name == "Discovering":
        set_discovering(adapter, bool(value))
        return

    previous = adapter.props[ADAPTER_IFACE].get(name)
    publish(adapter, ADAPTER_IFACE, {name: value})
    follow(adapter, ADAPTER_IFACE, name, value, previous)


def arm_nearby(_manager: DBusMockObject, count: int, delay_ms: int, expire_ms: int) -> None:
    if not 1 <= int(count) <= NEARBY_LIMIT or int(delay_ms) < 1 or int(expire_ms) < 1:
        raise invalid(f"count must be 1 to {NEARBY_LIMIT}, delay_ms and expire_ms at least 1")

    manager().nearby = Arming(int(count), int(delay_ms), int(expire_ms))
    for adapter in adapters():
        if adapter.props[ADAPTER_IFACE]["Discovering"]:
            start_nearby(adapter)


def disarm_nearby(_manager: DBusMockObject) -> None:
    manager().nearby = None
    for adapter in adapters():
        stop_clock(adapter, "nearby_tick")


def discoverable_deadline(_manager: DBusMockObject, adapter_name: str) -> float:
    """A test's read of the armed discoverable timeout: the monotonic time it fires at, or -1 with none armed."""

    deadline = adapter_named(adapter_name).discoverable_deadline

    return -1.0 if deadline is None else float(deadline)


def install(bluez: DBusMockObject) -> None:
    """Install the device methods on the mock's /org/bluez object; runs inside the mock process.

    Args:
        bluez: the mock object at /org/bluez, the AgentManager1 of the bluez5 template.
    """

    if getattr(bluez, "devices_installed", False):
        return

    bluez.devices_installed = True
    bluez.nearby = None
    wrap_root_methods(root())
    drop_misplaced_root_methods(root())
    for obj in list(objects.values()):
        if ADAPTER_IFACE in obj.props or DEVICE_IFACE in obj.props:
            hook(obj)

    bluez.AddMethods(
        BLUEZ_MOCK_IFACE,
        [
            ("AddDeviceFull", "sssa{sv}", "s", add_device_full),
            ("AddFixtureSet", "s", "as", add_fixture_set),
            ("AddBattery", "sys", "", add_battery),
            ("RemoveBattery", "s", "", remove_battery),
            ("SetRSSI", "sn", "", set_rssi),
            ("ClearRSSI", "s", "", clear_rssi),
            ("ExpireDevice", "s", "", expire_device),
            ("FailNext", "ssss", "", fail_next),
            ("SetAdapterProperty", "ssv", "", set_adapter_property),
            ("ArmNearby", "uuu", "", arm_nearby),
            ("DisarmNearby", "", "", disarm_nearby),
            ("DiscoverableDeadline", "s", "d", discoverable_deadline),
        ],
    )


def main() -> int:
    """Have the running mock load this file as a module, the way it loads a template, and run install() there once."""

    bus = dbus.SystemBus()
    manager = bus.get_object(BLUEZ, MANAGER_PATH)
    code = (
        "from pathlib import Path\n"
        "from dbusmock.mockobject import load_module_from_path\n"
        f"load_module_from_path(Path({str(Path(__file__).resolve())!r}), 'fake_bluez_devices').install(self)\n"
    )

    dbus.Interface(manager, MOCK_IFACE).AddMethod(BLUEZ_MOCK_IFACE, "InstallDeviceHooks", "", "", code)
    dbus.Interface(manager, BLUEZ_MOCK_IFACE).InstallDeviceHooks()

    return 0


if __name__ == "__main__":
    sys.exit(main())
