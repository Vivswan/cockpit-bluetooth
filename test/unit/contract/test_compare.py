"""compare.py's verdicts: the named difference, the skipped scenario, the missing or unrecorded fresh file, the order.

What would drift silently: a difference the comparison swallows, a missing fresh file passing as a match, a new BlueZ
version judged green against nothing, or 5.9 sorting after 5.83. Run: uv run pytest test/unit/contract/test_compare.py -q
"""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

try:
    import dbus
except ImportError as import_error:  # the uv environment and the containers have it; elsewhere the class skips
    dbus = None
    MISSING = str(import_error)
else:  # the code under test imports after the dependency, so its own import error fails the file
    from compare import compare, judge, newest, version_key

    MISSING = ""

RECORDED = {
    "power": {"Powered": True, "Discoverable": False, "Discoverable before off": True, "Pairable": True, "Class": 0},
    "alias": {"Alias set": True},
    "rfkill": {"available": False, "reason": "no rfkill switch for hci0"},
}


def write_recording(directory: Path, version: str, scenarios: dict) -> Path:
    path = directory / f"bluez-{version}.json"
    path.write_text(json.dumps({"bluez": version, "scenarios": scenarios}))
    return path


def verdict(fresh: Path, recordings: Path) -> tuple[bool, list[str]]:
    """The verdict judge returns and the lines it printed."""

    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        matched = judge(fresh, recordings)

    return matched, out.getvalue().splitlines()


@unittest.skipIf(dbus is None, f"needs dbus-python: {MISSING}")
class Comparisons(unittest.TestCase):
    def test_a_difference_names_scenario_and_question_and_an_unavailable_scenario_is_skipped(self) -> None:
        # the shared scenario: one changed answer, one question on each side alone, and the JSON types that Python's ==
        # would merge (true and 1, false and 0)
        fresh = {
            "power": {"Powered": True, "Discoverable": True, "Powered on again": True, "Pairable": 1, "Class": False},
            "rfkill": {"Powered under the block": False},
            "device": {"Paired": False},
        }
        comparison = compare(RECORDED, fresh)
        self.assertEqual(
            [str(difference) for difference in comparison.differences],
            [
                'alias / (scenario): recorded "present", fresh "absent"',
                'device / (scenario): recorded "absent", fresh "present"',
                "power / Class: recorded 0, fresh false",
                "power / Discoverable: recorded false, fresh true",
                "power / Discoverable before off: recorded true, fresh null",
                "power / Pairable: recorded true, fresh 1",
                "power / Powered on again: recorded null, fresh true",
            ],
        )
        self.assertEqual(comparison.skipped, {"rfkill": "no rfkill switch for hci0"})

    def test_versions_order_as_numbers(self) -> None:
        names = ["bluez-5.100.json", "bluez-5.9.json", "bluez-6.0.json", "bluez-5.83.json"]
        self.assertEqual(
            [path.name for path in sorted(map(Path, names), key=version_key)],
            ["bluez-5.9.json", "bluez-5.83.json", "bluez-5.100.json", "bluez-6.0.json"],
        )
        with tempfile.TemporaryDirectory() as directory:
            for version in ("5.9", "5.83"):
                write_recording(Path(directory), version, RECORDED)
            self.assertEqual(newest(Path(directory)).name, "bluez-5.83.json")

    def test_a_missing_fresh_file_and_a_version_without_a_recording_fail_by_name(self) -> None:
        with (
            tempfile.TemporaryDirectory() as committed,
            tempfile.TemporaryDirectory() as artifact,
            tempfile.TemporaryDirectory() as refreshed,
        ):
            write_recording(Path(committed), "5.85", RECORDED)
            same = write_recording(Path(artifact), "5.85", RECORDED)
            newer = write_recording(Path(artifact), "5.87", RECORDED)
            changed = write_recording(Path(refreshed), "5.85", {**RECORDED, "alias": {"Alias set": False}})
            missing = Path(artifact) / "result" / "contract" / "bluez-*.json"

            self.assertEqual(
                verdict(same, Path(committed)),
                (True, ["::notice::contract scenario rfkill skipped: no rfkill switch for hci0"]),
            )
            self.assertEqual(
                verdict(newer, Path(committed)),
                (
                    False,
                    [
                        "::error::no committed recording for BlueZ 5.87; take bluez-5.87.json from the artifact and commit it as test/contract/recordings/bluez-5.87.json",
                        "::notice::contract scenario rfkill skipped: no rfkill switch for hci0",
                    ],
                ),
            )
            self.assertEqual(
                verdict(changed, Path(committed)),
                (
                    False,
                    [
                        "::notice::contract scenario rfkill skipped: no rfkill switch for hci0",
                        "::error::contract bluez-5.85.json against bluez-5.85.json: alias / Alias set: recorded true, fresh false",
                        "::error::bluez-5.85.json stays in the artifact for whoever commits the refresh",
                    ],
                ),
            )
            self.assertEqual(
                verdict(missing, Path(committed)),
                (
                    False,
                    [f"::error::no fresh recording at {missing}: the run that should have recorded one uploaded none"],
                ),
            )
