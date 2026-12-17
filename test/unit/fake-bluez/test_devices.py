"""The device fake against a real bluez5 mock on a private bus: what dbusmock's template cannot do alone and 10_devices.py adds.

What would drift silently: the D-Bus types AddDeviceFull puts on Device1 (busctl, dbus-python and cockpit's bridge all
read them typed), the signals the page's client keys on (InterfacesAdded, InterfacesRemoved naming every interface,
PropertiesChanged with an invalidated list), Properties.Set staying introspectable (cockpit's bridge finds a method's
signature that way), and bluetoothd's own answers, which the template never gave. Each test names the one it pins.

Needs python-dbusmock and dbus-python, which the harness containers carry; a host without them skips with the reason.
Run: uv run pytest test/unit/fake-bluez -q
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
import unittest
from collections.abc import Callable
from itertools import pairwise
from pathlib import Path

try:
    import dbus
    import dbus.mainloop.glib
    from dbusmock import DBusTestCase, SpawnedMock
    from gi.repository import Gio, GLib

    MISSING = ""
except ImportError as import_error:  # the containers have all three; elsewhere the class below skips
    dbus = None
    DBusTestCase = unittest.TestCase
    MISSING = str(import_error)

ROOT = Path(__file__).resolve().parents[3]
SCRIPTS = ROOT / "test" / "fake-bluez"
BLUEZ = "org.bluez"
ADAPTER = "hci0"
ADAPTER_PATH = "/org/bluez/" + ADAPTER
OTHER_ADAPTER = "hci1"
OTHER_ADAPTER_PATH = "/org/bluez/" + OTHER_ADAPTER
MANAGER_PATH = "/org/bluez"
MOCK_IFACE = "org.bluez.Mock"
OBJECT_MANAGER_IFACE = "org.freedesktop.DBus.ObjectManager"
PROPERTIES_IFACE = "org.freedesktop.DBus.Properties"
INTROSPECTABLE_IFACE = "org.freedesktop.DBus.Introspectable"
ADAPTER_IFACE = "org.bluez.Adapter1"
DEVICE_IFACE = "org.bluez.Device1"
BATTERY_IFACE = "org.bluez.Battery1"
INVALID_ARGUMENTS = MOCK_IFACE + ".InvalidArguments"
UUID_HID_OVER_GATT = "00001812-0000-1000-8000-00805f9b34fb"
UUID_AUDIO_SOURCE = "0000110a-0000-1000-8000-00805f9b34fb"
# the contract's two ConnectProfile patterns (test/contract/scenarios.py); one is_uuid128 passes on shape alone; two
# with a two-byte letter, since is_uuid128 counts UTF-8 bytes: 35 characters in 36 bytes pass, 36 in 37 do not
UNASSIGNED_UUID = "7b0f6fdc-7b42-4a77-9b9d-1f7f0c5d2e11"
NOT_A_UUID = "no-such-profile"
SHAPED_LIKE_A_UUID = "g000110a-0000-1000-8000-00805f9b34fb"
SHAPED_IN_BYTES = "\u00e9000110-0000-1000-8000-00805f9b34fb"
SHAPED_IN_CHARACTERS = "\u00e9000110a-0000-1000-8000-00805f9b34fb"
# The signals the page's client reads, by name and interface.
SIGNALS = (
    ("InterfacesAdded", OBJECT_MANAGER_IFACE),
    ("InterfacesRemoved", OBJECT_MANAGER_IFACE),
    ("PropertiesChanged", PROPERTIES_IFACE),
)
# What the template's AddDevice sets and bluetoothd shows only when the device reported or supports it; AddDeviceFull drops the rest.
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
WAIT_SECONDS = 5.0
QUIET_SECONDS = 0.3
FIRST = "AA:BB:CC:DD:EE:11"
SECOND = "AA:BB:CC:DD:EE:12"
THIRD = "AA:BB:CC:DD:EE:13"
# 00_adapter.py's two example devices, present before every test.
EXAMPLES = ("00:11:22:33:44:01", "00:11:22:33:44:02")
NEARBY_BLOCK = "/dev_AA_BB_CC_DD_EE_2"


def device_path(address: str, adapter_path: str = ADAPTER_PATH) -> str:
    return f"{adapter_path}/dev_" + address.replace(":", "_")


def major(cod: int) -> int:
    """The Class of Device major, bits 8..12 (Assigned Numbers 2.8)."""

    return (int(cod) >> 8) & 0x1F


def minor(cod: int) -> int:
    """The Class of Device minor, bits 2..7 (Assigned Numbers 2.8)."""

    return (int(cod) >> 2) & 0x3F


def category(appearance: int) -> int:
    """The LE Appearance category, bits 6..15 (Assigned Numbers 2.6)."""

    return int(appearance) >> 6


def every(_args: tuple) -> bool:
    """The signal matcher that takes any arguments."""

    return True


def about(path: str) -> Callable[[tuple], bool]:
    """The matcher for an ObjectManager signal about the object at path."""

    return lambda args: str(args[0]) == path


def disconnected(args: tuple) -> bool:
    """A PropertiesChanged that carries Device1.Connected going false."""

    return args[0] == DEVICE_IFACE and "Connected" in args[1] and not args[1]["Connected"]


def discovering_off(args: tuple) -> bool:
    """A PropertiesChanged that carries Adapter1.Discovering going false."""

    return args[0] == ADAPTER_IFACE and "Discovering" in args[1] and not args[1]["Discovering"]


def discoverable_off(args: tuple) -> bool:
    """A PropertiesChanged that carries Adapter1.Discoverable going false."""

    return args[0] == ADAPTER_IFACE and "Discoverable" in args[1] and not args[1]["Discoverable"]


class Signals:
    """Every ObjectManager and Properties signal on the bus since the recorder started, in arrival order.

    Attributes:
        seen: (signal name, object path, arguments) per signal.
    """

    def __init__(self, bus: dbus.bus.BusConnection) -> None:
        self.seen: list[tuple[str, str, tuple]] = []
        for name, iface in SIGNALS:
            bus.add_signal_receiver(self.recorder(name), signal_name=name, dbus_interface=iface, path_keyword="path")

    def recorder(self, name: str) -> Callable[..., None]:
        def record(*args: object, path: str | None = None) -> None:
            self.seen.append((name, str(path), args))

        return record

    def pump(self, seconds: float) -> None:
        """Let the main loop deliver what arrived, for the given time."""

        context = GLib.MainContext.default()
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            context.iteration(False)
            time.sleep(0.01)

    def wait(self, name: str, path: str, matches: Callable[[tuple], bool] = every, times: int = 1) -> tuple:
        """The arguments of the times-th such signal, pumping the loop until it arrives. Fails after WAIT_SECONDS."""

        deadline = time.monotonic() + WAIT_SECONDS
        while True:
            found = [
                args
                for seen_name, seen_path, args in self.seen
                if (seen_name, seen_path) == (name, path) and matches(args)
            ]
            if len(found) >= times:
                return found[times - 1]

            if time.monotonic() > deadline:
                raise AssertionError(f"no {name} number {times} on {path} within {WAIT_SECONDS}s; seen: {self.seen}")

            self.pump(0.01)

    def count(self, name: str, path: str, matches: Callable[[tuple], bool] = every) -> int:
        """How many such signals arrived, after a quiet window so a late one is not missed."""

        self.pump(QUIET_SECONDS)

        return sum(
            1 for seen_name, seen_path, args in self.seen if (seen_name, seen_path) == (name, path) and matches(args)
        )

    def added(self) -> list[tuple[str, list[str]]]:
        """Every InterfacesAdded so far as (object path, interfaces)."""

        return [
            (str(args[0]), sorted(str(iface) for iface in args[1]))
            for name, _path, args in self.seen
            if name == "InterfacesAdded"
        ]


@unittest.skipIf(dbus is None, f"needs python-dbusmock, dbus-python and PyGObject: {MISSING}")
@unittest.skipIf(
    shutil.which("dbus-daemon") is None, "needs dbus-daemon on PATH: python-dbusmock starts the private bus with it"
)
class FakeBluezDevices(DBusTestCase):
    """One bluez5 mock per test with 00_adapter.py and 10_devices.py (run twice, so a second run must change nothing).

    The bus connection is per test too: a signal the previous test's mock sent and nobody dispatched would otherwise
    reach this test's recorder on its first main loop turn.
    """

    @classmethod
    def setUpClass(cls) -> None:
        dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
        cls.start_system_bus()

    def setUp(self) -> None:
        self.dbus_con = self.get_dbus(system_bus=True)
        self.addCleanup(self.dbus_con.close)
        server = SpawnedMock.spawn_with_template("bluez5", {}, stdout=subprocess.DEVNULL)
        self.addCleanup(server.terminate)
        self.root = dbus.Interface(server.obj, MOCK_IFACE)
        for script in ("00_adapter.py", "10_devices.py", "10_devices.py"):
            subprocess.run([sys.executable, str(SCRIPTS / script)], check=True, env=dict(os.environ), timeout=30)

        self.mock = dbus.Interface(self.dbus_con.get_object(BLUEZ, MANAGER_PATH), MOCK_IFACE)
        self.adapter = self.interface(ADAPTER_PATH, ADAPTER_IFACE)
        self.adapter_props = self.interface(ADAPTER_PATH, PROPERTIES_IFACE)
        self.signals = Signals(self.dbus_con)

    def interface(self, path: str, iface: str) -> dbus.Interface:
        return dbus.Interface(self.dbus_con.get_object(BLUEZ, path), iface)

    def props(self, path: str, iface: str = DEVICE_IFACE) -> dict:
        return dict(self.interface(path, PROPERTIES_IFACE).GetAll(iface))

    def add(self, address: str, alias: str, properties: dict, adapter: str = ADAPTER) -> str:
        return str(self.mock.AddDeviceFull(adapter, address, alias, dbus.Dictionary(properties, signature="sv")))

    def managed_paths(self) -> set[str]:
        return {str(path) for path in self.interface("/", OBJECT_MANAGER_IFACE).GetManagedObjects()}

    def nearby_paths(self) -> list[str]:
        return sorted(path for path in self.managed_paths() if NEARBY_BLOCK in path)

    def introspection(self, path: str) -> Gio.DBusNodeInfo:
        return Gio.DBusNodeInfo.new_for_xml(str(self.interface(path, INTROSPECTABLE_IFACE).Introspect()))

    def set_powered(self, powered: bool) -> None:
        self.adapter_props.Set(ADAPTER_IFACE, "Powered", dbus.Boolean(powered))

    def deadline(self) -> float:
        """The fake's armed discoverable deadline, or -1 with none."""

        return float(self.mock.DiscoverableDeadline(ADAPTER))

    def assert_raises_dbus(
        self, name: str, call: Callable[..., object], *args: object
    ) -> dbus.exceptions.DBusException:
        with self.assertRaises(dbus.exceptions.DBusException) as caught:
            call(*args)

        self.assertEqual(caught.exception.get_dbus_name(), name)
        return caught.exception

    def profile_refusals(self, device: dbus.Interface, patterns: tuple[str, ...]) -> dict[str, tuple[str, str]]:
        """Each pattern's ConnectProfile refusal: the error name and its text."""

        answers = {}
        for pattern in patterns:
            with self.assertRaises(dbus.exceptions.DBusException) as caught:
                device.ConnectProfile(pattern)
            answers[pattern] = (caught.exception.get_dbus_name(), caught.exception.get_dbus_message())

        return answers

    def test_add_device_full_lands_typed_and_without_the_template_phone(self) -> None:
        # Plain Python values: dbus-python sends an int as i, a bool as b, so the fake must retype them.
        path = self.add(
            FIRST,
            "Typed one",
            {
                "AddressType": "random",
                "Class": 0x240414,
                "Icon": "audio-speakers",
                "Appearance": 0x0841,
                "UUIDs": [UUID_AUDIO_SOURCE],
                "Paired": True,
                "Bonded": True,
                "Connected": True,
                "Trusted": True,
                "Blocked": False,
                "WakeAllowed": True,
                "LegacyPairing": True,
                "Modalias": "bluetooth:v004Cp0001d0001",
                "RSSI": -60,
                "TxPower": 4,
                "ServicesResolved": True,
            },
        )
        props = self.props(path)

        types = {
            name: type(props[name])
            for name in (
                "Class",
                "Appearance",
                "RSSI",
                "TxPower",
                "Paired",
                "Bonded",
                "Connected",
                "Trusted",
                "Blocked",
                "WakeAllowed",
                "LegacyPairing",
                "ServicesResolved",
            )
        }
        self.assertEqual(
            types,
            {
                "Class": dbus.UInt32,
                "Appearance": dbus.UInt16,
                "RSSI": dbus.Int16,
                "TxPower": dbus.Int16,
                "Paired": dbus.Boolean,
                "Bonded": dbus.Boolean,
                "Connected": dbus.Boolean,
                "Trusted": dbus.Boolean,
                "Blocked": dbus.Boolean,
                "WakeAllowed": dbus.Boolean,
                "LegacyPairing": dbus.Boolean,
                "ServicesResolved": dbus.Boolean,
            },
        )
        self.assertEqual(
            (props["UUIDs"].signature, list(props["UUIDs"]), int(props["RSSI"]), str(props["AddressType"])),
            ("s", [UUID_AUDIO_SOURCE], -60, "random"),
        )
        self.assertEqual(
            [name for name in TEMPLATE_EXTRAS if name in props],
            ["Icon", "Class", "Appearance", "Modalias", "RSSI", "TxPower", "WakeAllowed"],
        )

        added = self.signals.wait("InterfacesAdded", "/", lambda args: str(args[0]) == path)
        self.assertIn(DEVICE_IFACE, added[1])
        changed = self.signals.wait(
            "PropertiesChanged", path, lambda args: args[0] == DEVICE_IFACE and "Class" in args[1]
        )
        self.assertEqual(
            (int(changed[1]["Class"]), sorted(changed[2])),
            (0x240414, ["AdvertisingData", "AdvertisingFlags", "ManufacturerData", "ServiceData"]),
        )

        # The template's Pair reads a hidden attribute, not the property: a device created paired must refuse it.
        self.assert_raises_dbus("org.bluez.Error.AlreadyExists", self.interface(path, DEVICE_IFACE).Pair)

        bare = self.add(SECOND, "Bare one", {})
        bare_props = self.props(bare)
        self.assertEqual([name for name in TEMPLATE_EXTRAS if name in bare_props], [])
        self.assertEqual(
            (str(bare_props["Alias"]), str(bare_props["Name"]), list(bare_props["UUIDs"]), bool(bare_props["Paired"])),
            ("Bare one", "Bare one", [], False),
        )

    def test_add_device_full_refuses_a_name_bluez_has_not_and_the_address(self) -> None:
        for properties in ({"Linked": True}, {"Address": SECOND}):
            with self.subTest(properties=properties):
                exception = self.assert_raises_dbus(INVALID_ARGUMENTS, self.add, FIRST, "Refused one", properties)
                self.assertIn(next(iter(properties)), exception.get_dbus_message())

        self.assertNotIn(device_path(FIRST), self.managed_paths())

    def test_the_root_introspects_without_the_template_s_misplaced_methods(self) -> None:
        # dbusmock registers the template's module-level functions on /, under their interfaces, so / introspected
        # as a Device1 of three methods; a bridge channel that watched from / then answered ConnectProfile as unknown
        path = self.add(FIRST, "Introspected one", {})
        root = self.introspection("/")
        adapter = self.introspection(ADAPTER_PATH)

        misplaced = (DEVICE_IFACE, ADAPTER_IFACE, "org.bluez.AgentManager1")
        self.assertEqual([root.lookup_interface(iface) for iface in misplaced], [None, None, None])
        self.assertIsNone(adapter.lookup_interface(DEVICE_IFACE))
        # the real method-only interfaces stay
        self.assertIsNotNone(self.introspection(MANAGER_PATH).lookup_interface("org.bluez.ProfileManager1"))
        self.assertIsNotNone(adapter.lookup_interface("org.bluez.Media1"))
        self.assertIsNotNone(adapter.lookup_interface(ADAPTER_IFACE).lookup_method("StartDiscovery"))
        self.assertIsNotNone(self.introspection(path).lookup_interface(DEVICE_IFACE).lookup_method("ConnectProfile"))

    def test_set_stays_introspectable_and_writes_land(self) -> None:
        path = self.add(FIRST, "Written one", {"Paired": True})

        for target in (path, ADAPTER_PATH):
            with self.subTest(target=target):
                methods = self.introspection(target).lookup_interface(PROPERTIES_IFACE).methods
                self.assertEqual({method.name for method in methods}, {"Get", "GetAll", "Set"})

        self.interface(path, PROPERTIES_IFACE).Set(DEVICE_IFACE, "Trusted", dbus.Boolean(True))
        changed = self.signals.wait("PropertiesChanged", path, lambda args: "Trusted" in args[1])
        self.assertEqual((bool(changed[1]["Trusted"]), bool(self.props(path)["Trusted"])), (True, True))
        self.assert_raises_dbus(
            DEVICE_IFACE + ".UnknownProperty",
            self.interface(path, PROPERTIES_IFACE).Set,
            DEVICE_IFACE,
            "Linked",
            dbus.Boolean(True),
        )

    def test_set_refuses_what_bluetoothd_refuses(self) -> None:
        path = self.add(FIRST, "Guarded one", {"Paired": True})
        self.mock.AddBattery(path, 50, "")
        device_props = self.interface(path, PROPERTIES_IFACE)

        for iface, name, value in (
            (DEVICE_IFACE, "Connected", dbus.Boolean(True)),
            (BATTERY_IFACE, "Percentage", dbus.Byte(9)),
            (ADAPTER_IFACE, "Discovering", dbus.Boolean(True)),
        ):
            with self.subTest(name=name):
                props = self.adapter_props if iface == ADAPTER_IFACE else device_props
                exception = self.assert_raises_dbus(
                    "org.freedesktop.DBus.Error.PropertyReadOnly", props.Set, iface, name, value
                )
                self.assertIn(name, exception.get_dbus_message())
        self.assertEqual(
            (bool(self.props(path)["Connected"]), int(self.props(path, BATTERY_IFACE)["Percentage"])), (False, 50)
        )

        # an interface the object lacks is dbusmock's refusal (named after the object's interface), not the fake's
        self.assert_raises_dbus(
            "org.bluez.Device1.UnknownInterface", device_props.Set, ADAPTER_IFACE, "Powered", dbus.Boolean(True)
        )

        # The template's adapter carries DiscoverableTimeout 180: discoverable while off is refused until the timeout is 0.
        self.set_powered(False)
        exception = self.assert_raises_dbus(
            "org.bluez.Error.Failed", self.adapter_props.Set, ADAPTER_IFACE, "Discoverable", dbus.Boolean(True)
        )
        self.assertEqual(
            (exception.get_dbus_message(), bool(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discoverable"])),
            ("Not Powered", False),
        )
        self.adapter_props.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(0))
        self.adapter_props.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        self.assertTrue(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discoverable"])

    def test_an_empty_alias_falls_back_to_the_name(self) -> None:
        path = self.add(FIRST, "Named one", {})
        device_props = self.interface(path, PROPERTIES_IFACE)

        device_props.Set(DEVICE_IFACE, "Alias", dbus.String("Nickname"))
        device_props.Set(DEVICE_IFACE, "Alias", dbus.String(""))
        changed = self.signals.wait("PropertiesChanged", path, lambda args: args[1].get("Alias") == "Named one")
        self.assertEqual((str(changed[1]["Alias"]), str(self.props(path)["Alias"])), ("Named one", "Named one"))

        self.adapter_props.Set(ADAPTER_IFACE, "Alias", dbus.String("Workshop box"))
        self.adapter_props.Set(ADAPTER_IFACE, "Alias", dbus.String(""))
        adapter = self.props(ADAPTER_PATH, ADAPTER_IFACE)
        self.assertEqual(str(adapter["Alias"]), str(adapter["Name"]))

    def test_a_device_added_without_an_alias_is_known_by_its_name_else_its_address(self) -> None:
        path = self.add(FIRST, "", {})
        props = self.props(path)
        self.assertEqual(str(props["Alias"]), FIRST.replace(":", "-"))
        self.assertNotIn("Name", props)

        device_props = self.interface(path, PROPERTIES_IFACE)
        device_props.Set(DEVICE_IFACE, "Alias", dbus.String("Nickname"))
        self.assertEqual(str(self.props(path)["Alias"]), "Nickname")
        device_props.Set(DEVICE_IFACE, "Alias", dbus.String(""))
        self.assertEqual(str(self.props(path)["Alias"]), FIRST.replace(":", "-"))

        # a Name given with the empty alias stays and names the device; the signal never lists it as invalidated
        named = self.add(SECOND, "", {"Name": "Watch"})
        changed = self.signals.wait("PropertiesChanged", named, lambda args: "Alias" in args[1])
        self.assertEqual((str(changed[1]["Name"]), str(changed[1]["Alias"])), ("Watch", "Watch"))
        self.assertNotIn("Name", [str(name) for name in changed[2]])
        self.assertEqual(str(self.props(named)["Name"]), "Watch")

    def test_battery_comes_and_goes_as_an_interface(self) -> None:
        path = self.add(FIRST, "Battery one", {"Paired": True, "Connected": True})

        self.mock.AddBattery(path, 77, "HID")
        added = self.signals.wait(
            "InterfacesAdded", "/", lambda args: str(args[0]) == path and BATTERY_IFACE in args[1]
        )
        self.assertEqual(
            (
                type(added[1][BATTERY_IFACE]["Percentage"]),
                int(added[1][BATTERY_IFACE]["Percentage"]),
                str(added[1][BATTERY_IFACE]["Source"]),
            ),
            (dbus.Byte, 77, "HID"),
        )
        self.assertEqual(
            {
                str(name): int(value) if name == "Percentage" else str(value)
                for name, value in self.props(path, BATTERY_IFACE).items()
            },
            {"Percentage": 77, "Source": "HID"},
        )

        self.mock.AddBattery(path, 50, "HID")
        changed = self.signals.wait("PropertiesChanged", path, lambda args: args[0] == BATTERY_IFACE)
        self.signals.pump(QUIET_SECONDS)
        self.assertEqual(
            (int(changed[1]["Percentage"]), self.signals.added()),
            (50, [(path, [DEVICE_IFACE]), (path, [BATTERY_IFACE])]),
        )

        self.mock.AddBattery(path, 25, "")
        unsourced = self.signals.wait(
            "PropertiesChanged", path, lambda args: args[0] == BATTERY_IFACE and "Source" in args[2]
        )
        self.assertEqual(
            (int(unsourced[1]["Percentage"]), list(unsourced[2]), list(self.props(path, BATTERY_IFACE))),
            (25, ["Source"], ["Percentage"]),
        )

        self.mock.RemoveBattery(path)
        removed = self.signals.wait("InterfacesRemoved", "/", lambda args: str(args[0]) == path)
        self.assertEqual(list(removed[1]), [BATTERY_IFACE])
        self.assert_raises_dbus(
            DEVICE_IFACE + ".UnknownInterface", self.interface(path, PROPERTIES_IFACE).GetAll, BATTERY_IFACE
        )
        self.assert_raises_dbus(MOCK_IFACE + ".NoSuchBattery", self.mock.RemoveBattery, path)

    def test_rssi_appears_and_goes_when_discovery_ends(self) -> None:
        path = self.add(FIRST, "Scanned one", {"TxPower": 4})

        self.adapter.StartDiscovery()
        self.mock.SetRSSI(path, -60)
        changed = self.signals.wait("PropertiesChanged", path, lambda args: "RSSI" in args[1])
        self.assertEqual((type(changed[1]["RSSI"]), int(changed[1]["RSSI"]), list(changed[2])), (dbus.Int16, -60, []))

        self.adapter.StopDiscovery()
        invalidated = self.signals.wait("PropertiesChanged", path, lambda args: "TxPower" in args[2])
        self.assertEqual((dict(invalidated[1]), list(invalidated[2])), ({}, ["RSSI", "TxPower"]))
        self.assert_raises_dbus(
            DEVICE_IFACE + ".UnknownProperty", self.interface(path, PROPERTIES_IFACE).Get, DEVICE_IFACE, "RSSI"
        )

        # Discovery ended from outside the page: the same cleanup, Discovering published once.
        self.adapter.StartDiscovery()
        self.mock.SetRSSI(path, -65)
        self.mock.SetAdapterProperty(ADAPTER, "Discovering", False)
        self.signals.wait("PropertiesChanged", path, lambda args: list(args[2]) == ["RSSI"])
        self.assertEqual(
            (
                bool(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discovering"]),
                self.signals.count("PropertiesChanged", ADAPTER_PATH, discovering_off),
            ),
            (False, 2),
        )

        self.mock.SetRSSI(path, -70)
        self.mock.ClearRSSI(path)
        self.signals.pump(QUIET_SECONDS)
        self.assertEqual(
            (
                self.signals.count("PropertiesChanged", path, lambda args: list(args[2]) == ["RSSI"]),
                "RSSI" in self.props(path),
            ),
            (2, False),
        )

        # Nothing left to drop: no signal, as bluetoothd emits none for a device that never had an RSSI.
        before = self.signals.count("PropertiesChanged", path)
        self.mock.ClearRSSI(path)
        self.assertEqual(self.signals.count("PropertiesChanged", path), before)

    def test_fail_next_fires_once_then_the_operation_works(self) -> None:
        path = self.add(FIRST, "Failing one", {"Paired": True})
        device = self.interface(path, DEVICE_IFACE)
        device_props = self.interface(path, PROPERTIES_IFACE)
        profiled = self.add(SECOND, "Failing profile one", {"UUIDs": [UUID_AUDIO_SOURCE]})
        cases = (
            (
                "Connect",
                path,
                "org.bluez.Error.Failed",
                "br-connection-profile-unavailable",
                device.Connect,
                (),
                lambda: self.props(path)["Connected"],
            ),
            (
                "ConnectProfile",
                profiled,
                "org.bluez.Error.NotSupported",
                "Operation is not supported",
                self.interface(profiled, DEVICE_IFACE).ConnectProfile,
                (UUID_AUDIO_SOURCE,),
                lambda: self.props(profiled)["Connected"],
            ),
            (
                "Set Trusted",
                path,
                "org.bluez.Error.NotAuthorized",
                "Not Authorized",
                device_props.Set,
                (DEVICE_IFACE, "Trusted", dbus.Boolean(True)),
                lambda: self.props(path)["Trusted"],
            ),
            (
                "Set Alias",
                path,
                "org.bluez.Error.InvalidArguments",
                "Invalid arguments",
                device_props.Set,
                (DEVICE_IFACE, "Alias", dbus.String("Renamed")),
                lambda: self.props(path)["Alias"] == "Renamed",
            ),
            (
                "StartDiscovery",
                ADAPTER_PATH,
                "org.bluez.Error.NotReady",
                "Resource Not Ready",
                self.adapter.StartDiscovery,
                (),
                lambda: self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discovering"],
            ),
            (
                "Set Powered",
                ADAPTER_PATH,
                "org.bluez.Error.Failed",
                "Not Powered",
                self.adapter_props.Set,
                (ADAPTER_IFACE, "Powered", dbus.Boolean(False)),
                lambda: not self.props(ADAPTER_PATH, ADAPTER_IFACE)["Powered"],
            ),
        )

        # done: the state the operation leaves behind, absent after the refusal and present after the retry
        for operation, target, error_name, message, call, args, done in cases:
            with self.subTest(operation=operation):
                self.mock.FailNext(target, operation, error_name, message)

                exception = self.assert_raises_dbus(error_name, call, *args)
                self.assertEqual((exception.get_dbus_message(), bool(done())), (message, False))

                call(*args)
                self.assertTrue(done())

    def test_fail_next_refuses_pairing_and_unknown_operations(self) -> None:
        path = self.add(FIRST, "Guarded one", {})

        for operation in ("Pair", "CancelPairing", "Set Connected", "Frobnicate"):
            with self.subTest(operation=operation):
                exception = self.assert_raises_dbus(
                    INVALID_ARGUMENTS, self.mock.FailNext, path, operation, "org.bluez.Error.Failed", "x"
                )
                self.assertIn("Set Trusted", exception.get_dbus_message())

        self.assert_raises_dbus(
            MOCK_IFACE + ".NoSuchDevice", self.mock.FailNext, "/org/bluez", "Connect", "org.bluez.Error.Failed", "x"
        )
        self.interface(path, DEVICE_IFACE).Pair()
        self.assertTrue(self.props(path)["Paired"])

    def test_an_armed_failure_dies_with_its_device(self) -> None:
        path = self.add(FIRST, "Passing one", {})
        self.mock.FailNext(path, "Connect", "org.bluez.Error.Failed", "x")
        self.mock.FailNext(path, "Set Alias", "org.bluez.Error.Failed", "x")

        self.mock.ExpireDevice(path)
        self.assertEqual(self.add(FIRST, "Returning one", {}), path)

        self.interface(path, PROPERTIES_IFACE).Set(DEVICE_IFACE, "Alias", dbus.String("Still here"))
        self.interface(path, DEVICE_IFACE).Connect()
        props = self.props(path)
        self.assertEqual((str(props["Alias"]), bool(props["Connected"])), ("Still here", True))

    def test_expiry_follows_the_temporary_flag_bluetoothd_keeps(self) -> None:
        kept = {
            name: self.add(address, name, {})
            for name, address in (("connected", FIRST), ("blocked", SECOND), ("paired", THIRD))
        }
        trusted = self.add("AA:BB:CC:DD:EE:14", "Trusted one", {})

        # Connection and blocking end a device's temporary life for good; their reversal does not bring it back.
        self.interface(kept["connected"], DEVICE_IFACE).Connect()
        self.interface(kept["connected"], DEVICE_IFACE).Disconnect()
        self.interface(kept["blocked"], PROPERTIES_IFACE).Set(DEVICE_IFACE, "Blocked", dbus.Boolean(True))
        self.interface(kept["blocked"], PROPERTIES_IFACE).Set(DEVICE_IFACE, "Blocked", dbus.Boolean(False))
        self.interface(kept["paired"], DEVICE_IFACE).Pair()
        self.interface(trusted, PROPERTIES_IFACE).Set(DEVICE_IFACE, "Trusted", dbus.Boolean(True))

        for name, path in kept.items():
            with self.subTest(name=name):
                self.assert_raises_dbus(INVALID_ARGUMENTS, self.mock.ExpireDevice, path)
                self.assertIn(path, self.managed_paths())

        self.mock.ExpireDevice(trusted)
        self.assertNotIn(trusted, self.managed_paths())
        self.assert_raises_dbus(MOCK_IFACE + ".NoSuchDevice", self.mock.ExpireDevice, trusted)

    def test_the_template_helpers_take_the_same_transitions(self) -> None:
        # Expiry after a connection made by the template's helper, with and without RSSI traffic in between.
        for name, address in (("plain", FIRST), ("scanned", SECOND)):
            path = self.add(address, name, {})
            self.root.ConnectDevice(ADAPTER, address)
            if name == "scanned":
                self.mock.SetRSSI(path, -60)
                self.mock.ClearRSSI(path)
            self.interface(path, DEVICE_IFACE).Disconnect()
            with self.subTest(name=name):
                self.assert_raises_dbus(INVALID_ARGUMENTS, self.mock.ExpireDevice, path)

        # The helpers' disconnections carry the same side effects as Device1.Disconnect.
        unbonded = {"Paired": True, "Bonded": False, "Connected": True, "ServicesResolved": True}
        by_disconnect = self.add(THIRD, "Dropped one", unbonded)
        by_block = self.add("AA:BB:CC:DD:EE:14", "Shut one", unbonded)
        self.root.DisconnectDevice(ADAPTER, THIRD)
        self.root.BlockDevice(ADAPTER, "AA:BB:CC:DD:EE:14")
        after = {
            path: tuple(bool(self.props(path)[name]) for name in ("Connected", "Paired", "ServicesResolved", "Blocked"))
            for path in (by_disconnect, by_block)
        }
        self.assertEqual(after, {by_disconnect: (False, False, False, False), by_block: (False, False, False, True)})

        self.root.ConnectDevice(ADAPTER, "AA:BB:CC:DD:EE:14")
        self.assertEqual(tuple(bool(self.props(by_block)[name]) for name in ("Connected", "Blocked")), (True, False))
        self.assert_raises_dbus(MOCK_IFACE + ".NoSuchDevice", self.root.ConnectDevice, ADAPTER, "AA:BB:CC:DD:EE:99")

    def test_a_private_address_never_becomes_permanent(self) -> None:
        # Top bits 01 of the first octet: a resolvable private address; 11: a static one, bluetoothd's control case.
        resolvable = self.add("42:BB:CC:DD:EE:21", "Passing phone", {"AddressType": "random"})
        static = self.add("C2:BB:CC:DD:EE:22", "Staying tag", {"AddressType": "random"})

        for path in (resolvable, static):
            self.interface(path, DEVICE_IFACE).Connect()
            self.assert_raises_dbus(INVALID_ARGUMENTS, self.mock.ExpireDevice, path)
            self.interface(path, DEVICE_IFACE).Disconnect()

        self.mock.ExpireDevice(resolvable)
        self.assert_raises_dbus(INVALID_ARGUMENTS, self.mock.ExpireDevice, static)
        self.assertEqual((resolvable in self.managed_paths(), static in self.managed_paths()), (False, True))

    def test_removal_names_every_interface_and_stays_within_the_adapter(self) -> None:
        temporary = self.add(FIRST, "Passing one", {"RSSI": -70})
        kept = self.add(SECOND, "Kept one", {"Paired": True})
        self.mock.AddBattery(temporary, 40, "")
        self.mock.AddBattery(kept, 60, "")
        self.root.AddAdapter(OTHER_ADAPTER, "Second box")
        other = self.interface(OTHER_ADAPTER_PATH, ADAPTER_IFACE)

        self.mock.ExpireDevice(temporary)
        removed = self.signals.wait("InterfacesRemoved", "/", lambda args: str(args[0]) == temporary)
        self.assertEqual(
            (sorted(removed[1]), temporary in self.managed_paths()), ([BATTERY_IFACE, DEVICE_IFACE], False)
        )

        # Forgetting is the receiving adapter's, on a powered adapter, by a case-insensitive path; cockpit drops only the
        # interfaces a removal names.
        self.assert_raises_dbus("org.bluez.Error.DoesNotExist", other.RemoveDevice, dbus.ObjectPath(kept))
        self.set_powered(False)
        self.assert_raises_dbus("org.bluez.Error.NotReady", self.adapter.RemoveDevice, dbus.ObjectPath(kept))
        self.assertIn(kept, self.managed_paths())
        self.set_powered(True)
        self.adapter.RemoveDevice(dbus.ObjectPath(kept.lower()))
        forgotten = self.signals.wait("InterfacesRemoved", "/", lambda args: str(args[0]) == kept)
        self.assertEqual((sorted(forgotten[1]), kept in self.managed_paths()), ([BATTERY_IFACE, DEVICE_IFACE], False))
        self.assert_raises_dbus("org.bluez.Error.DoesNotExist", self.adapter.RemoveDevice, dbus.ObjectPath(kept))

        # The template's bulk removal goes the same way.
        bulk = self.add(THIRD, "Bulk one", {"Paired": True}, adapter=OTHER_ADAPTER)
        self.mock.AddBattery(bulk, 10, "")
        self.root.RemoveAdapterWithDevices(OTHER_ADAPTER)
        swept = self.signals.wait("InterfacesRemoved", "/", lambda args: str(args[0]) == bulk)
        self.assertEqual(
            (sorted(swept[1]), bulk in self.managed_paths(), OTHER_ADAPTER_PATH in self.managed_paths()),
            ([BATTERY_IFACE, DEVICE_IFACE], False, False),
        )

    def test_every_fixture_device_is_removable(self) -> None:
        fixtures = [str(path) for path in self.mock.AddFixtureSet(ADAPTER)]
        examples = [device_path(address) for address in EXAMPLES]

        # The page's Forget takes every one of them.
        for path in fixtures + examples:
            with self.subTest(path=path, through="RemoveDevice"):
                self.adapter.RemoveDevice(dbus.ObjectPath(path))
                self.signals.wait("InterfacesRemoved", "/", about(path))
                self.assertNotIn(path, self.managed_paths())

        # Expiry takes the temporary ones; bluetoothd keeps a paired device, and so does the fake.
        fixtures = [str(path) for path in self.mock.AddFixtureSet(ADAPTER)]
        for address in EXAMPLES:
            self.root.AddDevice(ADAPTER, address, "Example again")
        speaker, keyboard, phone, watch, unknown = fixtures
        for path in (watch, unknown, *examples):
            with self.subTest(path=path, through="ExpireDevice"):
                self.mock.ExpireDevice(path)
                self.assertNotIn(path, self.managed_paths())
        for path in (speaker, keyboard, phone):
            with self.subTest(path=path, through="ExpireDevice"):
                self.assert_raises_dbus(INVALID_ARGUMENTS, self.mock.ExpireDevice, path)
                self.assertIn(path, self.managed_paths())

    def test_nearby_devices_come_while_discovering_and_go_after(self) -> None:
        self.mock.ArmNearby(3, 50, 150)
        self.adapter.StartDiscovery()

        paths = [device_path(f"AA:BB:CC:DD:EE:2{index}") for index in range(3)]
        for path in paths:
            self.signals.wait("InterfacesAdded", "/", about(path))
        first = self.props(paths[0])
        self.assertEqual(
            (type(first["RSSI"]), bool(first["Paired"]), str(first["Alias"])), (dbus.Int16, False, "Nearby speaker")
        )
        self.assertEqual([str(self.props(path)["Alias"]) for path in paths[1:]], ["Nearby keyboard", "Nearby phone"])

        # The count holds, and the first arrival's RSSI moved on each of the two later arrivals: three readings, no repeat.
        self.signals.pump(QUIET_SECONDS)
        readings = [
            int(args[1]["RSSI"])
            for name, path, args in self.signals.seen
            if (name, path) == ("PropertiesChanged", paths[0]) and "RSSI" in args[1]
        ]
        self.assertEqual(
            (self.nearby_paths(), len(readings), all(a != b for a, b in pairwise(readings))), (paths, 3, True)
        )

        self.adapter.StopDiscovery()
        for path in paths:
            self.signals.wait("InterfacesRemoved", "/", about(path))
        self.assertEqual(self.nearby_paths(), [])

    def test_disarming_stops_arrivals_and_a_paired_arrival_stays(self) -> None:
        self.mock.ArmNearby(5, 50, 150)
        self.adapter.StartDiscovery()
        for index in range(2):
            self.signals.wait("InterfacesAdded", "/", about(device_path(f"AA:BB:CC:DD:EE:2{index}")))

        self.mock.DisarmNearby()
        present = self.nearby_paths()
        self.signals.pump(QUIET_SECONDS)
        self.assertEqual((self.nearby_paths(), len(present) >= 2), (present, True))

        # The grace period still runs for what came: the paired arrival stays, the others go.
        self.root.PairDevice(ADAPTER, "AA:BB:CC:DD:EE:20")
        self.adapter.StopDiscovery()
        for path in present[1:]:
            self.signals.wait("InterfacesRemoved", "/", about(path))
        self.assertEqual((self.nearby_paths(), bool(self.props(present[0])["Paired"])), ([present[0]], True))

    def test_nearby_clocks_die_with_their_adapter(self) -> None:
        self.mock.ArmNearby(2, 50, 150)
        self.adapter.StartDiscovery()
        self.signals.wait("InterfacesAdded", "/", about(device_path("AA:BB:CC:DD:EE:20")))

        # The adapter goes and comes back at the same path, not discovering: the old clocks must not touch it.
        self.root.RemoveAdapterWithDevices(ADAPTER)
        self.root.AddAdapter(ADAPTER, "Replacement box")
        self.signals.pump(QUIET_SECONDS)
        self.assertEqual(
            (self.nearby_paths(), bool(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discovering"])), ([], False)
        )

    def test_nothing_arrives_while_nothing_is_armed(self) -> None:
        before = self.managed_paths()

        # Checked during the scan too: an arrival that expired after the stop would leave the end state untouched.
        self.adapter.StartDiscovery()
        self.signals.pump(QUIET_SECONDS)
        during = (self.nearby_paths(), self.managed_paths())
        self.adapter.StopDiscovery()
        self.signals.pump(QUIET_SECONDS)

        self.assertEqual(
            (during, self.managed_paths(), self.signals.count("InterfacesAdded", "/")), (([], before), before, 0)
        )

    def test_fixture_set_carries_the_kind_evidence(self) -> None:
        paths = [str(path) for path in self.mock.AddFixtureSet(ADAPTER)]
        self.assertEqual(len(paths), 5)
        speaker, keyboard, phone, watch, unknown = (self.props(path) for path in paths)

        def evidence(props: dict[str, object]) -> dict[str, object]:
            return {name: props[name] for name in ("Class", "Icon", "Appearance") if name in props} | {
                "UUIDs": list(props["UUIDs"])
            }

        self.assertEqual(
            (major(speaker["Class"]), minor(speaker["Class"]), sorted(evidence(speaker))), (4, 5, ["Class", "UUIDs"])
        )
        self.assertEqual(
            evidence(keyboard), {"Appearance": 0x03C1, "Icon": "input-keyboard", "UUIDs": [UUID_HID_OVER_GATT]}
        )
        self.assertEqual(
            (category(keyboard["Appearance"]), str(keyboard["AddressType"]), bool(keyboard["WakeAllowed"])),
            (0x0F, "random", True),
        )
        self.assertEqual(
            (major(phone["Class"]), sorted(evidence(phone)), list(phone["UUIDs"])),
            (2, ["Class", "UUIDs"], [UUID_AUDIO_SOURCE]),
        )
        self.assertEqual(
            (category(watch["Appearance"]), sorted(evidence(watch)), str(watch["AddressType"])),
            (3, ["Appearance", "UUIDs"], "random"),
        )
        self.assertEqual(evidence(unknown), {"UUIDs": []})

    def test_connection_calls_answer_as_bluetoothd(self) -> None:
        path = self.add(FIRST, "Connected one", {"Paired": True})
        device = self.interface(path, DEVICE_IFACE)

        device.Connect()
        device.Connect()
        self.assertEqual(
            (
                bool(self.props(path)["Connected"]),
                self.signals.count("PropertiesChanged", path, lambda args: "Connected" in args[1]),
            ),
            (True, 1),
        )

        device.Disconnect()
        device.Disconnect()
        self.assertEqual(
            (bool(self.props(path)["Connected"]), self.signals.count("PropertiesChanged", path, disconnected)),
            (False, 1),
        )

        # The error name is what the page maps; the text differs between 5.50 and 5.87.
        self.set_powered(False)
        self.assert_raises_dbus("org.bluez.Error.NotReady", device.Connect)
        device.Disconnect()

    def test_disconnection_drops_resolved_services_and_an_unbonded_pairing(self) -> None:
        unbonded = self.add(
            FIRST, "Unbonded one", {"Paired": True, "Bonded": False, "Connected": True, "ServicesResolved": True}
        )
        bonded = self.add(
            SECOND, "Bonded one", {"Paired": True, "Bonded": True, "Connected": True, "ServicesResolved": True}
        )
        legacy = self.add(THIRD, "Legacy one", {"Paired": True, "Connected": True})

        for path in (unbonded, bonded, legacy):
            self.interface(path, DEVICE_IFACE).Disconnect()

        changed = self.signals.wait("PropertiesChanged", unbonded, disconnected)
        self.assertEqual(
            {str(name): bool(value) for name, value in changed[1].items()},
            {"Connected": False, "ServicesResolved": False, "Paired": False},
        )
        after = {
            path: (bool(self.props(path)["Paired"]), bool(self.props(path)["ServicesResolved"]))
            for path in (unbonded, bonded, legacy)
        }
        self.assertEqual(after, {unbonded: (False, False), bonded: (True, False), legacy: (True, False)})

    def test_power_off_ends_discovery_and_connections(self) -> None:
        path = self.add(FIRST, "Connected one", {"Paired": True, "Connected": True})

        self.assertEqual(
            self.assert_raises_dbus("org.bluez.Error.Failed", self.adapter.StopDiscovery).get_dbus_message(),
            "No discovery started",
        )
        self.adapter.StartDiscovery()
        self.assertTrue(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discovering"])
        self.assert_raises_dbus("org.bluez.Error.InProgress", self.adapter.StartDiscovery)

        self.set_powered(False)
        self.signals.wait("PropertiesChanged", ADAPTER_PATH, discovering_off)
        self.signals.wait("PropertiesChanged", path, disconnected)
        self.assertEqual(
            (bool(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Powered"]), bool(self.props(path)["Connected"])),
            (False, False),
        )
        self.assert_raises_dbus("org.bluez.Error.NotReady", self.adapter.StartDiscovery)
        self.assertEqual(
            self.assert_raises_dbus("org.bluez.Error.NotReady", self.adapter.StopDiscovery).get_dbus_message(),
            "Resource Not Ready",
        )

        self.mock.SetAdapterProperty(ADAPTER, "Powered", True)
        self.adapter.StartDiscovery()
        self.root.ConnectDevice(ADAPTER, FIRST)
        self.mock.SetAdapterProperty(ADAPTER, "Powered", False)
        self.assertEqual(
            (bool(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discovering"]), bool(self.props(path)["Connected"])),
            (False, False),
        )

    def test_every_device_carries_bonded_and_cable_pairing_and_a_pairing_bonds(self) -> None:
        """BlueZ 5.85 recorded: a found device always shows Bonded and CablePairing; the fake's pairing keeps Paired through a disconnect only as bonded."""

        # the template's own AddDevice knows neither property; the hook adds them and says so
        example = str(self.root.AddDevice(ADAPTER, FIRST, "Template one"))
        changed = self.signals.wait(
            "PropertiesChanged", example, lambda args: args[0] == DEVICE_IFACE and "CablePairing" in args[1]
        )
        self.assertEqual(
            {str(name): bool(value) for name, value in changed[1].items()}, {"Bonded": False, "CablePairing": False}
        )

        bare = self.add(SECOND, "Bare one", {})
        paired = self.add(THIRD, "Paired one", {"Paired": True})
        unbonded = self.add("AA:BB:CC:DD:EE:14", "Unbonded one", {"Paired": True, "Bonded": False})
        cabled = self.add("AA:BB:CC:DD:EE:15", "Cabled one", {"Paired": True, "CablePairing": True})
        bonding = {
            path: (
                bool(self.props(path)["Paired"]),
                bool(self.props(path)["Bonded"]),
                bool(self.props(path)["CablePairing"]),
            )
            for path in (example, bare, paired, unbonded, cabled)
        }
        self.assertEqual(
            bonding,
            {
                example: (False, False, False),
                bare: (False, False, False),
                paired: (True, True, False),
                unbonded: (True, False, False),
                cabled: (True, True, True),
            },
        )

        # the template's Pair and the mock's PairDevice bond the device, so a disconnect keeps the pairing
        self.interface(bare, DEVICE_IFACE).Pair()
        self.root.PairDevice(ADAPTER, FIRST)
        for path in (bare, example):
            self.root.ConnectDevice(ADAPTER, str(self.props(path)["Address"]))
            self.interface(path, DEVICE_IFACE).Disconnect()
        after = {path: (bool(self.props(path)["Paired"]), bool(self.props(path)["Bonded"])) for path in (bare, example)}
        self.assertEqual(after, {bare: (True, True), example: (True, True)})

    def test_discoverable_goes_with_the_power_under_a_timeout_and_stays_without_one(self) -> None:
        """BlueZ 5.85 recorded: under a timeout, Discoverable is false after power off and still false after power on."""

        adapter = self.adapter_props
        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        self.set_powered(False)
        self.signals.wait("PropertiesChanged", ADAPTER_PATH, discoverable_off)
        props = self.props(ADAPTER_PATH, ADAPTER_IFACE)
        self.assertEqual((bool(props["Powered"]), bool(props["Discoverable"])), (False, False))
        self.set_powered(True)
        props = self.props(ADAPTER_PATH, ADAPTER_IFACE)
        self.assertEqual((bool(props["Powered"]), bool(props["Discoverable"]), self.deadline()), (True, False, -1.0))

        # without a timeout the kernel keeps the flag across the toggle; a timeout written while off arms nothing,
        # power-on arms nothing, a repeated on changes nothing, a timeout write while powered and discoverable arms
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(0))
        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        self.set_powered(False)
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(2))
        self.set_powered(True)
        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        props = self.props(ADAPTER_PATH, ADAPTER_IFACE)
        self.assertEqual((bool(props["Discoverable"]), self.deadline()), (True, -1.0))
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(2))
        self.assertGreater(self.deadline(), 0)
        self.signals.wait("PropertiesChanged", ADAPTER_PATH, discoverable_off, times=2)

        # a repeated Powered=false clears nothing: discoverability kept across a toggle (timeout 0), a timeout written
        # while off, then a second off
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(0))
        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        self.set_powered(False)
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(180))
        self.set_powered(False)
        props = self.props(ADAPTER_PATH, ADAPTER_IFACE)
        self.assertEqual((bool(props["Powered"]), bool(props["Discoverable"])), (False, True))

    def test_the_discoverable_timeout_is_the_kernel_s_sixteen_bit_one(self) -> None:
        """adapter.c hands DiscoverableTimeout to the kernel as 16 bits: 65536 arms no timer yet still clears at power-off."""

        adapter = self.adapter_props
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(65536))
        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        self.assertEqual((bool(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discoverable"]), self.deadline()), (True, -1.0))
        self.set_powered(False)
        self.set_powered(True)
        self.assertFalse(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discoverable"])

        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(65537))
        self.signals.wait("PropertiesChanged", ADAPTER_PATH, discoverable_off, times=2)
        props = self.props(ADAPTER_PATH, ADAPTER_IFACE)
        self.assertEqual((bool(props["Discoverable"]), int(props["DiscoverableTimeout"])), (False, 65537))

    def test_the_discoverable_timeout_ends_it_keeps_its_deadline_and_outlives_a_scan(self) -> None:
        """BlueZ 5.85 recorded: Discoverable is false once DiscoverableTimeout ran out.

        adapter.c keeps a repeated enable's deadline and re-arms on a timeout write.
        """

        adapter = self.adapter_props
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(1))
        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        self.assertTrue(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discoverable"])
        self.signals.wait("PropertiesChanged", ADAPTER_PATH, discoverable_off)
        props = self.props(ADAPTER_PATH, ADAPTER_IFACE)
        self.assertEqual(
            (bool(props["Discoverable"]), int(props["DiscoverableTimeout"]), self.deadline()), (False, 1, -1.0)
        )

        # a repeated on leaves the deadline; a timeout write moves it; 0 disarms it
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(180))
        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        first = self.deadline()
        adapter.Set(ADAPTER_IFACE, "Discoverable", dbus.Boolean(True))
        self.assertEqual(self.deadline(), first)
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(180))
        self.assertGreater(self.deadline(), first)
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(0))
        self.assertEqual((bool(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discoverable"]), self.deadline()), (True, -1.0))

        # an armed scan runs its own clocks: the deadline survives the scan's start and the timeout still ends it
        adapter.Set(ADAPTER_IFACE, "DiscoverableTimeout", dbus.UInt32(1))
        armed = self.deadline()
        self.mock.ArmNearby(1, 50, 30_000)
        self.adapter.StartDiscovery()
        self.assertEqual(self.deadline(), armed)
        self.signals.wait("PropertiesChanged", ADAPTER_PATH, discoverable_off, times=2)
        self.assertEqual(
            (bool(self.props(ADAPTER_PATH, ADAPTER_IFACE)["Discoverable"]), len(self.nearby_paths())), (False, 1)
        )

    def test_connect_profile_answers_as_bluetoothd(self) -> None:
        """BlueZ 5.85 recorded: a pattern that is no UUID is InvalidArguments, an unlisted UUID BREDR.ProfileUnavailable. Texts and check order: 5.87's src/device.c:2879-2897 and :2773-2794, src/error.c:131-135, src/error.h:25-28."""

        invalid = ("org.bluez.Error.InvalidArguments", "br-connection-invalid-argument")
        path = self.add(FIRST, "Audio one", {"UUIDs": [UUID_AUDIO_SOURCE]})
        device = self.interface(path, DEVICE_IFACE)
        unlisted = ("org.bluez.Error.BREDR.ProfileUnavailable", "No more profiles to connect to")
        patterns = (NOT_A_UUID, UNASSIGNED_UUID, SHAPED_LIKE_A_UUID, SHAPED_IN_BYTES, SHAPED_IN_CHARACTERS)
        self.assertEqual(
            self.profile_refusals(device, patterns),
            {
                NOT_A_UUID: invalid,
                UNASSIGNED_UUID: unlisted,
                SHAPED_LIKE_A_UUID: unlisted,
                SHAPED_IN_BYTES: unlisted,
                SHAPED_IN_CHARACTERS: invalid,
            },
        )
        self.assertFalse(self.props(path)["Connected"])

        # one normalisation on both sides: the page's canonical 128-bit form and bt_name2string's hex number, with the
        # 0x and the leading zeros strtoul takes, name the same service as the argument or as the listed UUID
        device.ConnectProfile("110a")
        short = self.add(SECOND, "Short one", {"UUIDs": ["0x0000110A"]})
        self.interface(short, DEVICE_IFACE).ConnectProfile(UUID_AUDIO_SOURCE)
        self.assertEqual([bool(self.props(each)["Connected"]) for each in (path, short)], [True, True])

        # unpowered, the pattern is still checked first and the listed profiles not at all
        self.set_powered(False)
        unpowered = ("org.bluez.Error.NotReady", "br-connection-adapter-not-powered")
        self.assertEqual(
            self.profile_refusals(device, patterns),
            {
                NOT_A_UUID: invalid,
                UNASSIGNED_UUID: unpowered,
                SHAPED_LIKE_A_UUID: unpowered,
                SHAPED_IN_BYTES: unpowered,
                SHAPED_IN_CHARACTERS: invalid,
            },
        )

    def test_blocking_a_device_ends_its_connection(self) -> None:
        path = self.add(FIRST, "Blocked one", {"Paired": True, "Connected": True})

        self.interface(path, PROPERTIES_IFACE).Set(DEVICE_IFACE, "Blocked", dbus.Boolean(True))
        self.signals.wait("PropertiesChanged", path, disconnected)
        props = self.props(path)
        self.assertEqual((bool(props["Blocked"]), bool(props["Connected"])), (True, False))

        self.interface(path, PROPERTIES_IFACE).Set(DEVICE_IFACE, "Blocked", dbus.Boolean(False))
        self.interface(path, DEVICE_IFACE).Connect()
        self.assertTrue(self.props(path)["Connected"])

    def test_set_adapter_property_retypes_and_adds(self) -> None:
        self.mock.SetAdapterProperty(ADAPTER, "DiscoverableTimeout", 30)
        self.mock.SetAdapterProperty(ADAPTER, "PowerState", "on")
        changed = self.signals.wait("PropertiesChanged", ADAPTER_PATH, lambda args: "PowerState" in args[1])
        props = self.props(ADAPTER_PATH, ADAPTER_IFACE)

        self.assertEqual(
            (
                type(props["DiscoverableTimeout"]),
                int(props["DiscoverableTimeout"]),
                str(props["PowerState"]),
                str(changed[1]["PowerState"]),
            ),
            (dbus.UInt32, 30, "on", "on"),
        )
        self.assert_raises_dbus(INVALID_ARGUMENTS, self.mock.SetAdapterProperty, ADAPTER, "Brightness", True)
        self.assert_raises_dbus(MOCK_IFACE + ".NoSuchAdapter", self.mock.SetAdapterProperty, "hci9", "Powered", True)

    def test_a_device_added_through_the_template_is_hooked_too(self) -> None:
        path = str(self.root.AddDevice(ADAPTER, FIRST, "Late one"))
        self.root.ConnectDevice(ADAPTER, FIRST)

        self.interface(path, PROPERTIES_IFACE).Set(DEVICE_IFACE, "Blocked", dbus.Boolean(True))
        self.assertFalse(self.props(path)["Connected"])

        self.mock.FailNext(path, "Set Alias", "org.bluez.Error.Failed", "x")
        self.assert_raises_dbus(
            "org.bluez.Error.Failed",
            self.interface(path, PROPERTIES_IFACE).Set,
            DEVICE_IFACE,
            "Alias",
            dbus.String("y"),
        )


if __name__ == "__main__":
    unittest.main()
