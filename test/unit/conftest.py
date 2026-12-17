"""Pytest knobs shared by the unit suites: the hypothesis profile for this run, and the replay line a failed fuzz test prints."""

from __future__ import annotations

import os
import sys
from collections.abc import Generator

import pytest
from fuzz_profile import register, replay_command
from hypothesis import settings

settings.load_profile(register(os.environ))

# The suites import src/pairing/agent.py and the fakes as modules: no bytecode cache lands beside the sources.
# pytest's own cache of this file sits under test/unit/__pycache__ (gitignored), written before this line runs.
sys.dont_write_bytecode = True


@pytest.hookimpl(wrapper=True)
def pytest_runtest_makereport(item: pytest.Item) -> Generator[None, pytest.TestReport, pytest.TestReport]:
    """Add the replay command to a failed fuzz test's report, beside hypothesis's example and blob."""

    report = yield
    if report.when == "call" and report.failed and item.get_closest_marker("fuzz") is not None:
        seed = item.config.getoption("--hypothesis-seed")
        report.sections.append(("fuzz replay", replay_command(seed, settings.default.max_examples)))

    return report
