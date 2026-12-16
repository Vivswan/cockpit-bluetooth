"""The facts the nightly fuzz run relies on, pinned without touching the running session's profiles."""

from __future__ import annotations

import pytest
from fuzz_profile import FUZZ_EXAMPLES, profile_name, profile_options, replay_command
from hypothesis import settings


def test_the_fuzz_profile_keeps_seeds_live_and_takes_its_example_count_from_iterations() -> None:
    options = profile_options({"ITERATIONS": "7"})

    assert (options["derandomize"], options["max_examples"], options["suppress_health_check"]) == (False, 7, ())
    assert (profile_options({})["max_examples"], profile_name({}), profile_name({"ITERATIONS": "7"})) == (
        FUZZ_EXAMPLES,
        "quick",
        "fuzz",
    )
    assert (settings.get_profile("fuzz").derandomize, settings.get_profile("quick").derandomize) == (False, False)


def test_the_fuzz_marker_is_registered(pytestconfig: pytest.Config) -> None:
    assert any(line.split(":", 1)[0].strip() == "fuzz" for line in pytestconfig.getini("markers"))


def test_the_replay_command_stands_on_its_own_line_with_the_hint_below() -> None:
    command, hint = replay_command("42", 300).split("\n")
    assert command == "SEED=42 ITERATIONS=300 uv run pytest -m fuzz --hypothesis-seed=42"
    assert "explicit example" in hint

    unseeded = replay_command(None, 300).split("\n")
    assert unseeded[0] == "SEED=<n> ITERATIONS=300 uv run pytest -m fuzz --hypothesis-seed=<n>"
    assert "no --hypothesis-seed was given" in unseeded[1]
