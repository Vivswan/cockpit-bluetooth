"""Loads src/pairing/agent.py as a module for the unit suites; the helper is a script, not a package."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path
from types import ModuleType

AGENT_SOURCE = Path(__file__).resolve().parents[3] / "src" / "pairing" / "agent.py"


def load_agent_module() -> ModuleType:
    """Import the helper's source as the module cockpit_bluetooth_agent."""

    spec = importlib.util.spec_from_file_location("cockpit_bluetooth_agent", AGENT_SOURCE)
    module = importlib.util.module_from_spec(spec)
    # dataclasses resolve the module's postponed annotations through sys.modules.
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)

    return module
