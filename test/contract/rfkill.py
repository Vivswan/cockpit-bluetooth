"""The software block on every Bluetooth radio through util-linux's rfkill, read back after each change.

rfkill exits 0 on a write the kernel refused, so after every block and unblock the switches are listed (rfkill -J).
The change fails unless the selected adapter has a switch and every Bluetooth switch shows the asked state. The
listing is read in the C locale, since rfkill translates its columns otherwise.

Once a block was attempted an unblock is attempted on every path, and a radio still blocked after it fails the run.

No D-Bus here: record.py imports it, and test/unit/contract/test_rfkill.py runs it against a stub rfkill.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from contextlib import contextmanager
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

DEVICE = Path("/dev/rfkill")
COMMAND_TIMEOUT_SECONDS = 10
BLUETOOTH = "bluetooth"


def environment() -> dict[str, str]:
    """The caller's environment with LC_ALL=C, so rfkill's listing says blocked and unblocked in every locale."""

    return {**os.environ, "LC_ALL": "C"}


def switches_read(wanted: str, device: str, env: dict[str, str]) -> None:
    """Fail unless the device (hci0) has a switch and every Bluetooth switch shows the wanted state, blocked or unblocked.

    The kernel keeps a controller whose rfkill registration failed, so the selected adapter is required by name: a
    block the other adapters took tells nothing about it.
    """

    listing = subprocess.run(
        ["rfkill", "-J"], check=True, capture_output=True, text=True, timeout=COMMAND_TIMEOUT_SECONDS, env=env
    )
    switches = [entry for entry in json.loads(listing.stdout)["rfkilldevices"] if entry["type"] == BLUETOOTH]
    if all(entry["device"] != device for entry in switches):
        raise RuntimeError(f"no rfkill switch for {device}: nothing can be observed under a block")

    seen = sorted({str(entry["soft"]) for entry in switches})
    if seen != [wanted]:
        raise RuntimeError(f"rfkill left the Bluetooth switches {seen} where {wanted} was asked")


def soft_block(blocked: bool, device: str) -> None:
    """Set or lift the software block on every Bluetooth radio, and read it back on the device (hci0) and the rest."""

    env = environment()
    action, wanted = ("block", "blocked") if blocked else ("unblock", "unblocked")
    subprocess.run(["rfkill", action, BLUETOOTH], check=True, timeout=COMMAND_TIMEOUT_SECONDS, env=env)
    switches_read(wanted, device, env)


@contextmanager
def soft_blocked(block: Callable[[bool, str], None], device: str) -> Iterator[None]:
    """Block for the body; an unblock is attempted on every way out once a block was, and one that fails ends the run."""

    try:
        block(True, device)
        yield
    finally:
        block(False, device)


def switch() -> Callable[[bool, str], None] | None:
    """soft_block where rfkill is installed and this process may write /dev/rfkill, else None."""

    if shutil.which("rfkill") is None or not os.access(DEVICE, os.W_OK):
        return None

    return soft_block
