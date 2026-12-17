"""The fake's answers to the contract against the newest recording of real bluetoothd.

What would drift silently: the fake answering a question differently from bluetoothd (issue #13's two drifts, Device1
methods on the root and UUIDs replaced after Pair, were of that kind), and a scenario leaving the comparison by turning
unavailable on the fake's side. A difference names the scenario, the question and both answers.

Needs python-dbusmock and dbus-python, which the uv environment and the harness containers carry; a host without them
skips with the reason. Run: uv run pytest test/unit/contract -q
"""

from __future__ import annotations

import importlib.util
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

try:
    import dbus
    from dbusmock import DBusTestCase, SpawnedMock
except ImportError as import_error:  # the uv environment and the containers have both; elsewhere the class skips
    dbus = None
    DBusTestCase = unittest.TestCase
    MISSING = str(import_error)
else:  # the code under test imports after the dependencies, so its own import error fails the file
    from compare import RECORDINGS, compare, newest
    from runner import Environment, Recording, Session, run

    MISSING = ""

ROOT = Path(__file__).resolve().parents[3]
FAKE = ROOT / "test" / "fake-bluez"
# The harness files in their order; one bare adapter stands in for 00_adapter.py's adapter and example devices.
HOOKS = (FAKE / "10_devices.py", FAKE / "20_pairing.py")
ADAPTER = "hci0"
BLUEZ = "org.bluez"
MANAGER_PATH = "/org/bluez"
MOCK_IFACE = "org.bluez.Mock"
# ArmNearby's count, delay_ms and expire_ms: one device per scan, at once, kept as long as bluetoothd keeps a found peer.
NEARBY = (1, 50, 30_000)
# The scenarios the fake cannot run: it has no rfkill switch.
FAKE_CANNOT = {"rfkill"}


def nearby_address() -> str:
    """The address of the first nearby device 10_devices.py brings during a scan, read from the fake itself."""

    spec = importlib.util.spec_from_file_location("fake_bluez_devices", FAKE / "10_devices.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    return module.nearby_address(0)


@unittest.skipIf(dbus is None, f"needs python-dbusmock and dbus-python: {MISSING}")
@unittest.skipIf(
    shutil.which("dbus-daemon") is None, "needs dbus-daemon on PATH: python-dbusmock starts the private bus with it"
)
class FakeAgainstTheRecording(DBusTestCase):
    """One bluez5 mock on a private bus with one bare adapter, the fake's hooks, and one nearby device armed."""

    # every difference is the finding; unittest would otherwise cut the list
    maxDiff = None

    @classmethod
    def setUpClass(cls) -> None:
        cls.start_system_bus()

    def setUp(self) -> None:
        server = SpawnedMock.spawn_with_template("bluez5", {}, stdout=subprocess.DEVNULL)
        self.addCleanup(server.terminate)
        dbus.Interface(server.obj, MOCK_IFACE).AddAdapter(ADAPTER, "Test box")
        for hooks in HOOKS:
            subprocess.run([sys.executable, str(hooks)], check=True, env=dict(os.environ), timeout=30)

        bus = self.get_dbus(system_bus=True)
        self.addCleanup(bus.close)
        dbus.Interface(bus.get_object(BLUEZ, MANAGER_PATH), MOCK_IFACE).ArmNearby(*NEARBY)

    def test_the_fake_answers_as_the_recorded_bluetoothd_did(self) -> None:
        recording = Recording.load(newest(RECORDINGS))
        session = Session(os.environ["DBUS_SYSTEM_BUS_ADDRESS"], Environment(peer_address=nearby_address()))
        comparison = compare(recording.scenarios, run(session))

        self.assertEqual(
            [str(difference) for difference in comparison.differences], [], f"the fake against BlueZ {recording.bluez}"
        )
        self.assertEqual(set(comparison.skipped), FAKE_CANNOT, comparison.skipped)
