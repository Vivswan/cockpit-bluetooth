"""Puts test/contract on the import path, so the suite imports the contract's modules by name as record.py does."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "test" / "contract"))
