"""Every org.bluez name the contract compares is one the page reads or calls: scenarios.py's PAGE_USES is kept by hand.

What would drift silently: a name the page stopped using staying in the contract, or a name misspelt there, which no run
of the contract would notice since the recording and the fake would agree on it.

A reference is a member access (device.Paired) or a quoted key ("Paired") in the source with its comments stripped
and src/bluez/types.ts left out, since it declares more than the page reads; a one-line translated label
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
    from scenarios import PAGE_USES

    MISSING = ""

SRC = Path(__file__).resolve().parents[3] / "src"
DECLARATIONS = SRC / "bluez" / "types.ts"
# The source files by suffix, each with the comment forms stripped before the search: a mention in a comment is no read.
TYPESCRIPT_COMMENTS = (re.compile(r"/\*.*?\*/", re.DOTALL), re.compile(r"//.*"))
COMMENTS = {
    ".ts": TYPESCRIPT_COMMENTS,
    ".tsx": TYPESCRIPT_COMMENTS,
    ".py": (re.compile(r"#.*"),),
}


def stripped(suffix: str, text: str) -> str:
    """The text without the comments of its language."""

    for comment in COMMENTS[suffix]:
        text = comment.sub("", text)

    return text


def source() -> str:
    """The page's source outside its D-Bus type declarations, comments stripped, as one text."""

    paths = sorted(path for path in SRC.rglob("*") if path.suffix in COMMENTS and path != DECLARATIONS)

    return "\n".join(stripped(path.suffix, path.read_text()) for path in paths)


def referenced(name: str, text: str) -> bool:
    """Whether the text reads or calls the name: a member access or a quoted key, not a one-line _("label") nor a bare word."""

    pattern = re.escape(name)

    return re.search(rf"\.{pattern}\b|(?<!_\()[\"']{pattern}[\"']", text) is not None


@unittest.skipIf(dbus is None, f"needs dbus-python: {MISSING}")
class PageUsesAreReadOrCalled(unittest.TestCase):
    def test_every_interface_method_and_property_the_contract_compares_is_referenced_in_src(self) -> None:
        text = source()
        missing = [iface for iface in PAGE_USES if not referenced(iface, text)]
        for iface, use in PAGE_USES.items():
            missing.extend(
                f"{iface}.{name}" for name in sorted(use.methods | use.properties) if not referenced(name, text)
            )

        self.assertEqual(missing, [])

    def test_a_label_a_misspelling_and_a_comment_are_no_reference(self) -> None:
        text = source()
        # a comment mention is no read: the search sees the source with its comments stripped
        self.assertFalse(referenced("Powered", stripped(".ts", "/* adapter.Powered */ x // adapter.Powered\n")))
        self.assertFalse(referenced("Powered", stripped(".py", '# props["Powered"]\n')))
        # the two labels are in the source as translated UI text, and the properties they resemble are read
        self.assertEqual([bool(re.search(rf"\b{label}\b", text)) for label in ("Block", "Trust")], [True, True])
        self.assertEqual(
            {name: referenced(name, text) for name in ("Blocked", "Block", "Trusted", "Trust", "Pared")},
            {"Blocked": True, "Block": False, "Trusted": True, "Trust": False, "Pared": False},
        )
