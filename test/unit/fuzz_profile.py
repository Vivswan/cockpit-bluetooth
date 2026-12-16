"""The hypothesis profiles the unit suites run under: a quick default, and the nightly fuzz run's.

ITERATIONS, from the environment, picks the fuzz profile and its example count; the seed is the command line's
`--hypothesis-seed`, which the nightly passes. Both profiles derive from hypothesis's default profile with seeds
live and no health check suppressed, so GitHub's CI=true cannot make seeds inert through hypothesis's ci profile.
"""

from __future__ import annotations

from collections.abc import Mapping

from hypothesis import settings

QUICK_EXAMPLES = 25
FUZZ_EXAMPLES = 1000
# Seeds stay live, nothing is suppressed, no deadline flakes a slow machine, and a failure prints its blob.
LIVE = {"derandomize": False, "suppress_health_check": (), "deadline": None, "print_blob": True}


def fuzz_examples(environ: Mapping[str, str]) -> int:
    """How many examples a fuzz property draws: ITERATIONS, or the default when it is unset."""

    return int(environ.get("ITERATIONS", FUZZ_EXAMPLES))


def profile_options(environ: Mapping[str, str]) -> dict[str, object]:
    """The fuzz profile's settings for this environment; no example database, CI has none."""

    return {"max_examples": fuzz_examples(environ), "database": None, **LIVE}


def profile_name(environ: Mapping[str, str]) -> str:
    """Which profile the environment asks for."""

    return "fuzz" if environ.get("ITERATIONS") else "quick"


def register(environ: Mapping[str, str]) -> str:
    """Register both profiles over hypothesis's default one and return the name of the one to load."""

    base = settings.get_profile("default")
    settings.register_profile("quick", parent=base, max_examples=QUICK_EXAMPLES, **LIVE)
    settings.register_profile("fuzz", parent=base, **profile_options(environ))

    return profile_name(environ)


def replay_command(seed: str | None, iterations: int) -> str:
    """What a failed fuzz test prints: how to draw the same examples again."""

    hint = "rerun the explicit example, or use the reproduce_failure blob when one is printed"
    if seed is None:
        command = f"SEED=<n> ITERATIONS={iterations} uv run pytest -m fuzz --hypothesis-seed=<n>"
        return f"{command}\nno --hypothesis-seed was given, so the seed above is open: {hint}"

    return f"SEED={seed} ITERATIONS={iterations} uv run pytest -m fuzz --hypothesis-seed={seed}\n{hint}"
