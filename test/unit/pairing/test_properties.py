"""Properties of the helper's page protocol, drawn by hypothesis: framing, parsing and encoding, with no D-Bus.

The helper runs with no bus and a recording writer, in the state before anything registered; each property names
what it pins. Quick by default; the nightly selects these with `-m fuzz`, ITERATIONS and --hypothesis-seed
(test/unit/fuzz_profile.py).
"""

from __future__ import annotations

import json
import re
from itertools import pairwise
from typing import Any

import pytest
from agent_loader import load_agent_module
from hypothesis import example, given
from hypothesis import strategies as st

agent_module = load_agent_module()

PIN = re.compile(r"\A[A-Za-z0-9]{1,16}\Z")
MAX_PASSKEY = 999_999
MAX_DEADLINE_MS = 55_000
KNOWN_TYPES = frozenset({"hello", "pair", "cancel", "reply", "set-default", "shutdown"})
ANSWERABLE_KINDS = ("request-pin", "request-passkey", "confirm", "authorize", "authorize-service")
# The envelope and the reply shape; an extra field never takes one of these names.
RESERVED_FIELDS = frozenset({"type", "req", "ok", "reason", "pin", "passkey"})
pytestmark = pytest.mark.fuzz


class Recorder:
    """What the agent wrote to the page, and what a framing stub was handed, in order."""

    def __init__(self) -> None:
        self.lines: list[str] = []
        self.handled: list[str] = []

    def write_line(self, text: str) -> None:
        self.lines.append(text)

    def handle_line(self, text: str) -> None:
        self.handled.append(text)

    def messages(self) -> list[dict]:
        return [json.loads(line) for line in self.lines]


def agent_and_recorder() -> tuple[Any, Recorder]:
    """A helper with no bus and no bluetoothd, writing to a recorder: the state before anything registered."""

    recorder = Recorder()

    return agent_module.Agent(None, recorder.write_line), recorder


def expected_lines(data: bytes) -> tuple[list[str], bytes]:
    """What the framing owes the agent for the bytes so far: each complete non-blank line, and the tail kept."""

    *lines, tail = data.split(b"\n")
    texts = [line.decode("utf-8", "replace") for line in lines]

    # The helper decodes first, then drops a blank line: a line of non-ASCII spaces is blank too.
    return [text for text in texts if text.strip()], tail


# -- strategies: the protocol's shapes --------------------------------------------------------

json_values = st.recursive(
    st.none() | st.booleans() | st.integers() | st.floats(allow_nan=False, allow_infinity=False) | st.text(),
    lambda children: st.lists(children) | st.dictionaries(st.text(), children),
    max_leaves=12,
)
pins = st.from_regex(PIN)
passkeys = st.integers(min_value=0, max_value=MAX_PASSKEY)
deadlines = st.integers(min_value=1, max_value=MAX_DEADLINE_MS)
object_paths = st.from_regex(r"\A/org/bluez/hci[0-9]/dev(_[0-9A-F]{2}){6}\Z")
unique_names = st.from_regex(r"\A:1\.[0-9]{1,5}\Z")
ids = st.text()
replies = st.one_of(
    st.fixed_dictionaries({"ok": st.just(True)}),
    st.fixed_dictionaries({"ok": st.just(False), "reason": st.sampled_from(["rejected", "canceled"])}),
    st.fixed_dictionaries({"pin": pins}),
    st.fixed_dictionaries({"passkey": passkeys}),
)
extra_fields = st.dictionaries(st.text().filter(lambda key: key not in RESERVED_FIELDS), json_values, max_size=2)
operations = st.one_of(
    st.fixed_dictionaries({"type": st.just("pair"), "id": ids, "device": st.text()}),
    st.fixed_dictionaries({"type": st.just("cancel"), "id": ids, "device": st.text()}),
    st.fixed_dictionaries({"type": st.just("set-default"), "id": ids, "on": st.booleans()}),
)
hellos = st.fixed_dictionaries({"type": st.just("hello"), "id": ids}, optional={"capability": st.text()})
request_fields = {
    "request-pin": {"deadline_ms": deadlines},
    "display-pin": {"pin": pins},
    "request-passkey": {"deadline_ms": deadlines},
    "display-passkey": {"passkey": passkeys, "entered": st.integers(min_value=0, max_value=6)},
    "confirm": {"passkey": passkeys, "deadline_ms": deadlines},
    "authorize": {"deadline_ms": deadlines},
    "authorize-service": {"uuid": st.text(), "deadline_ms": deadlines},
}
requests = st.one_of(
    *(
        st.fixed_dictionaries(
            {
                "type": st.just("request"),
                "req": ids,
                "kind": st.just(kind),
                "device": object_paths,
                "incoming": st.booleans(),
                **fields,
            }
        )
        for kind, fields in request_fields.items()
    )
)
helper_messages = st.one_of(
    st.fixed_dictionaries(
        {
            "type": st.just("ready"),
            "id": ids,
            "agent_path": st.from_regex(r"\A/org/cockpit/bluetooth/agent[0-9]{1,7}\Z"),
            "unique_name": unique_names,
            "bluez_owner": st.none() | unique_names,
        }
    ),
    requests,
    st.fixed_dictionaries({"type": st.just("request-cancelled"), "req": ids}),
    st.fixed_dictionaries({"type": st.just("paired"), "id": ids, "device": object_paths}),
    st.fixed_dictionaries({"type": st.just("result"), "id": ids}),
    st.fixed_dictionaries({"type": st.just("error"), "id": ids, "name": st.text(), "message": st.text()}),
    st.fixed_dictionaries({"type": st.just("released")}),
    st.fixed_dictionaries({"type": st.just("bluez"), "owner": st.none() | unique_names}),
    st.fixed_dictionaries(
        {"type": st.just("log"), "level": st.sampled_from(["debug", "info", "warn", "error"]), "text": st.text()}
    ),
)


@st.composite
def chunked_lines(draw: st.DrawFn) -> tuple[bytes, list[int]]:
    """Newline-delimited segments, ended or not, with cut points anywhere in the data, lines included."""

    segments = draw(st.lists(st.binary(max_size=40), max_size=8))
    data = b"\n".join(segments) + (b"\n" if draw(st.booleans()) else b"")
    cuts = draw(st.lists(st.integers(min_value=0, max_value=len(data)), max_size=12))

    return data, cuts


@st.composite
def chunked_bytes(draw: st.DrawFn) -> tuple[bytes, list[int]]:
    """Arbitrary bytes with cut points anywhere in them."""

    data = draw(st.binary(max_size=2000))
    cuts = draw(st.lists(st.integers(min_value=0, max_value=len(data)), max_size=20))

    return data, cuts


# -- properties ---------------------------------------------------------------------------------


@example(case=(b"ab\n", [1]))
@example(case=(b"one\n\n  \ntwo", [2, 5, 9]))
@example(case=(b"\xc2\xa0\n\xe2\x80\x83x\n", [1]))
@given(case=st.one_of(chunked_lines(), chunked_bytes()))
def test_framing_hands_over_every_complete_line_once_however_the_bytes_are_chunked(
    case: tuple[bytes, list[int]],
) -> None:
    data, cuts = case
    recorder = Recorder()
    stdin = agent_module.StdinLines(recorder)
    bounds = [0, *sorted(cuts), len(data)]

    for start, end in pairwise(bounds):
        stdin.feed(data[start:end])

    lines, tail = expected_lines(data)
    assert (recorder.handled, stdin.buffer) == (lines, tail)


@example(text='{"type":[]}')
@example(text='{"type":{}}')
@example(text="[]")
@example(text="not json")
@given(text=st.one_of(st.text(), json_values.map(json.dumps)))
def test_a_line_that_is_not_a_message_is_logged_once_and_changes_nothing(text: str) -> None:
    try:
        value = json.loads(text)
    except ValueError:
        value = None
    kind = value.get("type") if isinstance(value, dict) else None
    is_message = isinstance(kind, str) and kind in KNOWN_TYPES
    agent, recorder = agent_and_recorder()

    if is_message:
        return  # a known message is another property's business; the odds of drawing one here are nil
    agent.handle_line(text)

    assert [(m["type"], m["level"]) for m in recorder.messages()] == [("log", "warn")]
    assert (agent.pending, agent.lifecycle.pairs, agent.lifecycle.registration, agent.exit_calls) == (
        {},
        {},
        None,
        None,
    )


@given(message=operations)
def test_an_operation_while_bluetoothd_is_away_is_answered_at_once_with_its_id(message: dict) -> None:
    """Only turning the opt-in off has nothing to wait for: the page never held it, so it is already off."""

    expected_names = {
        "pair": "org.freedesktop.DBus.Error.NameHasNoOwner",
        "cancel": "org.bluez.Error.DoesNotExist",
        "set-default": "org.freedesktop.DBus.Error.NameHasNoOwner",
    }
    agent, recorder = agent_and_recorder()

    agent.handle_line(json.dumps(message))

    if message["type"] == "set-default" and not message["on"]:
        expected = [("result", message["id"])]
    else:
        expected = [("error", message["id"], expected_names[message["type"]])]
    assert [(m["type"], m["id"], *([m["name"]] if m["type"] == "error" else [])) for m in recorder.messages()] == (
        expected
    )
    assert (agent.lifecycle.pairs, agent.lifecycle.registration, agent.lifecycle.default_wanted) == ({}, None, False)


@given(message=hellos)
def test_a_second_hello_is_refused_as_already_exists_with_its_id_and_the_first_stands(message: dict) -> None:
    agent, recorder = agent_and_recorder()
    agent.hello_id = "h0"

    agent.handle_line(json.dumps(message))

    assert [(m["type"], m["id"], m["name"]) for m in recorder.messages()] == [
        ("error", message["id"], "org.bluez.Error.AlreadyExists")
    ]
    assert agent.hello_id == "h0"


@given(repeats=st.integers(min_value=1, max_value=3))
def test_a_shutdown_with_nothing_to_undo_quits_the_loop_once_without_a_bus_call_and_writes_nothing(
    repeats: int,
) -> None:
    agent, recorder = agent_and_recorder()
    quits: list[None] = []
    agent.loop = type("Loop", (), {"quit": lambda _self: quits.append(None)})()

    for _ in range(repeats):
        agent.handle_line('{"type":"shutdown"}')

    assert (recorder.lines, len(quits), agent.exit_calls, agent.lifecycle.pairs, agent.pending) == ([], 1, 0, {}, {})


@given(req=ids, reply=replies)
def test_a_reply_to_a_request_nobody_holds_is_logged_and_answers_nothing(req: str, reply: dict) -> None:
    agent, recorder = agent_and_recorder()

    agent.handle_line(json.dumps({"type": "reply", "req": req, **reply}))

    assert [(m["type"], m["level"]) for m in recorder.messages()] == [("log", "info")]


@given(kind=st.sampled_from(["display-pin", "display-passkey"]), reply=replies, extra=extra_fields)
def test_a_reply_to_a_display_closes_it_whatever_its_shape_and_answers_nothing(
    kind: str, reply: dict, extra: dict
) -> None:
    agent, recorder = agent_and_recorder()
    agent.pending["/dev"] = agent_module.DisplayRequest("r1", "/dev", kind)

    agent.handle_line(json.dumps({"type": "reply", "req": "r1", **extra, **reply}))

    assert (agent.pending, recorder.lines) == ({}, [])


@example(value="a" * 16)
@example(value="a" * 17)
@example(value="")
@given(value=st.one_of(pins, st.text(), st.integers(), st.none(), st.booleans()))
def test_a_pin_is_taken_exactly_when_it_is_1_to_16_ascii_alphanumerics(value: object) -> None:
    expected = value if isinstance(value, str) and PIN.match(value) else None

    assert agent_module.pin_from_reply({"pin": value}) == expected


@example(value=MAX_PASSKEY)
@example(value=MAX_PASSKEY + 1)
@example(value=-1)
@example(value=True)
@given(value=st.one_of(passkeys, st.integers(), st.booleans(), st.floats(allow_nan=False), st.text(), st.none()))
def test_a_passkey_is_taken_exactly_when_it_is_an_integer_from_0_to_999999(value: object) -> None:
    expected = value if type(value) is int and 0 <= value <= MAX_PASSKEY else None

    assert agent_module.passkey_from_reply({"passkey": value}) == expected


@given(kind=st.sampled_from(ANSWERABLE_KINDS), reply=replies, extra=extra_fields)
def test_every_reply_shape_maps_to_the_one_agent1_answer_for_its_request_kind(
    kind: str, reply: dict, extra: dict
) -> None:
    signature = {"request-pin": "(s)", "request-passkey": "(u)"}.get(kind, "()")
    request = agent_module.HeldRequest("r1", "/dev", kind, signature, None, 0)
    agent, _recorder = agent_and_recorder()

    answer = agent.answer_for(request, {**extra, **reply})

    if reply.get("ok") is False:
        expected: object = "org.bluez.Error.Canceled" if reply["reason"] == "canceled" else "org.bluez.Error.Rejected"
    elif kind == "request-pin":
        expected = ("(s)", (reply["pin"],)) if "pin" in reply else None
    elif kind == "request-passkey":
        expected = ("(u)", (reply["passkey"],)) if "passkey" in reply else None
    else:
        expected = ("()", ()) if reply.get("ok") is True else None
    actual = answer if answer is None or isinstance(answer, str) else (answer.get_type_string(), answer.unpack())
    assert actual == expected


@given(message=helper_messages)
def test_every_helper_message_is_one_json_line_that_reads_back_as_itself(message: dict) -> None:
    agent, recorder = agent_and_recorder()

    agent.send(message)

    assert len(recorder.lines) == 1
    assert "\n" not in recorder.lines[0]
    assert json.loads(recorder.lines[0]) == message
