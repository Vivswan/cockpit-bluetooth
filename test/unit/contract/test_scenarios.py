"""Every org.bluez name the contract compares is one the page reads or calls: scenarios.py's PAGE_USES is kept by hand.

What would drift silently: a name the page stopped using staying in the contract, or a name misspelt there, which no run
of the contract would notice since the recording and the fake would agree on it.

A reference is a member access on a receiver that names the interface (device.Paired, adapter.Powered) or a quoted
key ("Paired") whose call, or else whose line, names no other interface, in the source with its comments and Python docstrings
stripped and src/bluez/types.ts left out, since it declares more than the page reads; a one-line translated label
(_("Block")) is no reference.

Run: uv run pytest test/unit/contract/test_scenarios.py -q
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

try:
    import dbus
except ImportError as import_error:  # the uv environment and the containers have it; elsewhere the class skips
    dbus = None
    MISSING = str(import_error)
else:  # the code under test imports after the dependency, so its own import error fails the file
    from scenarios import ADAPTER_IFACE, DEVICE_IFACE, PAGE_USES

    MISSING = ""
    BATTERY_IFACE = "org.bluez.Battery1"
    AGENT_MANAGER_IFACE = "org.bluez.AgentManager1"
    # What names a value of each interface in src/: the receiver of a member access, and the words that bind a quoted
    # key to one interface when they sit in its call before it or on its line (none binds to any).
    RECEIVERS = {
        ADAPTER_IFACE: ("adapter", "record"),
        DEVICE_IFACE: ("device",),
        BATTERY_IFACE: ("battery",),
        AGENT_MANAGER_IFACE: (),
    }
    MARKERS = {
        ADAPTER_IFACE: ("Adapter1", "ADAPTER_IFACE", "adapterProps"),
        DEVICE_IFACE: ("Device1", "DEVICE_IFACE", "deviceProps"),
        BATTERY_IFACE: ("Battery1",),
        AGENT_MANAGER_IFACE: ("AgentManager1",),
    }

SRC = Path(__file__).resolve().parents[3] / "src"
DECLARATIONS = SRC / "bluez" / "types.ts"
# The source files by suffix, each with its comment forms (Python's docstrings among them) stripped before the search:
# a mention in a comment is no read.
TYPESCRIPT_COMMENTS = (re.compile(r"/\*.*?\*/", re.DOTALL), re.compile(r"//.*"))
COMMENTS = {
    ".ts": TYPESCRIPT_COMMENTS,
    ".tsx": TYPESCRIPT_COMMENTS,
    ".py": (re.compile(r'"""(?:.|\n)*?"""'), re.compile(r"'''(?:.|\n)*?'''"), re.compile(r"#.*")),
}
QUOTED = "[\"']"
# How far back a quoted key's enclosing call is looked for.
CALL_WINDOW = 2000


def stripped(suffix: str, text: str) -> str:
    """The text without the comments of its language."""

    for comment in COMMENTS[suffix]:
        text = comment.sub("", text)

    return text


def source() -> str:
    """The page's source outside its D-Bus type declarations, comments stripped, as one text."""

    paths = sorted(path for path in SRC.rglob("*") if path.suffix in COMMENTS and path != DECLARATIONS)

    return "\n".join(stripped(path.suffix, path.read_text()) for path in paths)


def enclosing_call(text: str, start: int) -> str:
    """The call the position sits in, from its unmatched "(" to the position; "" when the scan finds none.

    A backward scan over at most CALL_WINDOW characters counts parentheses to find that unmatched one.
    """

    depth = 0
    for index in range(start - 1, max(start - CALL_WINDOW, 0) - 1, -1):
        if text[index] == ")":
            depth += 1
        elif text[index] == "(":
            if depth == 0:
                return text[index:start]
            depth -= 1

    return ""


def line_of(text: str, start: int) -> str:
    begin = text.rfind("\n", 0, start) + 1
    end = text.find("\n", start)

    return text[begin : end if end >= 0 else len(text)]


def bound(text: str, start: int) -> list[str]:
    """The interfaces a quoted key at start is bound to: those its call names before it, else those on its line."""

    for scope in (enclosing_call(text, start), line_of(text, start)):
        found = [iface for iface, markers in MARKERS.items() if any(marker in scope for marker in markers)]
        if found:
            return found

    return []


def referenced(iface: str, name: str, text: str) -> bool:
    """Whether the text reads or calls the interface's name: a bound member access or quoted key, never a bare word."""

    pattern = re.escape(name)
    receivers = "|".join(RECEIVERS[iface])
    if receivers and re.search(rf"\b(?:{receivers})\??\.{pattern}\b", text):
        return True
    for match in re.finditer(rf"(?<!_\(){QUOTED}{pattern}{QUOTED}", text):
        interfaces = bound(text, match.start())
        if not interfaces or iface in interfaces:
            return True

    return False


@unittest.skipIf(dbus is None, f"needs dbus-python: {MISSING}")
class PageUsesAreReadOrCalled(unittest.TestCase):
    def test_every_interface_method_and_property_the_contract_compares_is_referenced_in_src(self) -> None:
        text = source()
        missing = [iface for iface in PAGE_USES if not referenced(iface, iface, text)]
        for iface, use in PAGE_USES.items():
            missing.extend(
                f"{iface}.{name}" for name in sorted(use.methods | use.properties) if not referenced(iface, name, text)
            )

        self.assertEqual(missing, [])

    def test_a_label_a_misspelling_a_comment_and_another_interface_s_read_are_no_reference(self) -> None:
        text = source()
        # a comment or docstring mention is no read: the search sees the source with them stripped
        self.assertFalse(
            referenced(ADAPTER_IFACE, "Powered", stripped(".ts", "/* adapter.Powered */ x // adapter.Powered\n"))
        )
        self.assertFalse(
            referenced(DEVICE_IFACE, "Pair", stripped(".py", '"""Calls device.Pair itself."""\n# device.Pair\n'))
        )
        self.assertTrue(referenced(DEVICE_IFACE, "Pair", stripped(".py", '"""Pairs."""\ndevice.Pair()\n')))
        # the two labels are in the source as translated UI text, and the properties they resemble are read
        self.assertEqual([bool(re.search(rf"\b{label}\b", text)) for label in ("Block", "Trust")], [True, True])
        self.assertEqual(
            {name: referenced(DEVICE_IFACE, name, text) for name in ("Blocked", "Block", "Trusted", "Trust", "Pared")},
            {"Blocked": True, "Block": False, "Trusted": True, "Trust": False, "Pared": False},
        )
        # a multiline call binds its method to the interface argument before it (agent.py's Pair)
        self.assertEqual([referenced(iface, "Pair", text) for iface in (DEVICE_IFACE, ADAPTER_IFACE)], [True, False])
        # a read on a device value is no read of the adapter's property of the same name
        self.assertEqual(
            [referenced(iface, "AddressType", text) for iface in (DEVICE_IFACE, ADAPTER_IFACE)], [True, False]
        )
