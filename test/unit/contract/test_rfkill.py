"""The rfkill switch against a stub rfkill: every call in the C locale, the listing read back, an unblock always attempted.

What would drift silently: util-linux's rfkill returns 0 on a write the kernel refused, translates the listing's soft
column under a non-English locale, lists nothing for a controller whose rfkill registration failed (the other adapters'
block would then pass for it), and nothing attempts the unblock after a failed read-back unless the cleanup scope holds
the block attempt. Run: uv run pytest test/unit/contract/test_rfkill.py -q
"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from rfkill import soft_block, soft_blocked

# An rfkill that logs each call's arguments and LC_ALL, takes block and unblock without acting, and lists one switch
# per comma-separated device=soft pair in RFKILL_STUB_SWITCHES, or in RFKILL_STUB_AFTER_UNBLOCK once an unblock was asked.
STUB = """#!/bin/sh
printf '%s LC_ALL=%s\\n' "$*" "$LC_ALL" >> "$RFKILL_STUB_LOG"
pairs="$RFKILL_STUB_SWITCHES"
if test -n "$RFKILL_STUB_AFTER_UNBLOCK" && grep -q '^unblock' "$RFKILL_STUB_LOG"; then pairs="$RFKILL_STUB_AFTER_UNBLOCK"; fi
case "$1" in
    -J)
        printf '{"rfkilldevices": ['
        n=0
        for pair in $(printf '%s' "$pairs" | tr , ' '); do
            test $n -gt 0 && printf ', '
            printf '{"id": %d, "type": "bluetooth", "device": "%s", "soft": "%s", "hard": "unblocked"}' $n "${pair%%=*}" "${pair#*=}"
            n=$((n + 1))
        done
        printf ']}\\n'
        ;;
esac
exit 0
"""
DEVICE = "hci0"
C_LOCALE_ORDER = ["block bluetooth LC_ALL=C", "-J LC_ALL=C", "unblock bluetooth LC_ALL=C", "-J LC_ALL=C"]
UNAPPLIED = "rfkill left the Bluetooth switches ['unblocked'] where blocked was asked"
TRANSLATED = "rfkill left the Bluetooth switches ['gesperrt'] where blocked was asked"
MIXED = "rfkill left the Bluetooth switches ['blocked', 'unblocked'] where blocked was asked"
MIXED_UNBLOCK = "rfkill left the Bluetooth switches ['blocked', 'unblocked'] where unblocked was asked"
NO_SWITCH = "no rfkill switch for hci0: nothing can be observed under a block"
NO_SWITCH_HCI12 = "no rfkill switch for hci12: nothing can be observed under a block"


class SoftBlockReadBack(unittest.TestCase):
    """A stub rfkill first on PATH; each case names the device=state pairs the stub lists."""

    def setUp(self) -> None:
        stubs = tempfile.TemporaryDirectory()
        self.addCleanup(stubs.cleanup)
        stub = Path(stubs.name, "rfkill")
        stub.write_text(STUB)
        stub.chmod(0o755)
        self.log = Path(stubs.name, "calls.log")
        self.path = f"{stubs.name}{os.pathsep}{os.environ['PATH']}"

    def listing(self, switches: str, after_unblock: str = "") -> mock._patch_dict:
        """The stub's listing, and the one it gives once an unblock was asked (the same when empty)."""

        environment = {
            "PATH": self.path,
            "RFKILL_STUB_SWITCHES": switches,
            "RFKILL_STUB_AFTER_UNBLOCK": after_unblock,
            "RFKILL_STUB_LOG": str(self.log),
            "LC_ALL": "de_DE.UTF-8",
        }

        return mock.patch.dict(os.environ, environment)

    def calls(self) -> list[str]:
        return self.log.read_text().splitlines()

    def test_an_applied_change_passes_and_every_call_runs_in_the_c_locale(self) -> None:
        with self.listing("hci0=blocked,hci1=blocked"):
            soft_block(True, DEVICE)
        with self.listing("hci0=unblocked,hci1=unblocked"):
            soft_block(False, DEVICE)

        self.assertEqual(self.calls(), C_LOCALE_ORDER)

    def test_an_unapplied_a_translated_a_mixed_a_switchless_and_a_prefix_listing_each_fail_the_change(self) -> None:
        # (listing, the driven device, the refusal): the last row's hci120 is no switch of hci12
        cases = (
            ("hci0=unblocked", DEVICE, UNAPPLIED),
            ("hci0=gesperrt", DEVICE, TRANSLATED),
            ("hci0=blocked,hci1=unblocked", DEVICE, MIXED),
            ("hci1=blocked,hci2=blocked", DEVICE, NO_SWITCH),
            ("hci120=blocked", "hci12", NO_SWITCH_HCI12),
        )
        for switches, device, message in cases:
            with self.subTest(listing=switches, device=device), self.listing(switches):
                with self.assertRaises(RuntimeError) as refused:
                    soft_block(True, device)
                self.assertEqual(str(refused.exception), message)

    def test_a_block_whose_read_back_failed_is_lifted_on_the_way_out(self) -> None:
        # the stub never changes state, so the unblock's own read-back fails too and its error carries the first one
        with (
            self.listing("hci0=blocked,hci1=unblocked"),
            self.assertRaises(RuntimeError) as refused,
            soft_blocked(soft_block, DEVICE),
        ):
            self.fail("the body ran under an unconfirmed block")

        self.assertEqual((str(refused.exception), str(refused.exception.__context__)), (MIXED_UNBLOCK, MIXED))
        self.assertEqual(self.calls(), C_LOCALE_ORDER)

    def test_an_unblock_whose_listing_lost_the_adapter_fails_on_the_way_out(self) -> None:
        confirmed = self.listing("hci0=blocked,hci1=blocked", after_unblock="hci1=unblocked,hci2=unblocked")
        with confirmed, self.assertRaises(RuntimeError) as refused, soft_blocked(soft_block, DEVICE):
            self.assertEqual(self.calls(), C_LOCALE_ORDER[:2])

        self.assertEqual(str(refused.exception), NO_SWITCH)
        self.assertEqual(self.calls(), C_LOCALE_ORDER)
