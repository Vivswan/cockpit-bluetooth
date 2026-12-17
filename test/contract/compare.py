#!/usr/bin/python3
"""Compare fresh recordings with the committed one of their BlueZ version; a difference names the scenario and question.

    python3 test/contract/compare.py <fresh recording>.json [<another>.json ...]

The committed recordings sit under recordings/ beside this file. Per fresh file: one ::error:: line per difference,
one ::notice:: per scenario a side recorded as unavailable; exit 1 when anything differs or a fresh file's version
has no committed recording. test/unit/contract/test_contract.py runs the same comparison with the fake's answers as
the fresh side.
"""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path

from runner import Answer, Answers, Recording, Tree

RECORDINGS = Path(__file__).resolve().parent / "recordings"
RECORDING_NAME = "bluez-{version}.json"


@dataclass(frozen=True)
class Difference:
    """One question the two sides answered differently; None on a side means the side never asked it.

    Attributes:
        scenario: the scenario's name.
        question: the question, or "(scenario)" when one side lacks the whole scenario.
        recorded: the committed recording's answer.
        fresh: the fresh side's answer.
    """

    scenario: str
    question: str
    recorded: Answer | None
    fresh: Answer | None

    def __str__(self) -> str:
        return (
            f"{self.scenario} / {self.question}: recorded {json.dumps(self.recorded)}, fresh {json.dumps(self.fresh)}"
        )


@dataclass(frozen=True)
class Comparison:
    """What differs, and which scenarios were left out because a side could not run them.

    Attributes:
        differences: every differing answer, by scenario then question.
        skipped: scenario -> the reasons the sides gave.
    """

    differences: list[Difference]
    skipped: dict[str, str]


def same(recorded: Answer | None, fresh: Answer | None) -> bool:
    """Whether two answers are the same JSON value: true and 1 differ, as do [true] and [1], unlike Python's ==."""

    return json.dumps(recorded, sort_keys=True) == json.dumps(fresh, sort_keys=True)


def unavailable(answers: Answers) -> str | None:
    """The reason a side could not run the scenario, or None when it answered."""

    if answers.get("available") is False:
        return str(answers.get("reason", "no reason given"))

    return None


def compare(recorded: Tree, fresh: Tree) -> Comparison:
    """Every answer that differs between the two trees; a scenario unavailable on either side is skipped and named."""

    differences: list[Difference] = []
    skipped: dict[str, str] = {}
    for scenario in sorted(recorded.keys() | fresh.keys()):
        if scenario not in recorded or scenario not in fresh:
            recorded_side = "present" if scenario in recorded else "absent"
            fresh_side = "present" if scenario in fresh else "absent"
            differences.append(Difference(scenario, "(scenario)", recorded_side, fresh_side))
            continue

        reasons = [reason for reason in map(unavailable, (recorded[scenario], fresh[scenario])) if reason is not None]
        if reasons:
            skipped[scenario] = "; ".join(dict.fromkeys(reasons))
            continue

        for question in sorted(recorded[scenario].keys() | fresh[scenario].keys()):
            recorded_answer = recorded[scenario].get(question)
            fresh_answer = fresh[scenario].get(question)
            if not same(recorded_answer, fresh_answer):
                differences.append(Difference(scenario, question, recorded_answer, fresh_answer))

    return Comparison(differences, skipped)


def version_key(path: Path) -> tuple[int, ...]:
    """The version in bluez-<version>.json as numbers, so 5.83 sorts after 5.9."""

    return tuple(int(part) for part in path.stem.removeprefix("bluez-").split("."))


def newest(directory: Path = RECORDINGS) -> Path:
    """The committed recording with the highest version."""

    paths = sorted(directory.glob("bluez-*.json"), key=version_key)
    if not paths:
        raise FileNotFoundError(f"no recording under {directory}")

    return paths[-1]


def judge(fresh_path: Path, recordings: Path = RECORDINGS) -> bool:
    """Print one fresh recording's verdict against its committed version; True when it matches a committed one."""

    if not fresh_path.is_file():
        print(f"::error::no fresh recording at {fresh_path}: the run that should have recorded one uploaded none")
        return False

    fresh = Recording.load(fresh_path)
    reference = recordings / RECORDING_NAME.format(version=fresh.bluez)
    missing = not reference.exists()
    if missing:
        print(
            f"::error::no committed recording for BlueZ {fresh.bluez}; take {fresh_path.name} from the artifact and "
            f"commit it as test/contract/recordings/{reference.name}"
        )
        reference = newest(recordings)

    comparison = compare(Recording.load(reference).scenarios, fresh.scenarios)
    for scenario, reasons in comparison.skipped.items():
        print(f"::notice::contract scenario {scenario} skipped: {reasons}")
    for difference in comparison.differences:
        print(f"::error::contract {fresh_path.name} against {reference.name}: {difference}")
    if comparison.differences:
        print(f"::error::{fresh_path.name} stays in the artifact for whoever commits the refresh")

    return not missing and not comparison.differences


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: compare.py <fresh recording>.json [<another>.json ...]", file=sys.stderr)
        return 2

    verdicts = [judge(Path(argument)) for argument in sys.argv[1:]]

    return 0 if all(verdicts) else 1


if __name__ == "__main__":
    sys.exit(main())
