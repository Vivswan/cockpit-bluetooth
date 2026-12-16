"""The helper's registration and pairing lifecycle (src/pairing/agent.py Lifecycle) driven as a state machine.

hypothesis plays the page and bluetoothd at once: it asks for the opt-in, Pairs and cancels, answers the calls the
lifecycle makes (as a daemon in that state would), lets bluetoothd's name change hands, marks devices bonded,
releases the agent, forgets it. The model beside the lifecycle keeps its own books from what it did and saw:
every request the page made as (what it asked, the call whose reply settles it once that call is out, how it
settled), what each daemon holds and what the lifecycle was last told of it, which Pairs are bonded or being
cancelled, which call last failed, whether a ready is owed. From those books it computes, before every transition,
the COMPLETE ORDERED effect list the lifecycle must return (every line, call, Pair start, cancellation, ready and
registration end) and compares; nothing is filtered. The lifecycle's own fields are only compared against the
books in the invariants. The facts:

- every request settles exactly once, at the reply of its own final call or at an explicit terminal event, in its
  own direction: an opt-in pends through RegisterAgent and RequestDefaultAgent, an opt-out until UnregisterAgent
  succeeded, a cancel outlives the completion of the Pair it cancels;
- at most one AgentManager1 call in flight, always to the current owner; Pair only while registered there;
- registered exactly when a Pair or the opt-in needs it, once nothing is in flight; after a failed RegisterAgent
  or UnregisterAgent the registration stays as the daemon has it and the same call is not repeated until the
  demand changes;
- every pending request can advance: its own call is out, or a call that leads to it is, or the Pair it waits
  for is still running; a stranded request is a failure, at teardown too;
- the page's requested standing (default_wanted) is what the page asked for, restored only by a failed opt-out;
- CancelPairing only for a Pair at bluetoothd, not bonded, not already being cancelled; a cancel after the bond is
  refused, and so is one after a CancelPairing that succeeded; a failed CancelPairing can be retried, and the
  machine retries it;
- the registration's end by a reply (UnregisterAgent done or DoesNotExist, RequestDefaultAgent DoesNotExist) is
  announced exactly once, so the prompts bluetoothd had open end with it; no other transition announces it;
- an owner change is told to the page once, a release once, a bond once; ready follows an owner's return once the
  registration settled; every line is compared whole, its name and message text included;
- shutdown waits for a call in flight, cancels only what can still be cancelled, unregisters only what bluetoothd
  confirmed, and ends every request still open.

Run: uv run pytest test/unit/pairing (quick by default; the nightly selects it with -m fuzz and ITERATIONS).
"""

from __future__ import annotations

from dataclasses import dataclass, field

import pytest
from agent_loader import load_agent_module
from hypothesis import strategies as st
from hypothesis.stateful import RuleBasedStateMachine, invariant, precondition, rule

agent_module = load_agent_module()
pytestmark = pytest.mark.fuzz

DEVICES = ("/org/bluez/hci0/dev_00_11_22_33_44_01", "/org/bluez/hci0/dev_00_11_22_33_44_02")
FIRST_OWNER = ":1.10"
NO_REPLY = "org.freedesktop.DBus.Error.NoReply"
DOES_NOT_EXIST = "org.bluez.Error.DoesNotExist"
ALREADY_EXISTS = "org.bluez.Error.AlreadyExists"
IN_PROGRESS = "org.bluez.Error.InProgress"
NAME_HAS_NO_OWNER = "org.freedesktop.DBus.Error.NameHasNoOwner"
NOT_READY = "org.bluez.Error.NotReady"
AUTHENTICATION_CANCELED = "org.bluez.Error.AuthenticationCanceled"
DEVICE_ERRORS = (AUTHENTICATION_CANCELED, "org.bluez.Error.AuthenticationFailed", DOES_NOT_EXIST)
# The text behind every error the model's bluetoothd gives, and the lifecycle's own words, line by line.
FROM_BLUETOOTHD = "from bluetoothd"
TEXT_CHANGE_IN_PROGRESS = "A change to who answers pairing requests is in progress"
TEXT_NO_BLUETOOTHD = "bluetoothd is not running"
TEXT_PAIR_IN_PROGRESS = "Pairing with this device is already in progress"
TEXT_CANCELLED_BEFORE_START = "Pairing was cancelled before it started"
TEXT_WENT_AWAY_PAIRING = "bluetoothd went away during pairing"
TEXT_WENT_AWAY_CHANGE = "bluetoothd went away during the change"
TEXT_RELEASED = "bluetoothd released the agent"
CANCEL_REFUSALS = {
    DOES_NOT_EXIST: "No pairing is in progress for this device",
    ALREADY_EXISTS: "The device is already paired; the pairing is finishing",
    IN_PROGRESS: "Cancellation is already in progress",
}


def line_result(message_id: str) -> tuple:
    return ("line", {"type": "result", "id": message_id})


def line_error(message_id: str, name: str, text: str) -> tuple:
    return ("line", {"type": "error", "id": message_id, "name": name, "message": text})


def line_bluez(owner: str | None) -> tuple:
    return ("line", {"type": "bluez", "owner": owner})


def line_paired(message_id: str, device: str) -> tuple:
    return ("line", {"type": "paired", "id": message_id, "device": device})


LINE_RELEASED = ("line", {"type": "released"})


@dataclass
class Request:
    """One request the page made, as the model expects it to settle.

    Attributes:
        kind: opt-in, opt-out, pair or cancel.
        device: the device a pair or cancel names.
        waits_on: the call whose reply settles it, once the lifecycle made that call; None before, or when a
            terminal event settles it instead.
        settled: how it settled, as (result or error, error name), at most once.
    """

    kind: str
    device: str | None = None
    waits_on: object | None = None
    settled: list[tuple[str, str]] = field(default_factory=list)


class Bluetoothd:
    """What the daemon at one owner holds for this agent, and what the lifecycle was last told of it.

    `registered` and `default` are the daemon's truth. `known` and `known_default` are what the lifecycle last
    heard, by a reply or a Release. They part when the daemon drops the agent without a word (`daemon_forgets`):
    the lifecycle learns that from the next call's DoesNotExist.
    """

    def __init__(self) -> None:
        self.registered = False
        self.default = False
        self.known = False
        self.known_default = False

    def forget_by_reply(self) -> None:
        self.known = self.known_default = False


@dataclass
class View:
    """The books as the lifecycle's reconcile() reads them, after what a transition settles before reconciling.

    Attributes:
        owner: bluetoothd's owner, None while away.
        in_flight: an AgentManager1 call is out, so nothing more is decided until its reply.
        known: the lifecycle believes the agent registered with this owner; `known_default` as its default agent.
        wants_default: the page holds or asked for the opt-in.
        pairs: the live Pairs as (id, still waiting for the registration, device), in the order the page asked.
        opt_in: the opt-in still owed an answer, if any.
        blocked: the AgentManager1 method whose last call failed, not repeated until the demand changes.
        ready_owed: the owner returned and the page has not been told ready since.
        stopping: shutdown began.
    """

    owner: str | None
    in_flight: bool
    known: bool
    known_default: bool
    wants_default: bool
    pairs: list[tuple[str, bool, str]]
    opt_in: str | None
    blocked: str | None
    ready_owed: bool
    stopping: bool

    def without_pair(self, pair_id: str) -> None:
        self.pairs = [pair for pair in self.pairs if pair[0] != pair_id]


def describe(effect: object) -> tuple:
    """An effect as a comparable tuple: a line whole (type, id, name and message), a call by what it names."""

    if isinstance(effect, agent_module.Line):
        described = ("line", effect.message)
    elif isinstance(effect, agent_module.ManagerCall):
        described = ("call", effect.method, effect.owner)
    elif isinstance(effect, agent_module.PairStart):
        described = ("pair", effect.call.id, effect.call.device)
    elif isinstance(effect, agent_module.CancelCall):
        described = ("cancel", effect.call.id, effect.call.device, effect.call.owner, effect.cancel_id)
    elif isinstance(effect, agent_module.Ready):
        described = ("ready",)
    elif isinstance(effect, agent_module.RegistrationEnded):
        described = ("ended",)
    else:
        raise TypeError(f"an effect of a kind the lifecycle never returns: {effect!r}")

    return described


class LifecycleMachine(RuleBasedStateMachine):
    """The lifecycle against a model of the page's requests and of each bluetoothd it talks to.

    Attributes:
        lifecycle: the state machine under test.
        owner: the unique name owning org.bluez, as the model handed it out; None while bluetoothd is away.
        daemons: what each owner's bluetoothd holds, and what the lifecycle knows of it.
        manager_call: the AgentManager1 call in flight, None when none is.
        stale_calls: calls made for a registration a later owner voided; their replies must change nothing.
        pairs_out: the Pair calls at bluetoothd, as the lifecycle issued them, newest last.
        cancels_out: the CancelPairing calls at bluetoothd, as (the Pair call, cancel id).
        requests: every request by its id.
        bonded_ids: the Pair requests whose device the model marked bonded.
        cancelled_ids: the Pair requests whose CancelPairing succeeded; the Pair ends on its own, no second one.
        retry_due: the Pair requests whose last CancelPairing failed, so a cancel may go out again.
        page_wants_default: what the page last asked for and was not told otherwise.
        blocked: RegisterAgent or UnregisterAgent after that call failed; it is not repeated until the demand
            changes, the registration staying as the daemon has it; over with that registration (a fresh owner, a
            DoesNotExist), kept through a reclaim by the same owner.
        released_in_flight: bluetoothd released the agent while a call was out; that call's reply ends the
            registration without a word.
        ready_owed: the owner returned; the page is told ready once the registration settled.
        lost: the owner that gave the name up, which may reclaim it on the same connection; None when none may.
        next_owner: the last unique name handed out; D-Bus never reuses one.
        stopping: shutdown was called.
        undo_call: the UnregisterAgent shutdown made, or the awaited call's reply brought, to be answered last.
    """

    def __init__(self) -> None:
        super().__init__()
        self.lifecycle = agent_module.Lifecycle(FIRST_OWNER)
        self.owner: str | None = FIRST_OWNER
        self.daemons: dict[str, Bluetoothd] = {FIRST_OWNER: Bluetoothd()}
        self.manager_call = None
        self.stale_calls: list[object] = []
        self.pairs_out: list[object] = []
        self.cancels_out: list[tuple[object, str]] = []
        self.requests: dict[str, Request] = {}
        self.bonded_ids: set[str] = set()
        self.cancelled_ids: set[str] = set()
        self.retry_due: set[str] = set()
        self.page_wants_default = False
        self.blocked: str | None = None
        self.released_in_flight = False
        self.ready_owed = False
        self.lost: str | None = None
        self.next_owner = 10
        self.next_id = 0
        self.stopping = False
        self.undo_call = None

    # -- the model's books ---------------------------------------------------------------------

    def fresh(self, kind: str, device: str | None = None) -> str:
        self.next_id += 1
        message_id = f"{kind[0]}{self.next_id}"
        self.requests[message_id] = Request(kind, device)

        return message_id

    def pending(self, kind: str) -> Request | None:
        found = [r for r in self.requests.values() if r.kind == kind and not r.settled]
        assert len(found) <= 1, f"two pending {kind} requests"

        return found[0] if found else None

    def pending_id(self, kind: str) -> str | None:
        request = self.pending(kind)

        return None if request is None else self.id_of(request)

    def id_of(self, request: Request) -> str:
        return next(k for k, v in self.requests.items() if v is request)

    def live_pairs(self) -> list[tuple[str, Request]]:
        """The Pairs the page asked for and was not answered: waiting for the registration, or at bluetoothd."""

        return [(k, r) for k, r in self.requests.items() if r.kind == "pair" and not r.settled]

    def live_pair(self, device: str) -> Request | None:
        found = [r for _, r in self.live_pairs() if r.device == device]
        assert len(found) <= 1, f"two live Pairs for {device}"

        return found[0] if found else None

    def cancel_out_for(self, pair_id: str) -> bool:
        return any(call.id == pair_id for call, _ in self.cancels_out)

    def daemon(self) -> Bluetoothd | None:
        """The daemon the lifecycle's registration belongs to: the owner's, or the lost owner's while away."""

        name = self.owner if self.owner is not None else self.lost

        return None if name is None else self.daemons.get(name)

    def registration_known(self) -> str:
        """What the lifecycle must hold of the registration: in-flight, default, registered or none."""

        if self.manager_call is not None:
            return "in-flight"
        daemon = self.daemon()
        if daemon is None or not daemon.known:
            return "none"

        return "default" if daemon.known_default else "registered"

    def view(self) -> View:
        daemon = self.daemon()

        return View(
            owner=self.owner,
            in_flight=self.manager_call is not None,
            known=daemon is not None and daemon.known,
            known_default=daemon is not None and daemon.known_default,
            wants_default=self.page_wants_default,
            pairs=[(k, r.waits_on is None, r.device) for k, r in self.live_pairs()],
            opt_in=self.pending_id("opt-in"),
            blocked=self.blocked,
            ready_owed=self.ready_owed,
            stopping=self.stopping,
        )

    def expected_reconcile(self, view: View) -> list[tuple]:
        """What reconcile() must emit now.

        An opt-in done at once when the agent is default already, then the one call that brings the registration
        closer to the demand, or else the Pairs that waited and the owed ready.
        """

        if view.stopping or view.owner is None or view.in_flight:
            return []

        expected: list[tuple] = []
        if view.known and view.known_default and view.opt_in is not None:
            expected.append(line_result(view.opt_in))

        wanted = view.wants_default or bool(view.pairs)
        call = None
        if not view.known:
            if wanted and view.blocked != "RegisterAgent":
                call = ("call", "RegisterAgent", view.owner)
        elif not wanted:
            if view.blocked != "UnregisterAgent":
                call = ("call", "UnregisterAgent", view.owner)
        elif view.wants_default and not view.known_default:
            call = ("call", "RequestDefaultAgent", view.owner)
        if call is not None:
            return [*expected, call]

        if view.known:
            expected.extend(("pair", pair_id, device) for pair_id, waiting, device in view.pairs if waiting)
        if view.ready_owed:
            expected.append(("ready",))

        return expected

    # -- the effects, compared whole, then booked as bluetoothd and the page see them ---------

    def check(self, effects: list[object], expected: list[tuple], what: str) -> None:
        """The lifecycle's effects are exactly the expected ones, in order; then the books take them in."""

        actual = [describe(effect) for effect in effects]
        assert actual == expected, f"{what} gave {actual}, expected {expected}"
        for effect in effects:
            if isinstance(effect, agent_module.Line):
                self.on_line(effect.message)
            elif isinstance(effect, agent_module.ManagerCall):
                self.on_manager_call(effect)
            elif isinstance(effect, agent_module.PairStart):
                self.on_pair_start(effect.call)
            elif isinstance(effect, agent_module.CancelCall):
                self.on_cancel_call(effect.call, effect.cancel_id)
            elif isinstance(effect, agent_module.Ready):
                self.ready_owed = False

    def on_line(self, message: dict) -> None:
        if message["type"] not in ("result", "error"):
            return

        request = self.requests.get(message["id"])
        assert request is not None, f"an answer for a request nobody sent: {message}"
        assert not request.settled, f"{message['id']} settled twice"
        request.settled.append((message["type"], message.get("name", "")))

    def on_manager_call(self, made: object) -> None:
        assert self.manager_call is None, "two AgentManager1 calls in flight"
        assert made.owner == self.owner, "a call to an owner that is not the current one"
        assert not self.stopping or made.method == "UnregisterAgent", "a registration call during shutdown"
        assert self.stopping or made.method != self.blocked, f"{made.method} repeated before the demand changed"
        self.manager_call = made
        if made.method == "RequestDefaultAgent":
            request = self.pending("opt-in")
            assert request is not None, "RequestDefaultAgent with no opt-in pending"
            request.waits_on = made
        if made.method == "UnregisterAgent":
            request = self.pending("opt-out")
            if request is not None:
                request.waits_on = made

    def on_pair_start(self, call: object) -> None:
        assert call.owner == self.owner, "a Pair to an owner that is not the current one"
        assert self.daemons[call.owner].known, "Pair before bluetoothd confirmed the registration"
        assert call not in self.pairs_out
        self.pairs_out.append(call)
        request = self.requests[call.id]
        assert request.kind == "pair" and not request.settled
        assert call.device == request.device, "a Pair for a device the page did not name"
        request.waits_on = call

    def on_cancel_call(self, call: object, cancel_id: str) -> None:
        assert call in self.pairs_out, "CancelPairing for a Pair not at bluetoothd"
        assert call.id not in self.bonded_ids, "CancelPairing after the bond"
        assert not self.cancel_out_for(call.id), "two CancelPairing for one Pair"
        self.cancels_out.append((call, cancel_id))
        self.retry_due.discard(call.id)
        if cancel_id:
            request = self.requests[cancel_id]
            assert request.kind == "cancel" and not request.settled
            request.waits_on = call

    # -- the page's requests -----------------------------------------------------------------

    @rule(on=st.booleans())
    def want_default(self, on: bool) -> None:
        """set-default: answered at once when there is nothing to change or no daemon, else by the final call."""

        kind = "opt-in" if on else "opt-out"
        pending_before = self.pending("opt-in") or self.pending("opt-out")
        before = self.registration_known()
        message_id = self.fresh(kind)
        if pending_before is not None:
            expected = [line_error(message_id, IN_PROGRESS, TEXT_CHANGE_IN_PROGRESS)]
        elif on == self.page_wants_default:
            expected = [line_result(message_id)]
        elif on and self.owner is None:
            expected = [line_error(message_id, NAME_HAS_NO_OWNER, TEXT_NO_BLUETOOTHD)]
        else:
            # the demand changes: the standing follows, and a call that failed before may be tried again
            self.page_wants_default = on
            self.blocked = None
            if not on and before == "none":
                expected = [line_result(message_id)]
            else:
                expected = self.expected_reconcile(self.view())

        self.check(self.lifecycle.want_default(message_id, on), expected, "set-default")

    @rule(device=st.sampled_from(DEVICES))
    def pair(self, device: str) -> None:
        busy = self.live_pair(device) is not None
        message_id = self.fresh("pair", device)
        if self.owner is None:
            expected = [line_error(message_id, NAME_HAS_NO_OWNER, TEXT_NO_BLUETOOTHD)]
        elif busy:
            expected = [line_error(message_id, IN_PROGRESS, TEXT_PAIR_IN_PROGRESS)]
        else:
            self.blocked = None
            expected = self.expected_reconcile(self.view())

        self.check(self.lifecycle.pair(message_id, device), expected, "pair")

    @rule(device=st.sampled_from(DEVICES))
    def cancel(self, device: str) -> None:
        self.cancel_device(device)

    @precondition(lambda self: bool(self.cancel_targets("running")))
    @rule(data=st.data())
    def cancel_a_running_pair(self, data: st.DataObject) -> None:
        self.cancel_device(data.draw(st.sampled_from(self.cancel_targets("running"))))

    @precondition(lambda self: bool(self.cancel_targets("retry")))
    @rule(data=st.data())
    def retry_a_failed_cancel(self, data: st.DataObject) -> None:
        self.cancel_device(data.draw(st.sampled_from(self.cancel_targets("retry"))))

    @precondition(lambda self: bool(self.cancel_targets("bonded")))
    @rule(data=st.data())
    def cancel_a_bonded_pair(self, data: st.DataObject) -> None:
        self.cancel_device(data.draw(st.sampled_from(self.cancel_targets("bonded"))))

    def cancel_targets(self, which: str) -> list[str]:
        """Devices whose Pair at bluetoothd takes a cancel now, had its last cancel fail, or is bonded."""

        found = []
        for pair_id, request in self.live_pairs():
            if request.waits_on is None:
                continue
            bonded = pair_id in self.bonded_ids
            open_to_cancel = not bonded and not self.cancel_out_for(pair_id) and pair_id not in self.cancelled_ids
            if which == "bonded":
                wanted = bonded
            elif which == "retry":
                wanted = open_to_cancel and pair_id in self.retry_due
            else:
                wanted = open_to_cancel
            if wanted:
                found.append(request.device)

        return found

    def cancel_device(self, device: str) -> None:
        """A cancel: refused without a Pair, after the bond, or beside one; a waiting Pair ends at once."""

        live = self.live_pair(device)
        live_id = None if live is None else self.id_of(live)
        refusal = self.cancel_refusal(live)
        queued = refusal is None and live is not None and live.waits_on is None
        message_id = self.fresh("cancel", device)
        if refusal is not None:
            expected = [line_error(message_id, refusal, CANCEL_REFUSALS[refusal])]
        elif queued:
            self.blocked = None
            view = self.view()
            view.without_pair(live_id)
            expected = [
                line_error(live_id, AUTHENTICATION_CANCELED, TEXT_CANCELLED_BEFORE_START),
                line_result(message_id),
                *self.expected_reconcile(view),
            ]
        else:
            expected = [("cancel", live_id, device, self.owner, message_id)]

        self.check(self.lifecycle.cancel(message_id, device), expected, "cancel")

    def cancel_refusal(self, live: Request | None) -> str | None:
        """Why a cancel is refused: no Pair, the bond exists, or a CancelPairing is out or done; None to proceed."""

        if live is None:
            return DOES_NOT_EXIST
        live_id = self.id_of(live)
        if live_id in self.bonded_ids:
            return ALREADY_EXISTS
        if self.cancel_out_for(live_id) or live_id in self.cancelled_ids:
            return IN_PROGRESS

        return None

    # -- bluetoothd's answers ----------------------------------------------------------------

    @precondition(lambda self: self.manager_call is not None or bool(self.stale_calls))
    @rule(data=st.data(), fail=st.booleans())
    def answer_manager(self, data: st.DataObject, fail: bool) -> None:
        """The daemon answers a call, the one in flight or a stale one, as its own state allows.

        An agent it does not know cannot be made default or unregistered, one it knows cannot register again, and
        a stale call's answer must change nothing. A live reply settles exactly the request that waited on it,
        announces the registration's end when it ends it, and brings exactly the next call or Pair starts.
        """

        candidates = [call for call in (self.manager_call, *self.stale_calls) if call is not None]
        made = data.draw(st.sampled_from(candidates))
        if made is not self.manager_call:
            self.stale_calls.remove(made)
            daemon = self.daemons.setdefault(made.owner, Bluetoothd())
            error = self.daemon_answer(daemon, made.method, fail)
            outcome = None if error is None else (error, "from bluetoothd")
            assert self.lifecycle.manager_reply(made, outcome) == [], "a reply to a voided call changed something"
            return

        self.answer_live(fail)

    @precondition(lambda self: self.manager_call is not None)
    @rule()
    def bluetoothd_answers_at_once(self) -> None:
        """The call in flight succeeds now: registrations complete and settle, so shutdown meets every standing."""

        self.answer_live(fail=False)

    def answer_live(self, fail: bool) -> None:
        """The daemon answers the call in flight; the reply's whole effect list is what the books predict."""

        made = self.manager_call
        daemon = self.daemons[made.owner]
        error = self.daemon_answer(daemon, made.method, fail)
        outcome = None if error is None else (error, "from bluetoothd")
        self.manager_call = None
        if self.released_in_flight:
            # the release settled the change and ended the prompts; the reply only closes the record
            self.released_in_flight = False
            daemon.forget_by_reply()
            expected = self.expected_reconcile(self.view())
        elif made.method == "RegisterAgent":
            expected = self.expected_after_register(daemon, error)
        elif made.method == "RequestDefaultAgent":
            expected = self.expected_after_request_default(made, daemon, error)
        else:
            expected = self.expected_after_unregister(daemon, error)

        self.check(self.lifecycle.manager_reply(made, outcome), expected, f"{made.method} reply")

    def daemon_answer(self, daemon: Bluetoothd, method: str, fail: bool) -> str | None:
        if method == "RegisterAgent":
            if daemon.registered:
                return ALREADY_EXISTS
            if fail:
                return NO_REPLY
            daemon.registered = True
            return None

        if not daemon.registered:
            return DOES_NOT_EXIST
        if fail:
            return NO_REPLY
        if method == "RequestDefaultAgent":
            daemon.default = True
        else:
            daemon.registered = daemon.default = False
        return None

    def expected_after_register(self, daemon: Bluetoothd, error: str | None) -> list[tuple]:
        """Registered: on to what the demand needs. Failed: the Pairs that waited and the opt-in fail, no retry."""

        if error is None:
            daemon.known, daemon.known_default = True, False
            return self.expected_reconcile(self.view())

        daemon.forget_by_reply()
        self.blocked = "RegisterAgent"
        self.page_wants_default = False
        expected = [line_error(pid, error, FROM_BLUETOOTHD) for pid, r in self.live_pairs() if r.waits_on is None]
        opt_in = self.pending_id("opt-in")
        if opt_in is not None:
            expected.append(line_error(opt_in, error, FROM_BLUETOOTHD))
        view = self.view()
        view.pairs = [pair for pair in view.pairs if not pair[1]]
        view.opt_in = None

        return [*expected, *self.expected_reconcile(view)]

    def expected_after_request_default(self, made: object, daemon: Bluetoothd, error: str | None) -> list[tuple]:
        """What a RequestDefaultAgent reply brings.

        Default: the opt-in is done, whatever it waited on. Failed: only the opt-in this call served fails; a later
        one gets a call of its own. DoesNotExist ends the registration and the prompts with it.
        """

        opt_in = self.pending("opt-in")
        opt_in_id = None if opt_in is None else self.id_of(opt_in)
        if error is None:
            daemon.known_default = True
            view = self.view()
            view.opt_in = None
            expected = [] if opt_in_id is None else [line_result(opt_in_id)]
            return [*expected, *self.expected_reconcile(view)]

        served = opt_in is not None and opt_in.waits_on is made
        self.page_wants_default = (opt_in is not None and not served) or self.pending("opt-out") is not None
        if error == DOES_NOT_EXIST:
            # the registration a failed unregister may have left behind is over too: nothing is left to retry
            daemon.forget_by_reply()
            self.blocked = None
        else:
            daemon.known_default = False
        view = self.view()
        if served:
            view.opt_in = None
        expected = [line_error(opt_in_id, error, FROM_BLUETOOTHD)] if served else []
        ended = [("ended",)] if error == DOES_NOT_EXIST else []

        return [*ended, *expected, *self.expected_reconcile(view)]

    def expected_after_unregister(self, daemon: Bluetoothd, error: str | None) -> list[tuple]:
        """What an UnregisterAgent reply brings.

        Unregistered, or never known: the end is announced and the opt-out is done. Failed: the registration
        stands as it was, a failed opt-out reverts the standing, and the same call is not repeated.
        """

        opt_out = self.pending_id("opt-out")
        if error is None or error == DOES_NOT_EXIST:
            daemon.forget_by_reply()
            expected = [] if opt_out is None else [line_result(opt_out)]
            return [("ended",), *expected, *self.expected_reconcile(self.view())]

        if opt_out is not None:
            self.page_wants_default = daemon.known_default
        self.blocked = "UnregisterAgent"
        expected = [] if opt_out is None else [line_error(opt_out, error, FROM_BLUETOOTHD)]

        return [*expected, *self.expected_reconcile(self.view())]

    @precondition(lambda self: bool(self.pairs_out))
    @rule(data=st.data(), error=st.none() | st.sampled_from(DEVICE_ERRORS))
    def answer_pair(self, data: st.DataObject, error: str | None) -> None:
        """The Pair ends: its outcome to the page, then whatever the demand left needs.

        A cancel out for it is still owed its own answer; a Pair an owner change already ended answers to nothing.
        """

        call = data.draw(st.sampled_from(self.pairs_out))
        self.pairs_out.remove(call)
        outcome = None if error is None else (error, "from bluetoothd")
        request = self.requests[call.id]
        expected: list[tuple] = []
        if not request.settled:
            self.blocked = None
            view = self.view()
            view.without_pair(call.id)
            line = line_result(call.id) if error is None else line_error(call.id, error, FROM_BLUETOOTHD)
            expected = [line, *self.expected_reconcile(view)]

        self.check(self.lifecycle.pair_done(call, outcome), expected, "Pair reply")

    @precondition(lambda self: bool(self.cancels_out))
    @rule(data=st.data(), error=st.none() | st.sampled_from(DEVICE_ERRORS))
    def answer_cancel(self, data: st.DataObject, error: str | None) -> None:
        """The CancelPairing answers: done, the Pair ends on its own; failed, the Pair is cancellable again."""

        call, cancel_id = data.draw(st.sampled_from(self.cancels_out))
        self.cancels_out.remove((call, cancel_id))
        outcome = None if error is None else (error, "from bluetoothd")
        if error is None:
            self.cancelled_ids.add(call.id)
            expected = [line_result(cancel_id)]
        else:
            self.retry_due.add(call.id)
            expected = [line_error(cancel_id, error, FROM_BLUETOOTHD)]

        self.check(self.lifecycle.cancel_done(call, cancel_id, outcome), expected, "CancelPairing reply")

    @rule(device=st.sampled_from(DEVICES))
    def bonded(self, device: str) -> None:
        """Device1.Paired turned true: our running Pair with the device is announced bonded, once."""

        live = self.live_pair(device)
        announced = live is not None and live.waits_on is not None and self.id_of(live) not in self.bonded_ids
        expected: list[tuple] = []
        if announced:
            expected = [line_paired(self.id_of(live), device)]
            self.bonded_ids.add(self.id_of(live))

        self.check(self.lifecycle.bonded(device), expected, "bonded")

    # -- what happens around -----------------------------------------------------------------

    @rule(kind=st.sampled_from(["lose", "reclaim", "fresh"]))
    def owner_changes(self, kind: str) -> None:
        """The name is given up, reclaimed by the connection that gave it up, or taken by a fresh connection.

        A fresh connection replacing a live one ends that one for good: unique names are never reused. The Pairs
        at the old owner are over for the lifecycle (their late answers change nothing); a manager call made for
        an owner a different one replaced is void, though its answer may still arrive.
        """

        current = self.owner
        if kind == "lose":
            if current is None:
                return
            self.lost, new = current, None
        elif kind == "reclaim":
            if current is not None or self.lost is None:
                return
            new, self.lost = self.lost, None
        else:
            self.next_owner += 1
            new = f":1.{self.next_owner}"
            if current is not None:
                self.daemons.pop(current, None)
            # a fresh owner knows nothing of the agent: whatever registration a failed call left is gone with the old
            self.lost = None
            self.blocked = None
            self.daemons[new] = Bluetoothd()

        expected: list[tuple] = []
        if current is not None:
            expected = [line_error(pid, NAME_HAS_NO_OWNER, TEXT_WENT_AWAY_PAIRING) for pid, _ in self.live_pairs()]
            expected += self.change_by_direction(NAME_HAS_NO_OWNER, TEXT_WENT_AWAY_CHANGE)
            self.page_wants_default = False
            self.blocked = None
        expected.append(line_bluez(new))
        if new is not None and self.manager_call is not None and self.manager_call.owner != new:
            self.stale_calls.append(self.manager_call)
            self.manager_call = None
            self.released_in_flight = False
        self.owner = new
        if new is not None:
            self.ready_owed = True
            view = self.view()
            if current is not None:
                view.pairs = []
                view.opt_in = None
            expected += self.expected_reconcile(view)

        self.check(self.lifecycle.owner_changed(new), expected, f"owner {kind}")

    def change_by_direction(self, error: str, text: str) -> list[tuple]:
        """What a terminal event settles: an opt-in on its way fails with `error`, an opt-out is done."""

        opt_in, opt_out = self.pending_id("opt-in"), self.pending_id("opt-out")
        if opt_in is not None:
            return [line_error(opt_in, error, text)]
        if opt_out is not None:
            return [line_result(opt_out)]

        return []

    @precondition(lambda self: self.owner is not None and self.daemons[self.owner].registered)
    @rule()
    def released(self) -> None:
        """The daemon drops the agent: the page hears released once.

        A call of ours still in flight there gets its answer later; else the demand that is left registers anew.
        """

        daemon = self.daemons[self.owner]
        daemon.registered = daemon.default = False
        expected = [*self.change_by_direction(NOT_READY, TEXT_RELEASED), LINE_RELEASED]
        self.page_wants_default = False
        self.blocked = None
        if self.manager_call is None:
            daemon.forget_by_reply()
            view = self.view()
            view.opt_in = None
            expected += self.expected_reconcile(view)
        else:
            self.released_in_flight = True

        self.check(self.lifecycle.release(), expected, "release")

    @precondition(lambda self: self.owner is not None and self.daemons[self.owner].registered)
    @rule()
    def daemon_forgets(self) -> None:
        """The daemon drops the agent without a word; the next call about it answers DoesNotExist."""

        daemon = self.daemons[self.owner]
        daemon.registered = daemon.default = False

    # -- the facts ---------------------------------------------------------------------------

    @invariant()
    def every_pending_request_can_advance(self) -> None:
        self.assert_progress()

    def assert_progress(self) -> None:
        """A pending request has its own call out, or a call that leads to it, or the Pair it waits for; never nothing."""

        outstanding_pairs = {id(call) for call in self.pairs_out}
        outstanding_cancels = {id(call) for call, _ in self.cancels_out}
        for message_id, request in self.requests.items():
            if request.settled:
                continue
            waits_on = request.waits_on
            if waits_on is not None:
                if request.kind == "pair":
                    assert id(waits_on) in outstanding_pairs, f"{message_id} waits on a Pair that is not out"
                elif request.kind == "cancel":
                    assert id(waits_on) in outstanding_cancels, f"{message_id} waits on a cancel that is not out"
                else:
                    assert waits_on is self.manager_call, f"{message_id} waits on a call that is not in flight"
                continue
            if request.kind == "opt-out":
                assert self.manager_call is not None or self.live_pairs(), f"{message_id} stranded"
            else:
                assert self.manager_call is not None, f"{message_id} stranded: nothing in flight leads to it"

    @invariant()
    def one_call_in_flight(self) -> None:
        in_flight = isinstance(self.lifecycle.registration, (agent_module.Registering, agent_module.Unregistering))
        assert in_flight == (self.manager_call is not None)

    @invariant()
    def the_page_s_standing_is_what_it_asked(self) -> None:
        assert self.lifecycle.default_wanted == self.page_wants_default

    @invariant()
    def registered_when_needed_once_settled(self) -> None:
        """Nothing in flight: registered iff needed, or, after a failed call, as the daemon has it, unrepeated."""

        if self.manager_call is not None or self.owner is None or self.stopping:
            return
        daemon = self.daemons[self.owner]
        registration = self.lifecycle.registration
        if self.blocked == "UnregisterAgent":
            assert daemon.known and isinstance(registration, agent_module.Registered), "the failed unregister undone"
            return
        if self.blocked == "RegisterAgent":
            assert not daemon.known and registration is None, "the failed register repeated"
            return

        needed = self.page_wants_default or bool(self.live_pairs())
        assert daemon.known == needed, f"registered {daemon.known}, needed {needed}"
        assert isinstance(registration, agent_module.Registered) == needed
        if self.page_wants_default:
            assert daemon.known_default

    @invariant()
    def the_record_matches_what_bluetoothd_told(self) -> None:
        """The registration, when there is one, is with the owner the model knows, as that daemon last told it."""

        registration = self.lifecycle.registration
        expected_owner = self.owner if self.owner is not None else self.lost
        if registration is not None:
            assert registration.owner == expected_owner, f"a registration with {registration.owner}"
        if isinstance(registration, agent_module.Registered):
            daemon = self.daemons[expected_owner]
            assert daemon.known and daemon.known_default == registration.default
        elif registration is None and self.manager_call is None:
            daemon = self.daemon()
            assert daemon is None or not daemon.known

    @invariant()
    def a_pending_change_is_the_only_one(self) -> None:
        change = self.lifecycle.change
        pending = self.pending("opt-in") or self.pending("opt-out")
        if change is None:
            assert pending is None
        else:
            assert pending is not None and self.id_of(pending) == change[0]

    @invariant()
    def ready_is_owed_as_the_model_knows(self) -> None:
        assert self.lifecycle.ready_owed == self.ready_owed

    @invariant()
    def settlements_are_single_and_in_direction(self) -> None:
        for request in self.requests.values():
            assert len(request.settled) <= 1
            if request.settled and request.kind in ("opt-in", "opt-out"):
                kind, name = request.settled[0]
                assert kind in ("result", "error")
                assert name in ("", NO_REPLY, DOES_NOT_EXIST, IN_PROGRESS, NAME_HAS_NO_OWNER, NOT_READY)

    # -- the end -------------------------------------------------------------------------------

    def teardown(self) -> None:
        """Shut down with whatever is in flight, then drain the bus: every request has settled exactly once."""

        self.assert_progress()
        self.stopping = True
        expected = self.expected_at_shutdown()

        effects = self.lifecycle.shutdown()

        assert [describe(e) for e in effects] == expected, f"shutdown gave {effects}, expected {expected}"
        for effect in effects:
            if isinstance(effect, agent_module.CancelCall):
                self.cancels_out.append((effect.call, ""))
            else:
                self.undo_call = effect
        assert not self.lifecycle.pairs

        # Shutdown ends the requests still open, each of which could still have advanced (checked above); the bus
        # still answers what was out, which must change nothing.
        for request in self.requests.values():
            if not request.settled:
                request.settled.append(("shutdown", ""))
        self.drain()

        assert self.lifecycle.registration is None
        for message_id, request in self.requests.items():
            assert len(request.settled) == 1, f"{message_id} settled {request.settled}"

    def expected_at_shutdown(self) -> list[tuple]:
        """The effects shutdown owes: the cancellations, then the undo of a confirmed registration.

        CancelPairing for every Pair at bluetoothd that can still be cancelled; UnregisterAgent for a registration
        bluetoothd confirmed, unless a call is in flight (its reply brings the undo it confirms).
        """

        expected: list[tuple] = []
        for message_id, request in self.live_pairs():
            cancellable = (
                request.waits_on is not None
                and message_id not in self.bonded_ids
                and message_id not in self.cancelled_ids
                and not self.cancel_out_for(message_id)
            )
            if cancellable:
                expected.append(("cancel", message_id, request.device, self.owner, ""))
        if self.manager_call is None and self.owner is not None and self.daemons[self.owner].known:
            expected.append(("call", "UnregisterAgent", self.owner))

        return expected

    def expected_undo(self, made: object, error: str | None) -> list[tuple]:
        """What the reply to the call shutdown waited for brings: the undo of the registration it confirms."""

        if made.method == "UnregisterAgent":
            registered = error not in (None, DOES_NOT_EXIST)
        elif made.method == "RegisterAgent":
            registered = error is None
        else:
            registered = error != DOES_NOT_EXIST
        if registered and not self.released_in_flight and self.owner is not None:
            return [("call", "UnregisterAgent", self.owner)]

        return []

    def drain(self) -> None:
        """Answer everything still out: the awaited call's reply brings exactly its undo, nothing else answers."""

        if self.manager_call is not None:
            made = self.manager_call
            self.manager_call = None
            daemon = self.daemons.setdefault(made.owner, Bluetoothd())
            error = self.daemon_answer(daemon, made.method, False)
            outcome = None if error is None else (error, "from bluetoothd")
            expected = self.expected_undo(made, error)

            effects = self.lifecycle.manager_reply(made, outcome)

            assert [describe(e) for e in effects] == expected, f"after the awaited reply: {effects}"
            for effect in effects:
                self.on_manager_call(effect)
                self.undo_call = effect
        if self.undo_call is not None:
            made = self.undo_call
            daemon = self.daemons.setdefault(made.owner, Bluetoothd())
            error = self.daemon_answer(daemon, made.method, False)
            outcome = None if error is None else (error, "from bluetoothd")
            assert self.lifecycle.manager_reply(made, outcome) == [], "the undo's reply changed something"
        for made in self.stale_calls:
            assert self.lifecycle.manager_reply(made, None) == []
        for call in self.pairs_out:
            assert self.lifecycle.pair_done(call, None) == []
        for call, cancel_id in self.cancels_out:
            assert self.lifecycle.cancel_done(call, cancel_id, None) == []


TestLifecycle = LifecycleMachine.TestCase


# -- named traces, each a fact the model holds the lifecycle to --------------------------------------------------


def lines(effects: list[object]) -> list[tuple[str, str]]:
    """The (type, id) of every line among the effects."""

    return [(e.message["type"], e.message.get("id", "")) for e in effects if isinstance(e, agent_module.Line)]


def manager_calls(effects: list[object]) -> list[str]:
    return [e.method for e in effects if isinstance(e, agent_module.ManagerCall)]


def one_call(effects: list[object]) -> object:
    calls = [e for e in effects if isinstance(e, agent_module.ManagerCall)]
    assert len(calls) == 1, effects

    return calls[0]


def paired_and_done(lifecycle: object) -> None:
    """A Pair of ours from start to end, leaving the automatic UnregisterAgent in flight."""

    register = one_call(lifecycle.pair("p1", DEVICES[0]))
    start = [e for e in lifecycle.manager_reply(register, None) if isinstance(e, agent_module.PairStart)]
    assert len(start) == 1
    done = lifecycle.pair_done(start[0].call, None)
    assert lines(done) == [("result", "p1")] and manager_calls(done) == ["UnregisterAgent"]


def test_an_opt_in_queued_behind_an_unregister_settles_only_when_it_is_default() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    paired_and_done(lifecycle)
    unregister = lifecycle.registration

    assert lifecycle.want_default("d1", True) == []
    after_unregister = lifecycle.manager_reply(
        agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, unregister), None
    )
    assert lines(after_unregister) == [], "the opt-in is not settled by the unregister"
    assert manager_calls(after_unregister) == ["RegisterAgent"]
    after_register = lifecycle.manager_reply(one_call(after_unregister), None)
    assert lines(after_register) == [] and manager_calls(after_register) == ["RequestDefaultAgent"]
    assert lines(lifecycle.manager_reply(one_call(after_register), None)) == [("result", "d1")]


def test_a_failed_automatic_unregister_leaves_the_page_s_standing_alone() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    paired_and_done(lifecycle)
    unregister = lifecycle.registration

    effects = lifecycle.manager_reply(
        agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, unregister), (NO_REPLY, "no reply")
    )

    assert effects == [], "nothing to answer, no retry at once"
    assert lifecycle.default_wanted is False
    assert isinstance(lifecycle.registration, agent_module.Registered) and not lifecycle.registration.default


def test_a_failed_opt_out_reverts_the_page_s_standing() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    assert lines(lifecycle.manager_reply(default, None)) == [("result", "d1")]

    unregister = one_call(lifecycle.want_default("d2", False))
    effects = lifecycle.manager_reply(unregister, (NO_REPLY, "no reply"))

    assert lines(effects) == [("error", "d2")]
    assert lifecycle.default_wanted is True and lifecycle.registration.default is True


def test_a_pair_s_completion_after_a_failed_unregister_ends_the_idle_registration() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    paired_and_done(lifecycle)
    unregister = lifecycle.registration
    assert lifecycle.pair("p2", DEVICES[1]) == [], "queued behind the unregister"

    failed = lifecycle.manager_reply(
        agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, unregister), (NO_REPLY, "no reply")
    )
    start = [e for e in failed if isinstance(e, agent_module.PairStart)]
    assert len(start) == 1 and lines(failed) == []
    done = lifecycle.pair_done(start[0].call, None)

    assert lines(done) == [("result", "p2")]
    assert manager_calls(done) == ["UnregisterAgent"], "the completion clears the retry block"


def test_shutdown_waits_for_the_call_in_flight_and_undoes_what_it_confirms() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))

    at_shutdown = lifecycle.shutdown()
    assert manager_calls(at_shutdown) == [], "nothing while RequestDefaultAgent is out"

    after = lifecycle.manager_reply(default, None)
    assert manager_calls(after) == ["UnregisterAgent"] and lines(after) == []
    assert lifecycle.manager_reply(one_call(after), None) == []
    assert lifecycle.registration is None


def test_shutdown_undoes_the_registration_an_unanswered_unregister_leaves() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    paired_and_done(lifecycle)
    unregister = agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, lifecycle.registration)
    assert lifecycle.shutdown() == [], "nothing while UnregisterAgent is out"

    after = lifecycle.manager_reply(unregister, (NO_REPLY, "no reply"))

    undo = agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, agent_module.Unregistering(FIRST_OWNER, False))
    assert after == [undo], "the registration the unanswered call left stands and is undone"
    assert lifecycle.manager_reply(undo, None) == []
    assert lifecycle.registration is None


def test_shutdown_undoes_the_registration_an_unanswered_request_default_leaves() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    assert lifecycle.shutdown() == []

    after = lifecycle.manager_reply(default, (NO_REPLY, "no reply"))

    undo = agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, agent_module.Unregistering(FIRST_OWNER, False))
    assert after == [undo], "registered, default or not: undone, and the page that is gone hears nothing"
    assert lifecycle.manager_reply(undo, None) == []
    assert lifecycle.registration is None


def test_shutdown_leaves_alone_what_the_awaited_call_did_not_confirm() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.pair("p1", DEVICES[0]))

    assert lifecycle.shutdown() == []
    assert lifecycle.manager_reply(register, (NO_REPLY, "no reply")) == []
    assert lifecycle.registration is None


def test_an_opt_in_finds_the_registration_kept_through_a_reclaim_default_already() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    assert lines(lifecycle.manager_reply(default, None)) == [("result", "d1")]

    assert lines(lifecycle.owner_changed(None)) == [("bluez", "")]
    back = lifecycle.owner_changed(FIRST_OWNER)
    unregister = one_call(back)
    assert unregister.method == "UnregisterAgent" and lifecycle.default_wanted is False
    failed = lifecycle.manager_reply(unregister, (NO_REPLY, "no reply"))
    assert manager_calls(failed) == [] and lifecycle.registration.default is True

    effects = lifecycle.want_default("d2", True)

    assert lines(effects) == [("result", "d2")], "the retained registration holds default already"
    assert manager_calls(effects) == [] and lifecycle.default_wanted is True


def test_a_registration_bluetoothd_forgot_is_not_retried_for_a_pair_already_running() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.pair("p1", DEVICES[0]))
    start = [e for e in lifecycle.manager_reply(register, None) if isinstance(e, agent_module.PairStart)]
    default = one_call(lifecycle.want_default("d1", True))

    forgot = lifecycle.manager_reply(default, (DOES_NOT_EXIST, "forgot"))
    assert any(isinstance(e, agent_module.RegistrationEnded) for e in forgot), "the prompts end with the registration"
    assert lines(forgot) == [("error", "d1")]
    retry = one_call(forgot)
    assert retry.method == "RegisterAgent", "once, for the Pair still running"

    failed = lifecycle.manager_reply(retry, (NO_REPLY, "no reply"))
    assert manager_calls(failed) == [] and lines(failed) == [], "no retry on its own"
    done = lifecycle.pair_done(start[0].call, None)
    assert lines(done) == [("result", "p1")] and manager_calls(done) == []
    assert lifecycle.registration is None


def test_an_opt_in_during_the_reclaimed_owner_s_unregister_is_done_when_that_unregister_fails() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    assert lines(lifecycle.manager_reply(default, None)) == [("result", "d1")]
    lifecycle.owner_changed(None)
    unregister = one_call(lifecycle.owner_changed(FIRST_OWNER))

    assert lifecycle.want_default("d2", True) == [], "queued behind the unregister in flight"
    effects = lifecycle.manager_reply(unregister, (NO_REPLY, "no reply"))

    assert lines(effects) == [("result", "d2")], "the registration kept through the reclaim is default already"
    assert manager_calls(effects) == [] and lifecycle.default_wanted is True


def test_an_opt_in_during_the_reclaimed_owner_s_request_default_is_done_when_it_lands() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    assert lines(lifecycle.owner_changed(None)) == [("error", "d1"), ("bluez", "")]
    assert lifecycle.owner_changed(FIRST_OWNER) == [agent_module.Line({"type": "bluez", "owner": FIRST_OWNER})]

    assert lifecycle.want_default("d2", True) == [], "queued behind the RequestDefaultAgent still in flight"
    landed = lifecycle.manager_reply(default, None)

    assert lines(landed) == [("result", "d2")] and manager_calls(landed) == []
    assert isinstance(landed[-1], agent_module.Ready), "the owed ready follows once settled"

    failed = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(failed.want_default("d1", True))
    default = one_call(failed.manager_reply(register, None))
    failed.owner_changed(None)
    failed.owner_changed(FIRST_OWNER)
    assert failed.want_default("d2", True) == []
    retried = failed.manager_reply(default, (NO_REPLY, "no reply"))
    assert lines(retried) == [] and manager_calls(retried) == ["RequestDefaultAgent"], "d2 waits on the new call"


def test_a_forgotten_registration_answering_an_earlier_opt_in_s_call_keeps_a_later_opt_in() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    lifecycle.owner_changed(None)
    lifecycle.owner_changed(FIRST_OWNER)
    assert lifecycle.want_default("d2", True) == [], "queued behind the RequestDefaultAgent still in flight"

    forgot = lifecycle.manager_reply(default, (DOES_NOT_EXIST, "forgot"))

    assert any(isinstance(e, agent_module.RegistrationEnded) for e in forgot), "the lost registration's prompts end"
    assert lines(forgot) == [], "d2 was not what that call served"
    assert manager_calls(forgot) == ["RegisterAgent"] and lifecycle.default_wanted is True
    request_default = one_call(lifecycle.manager_reply(one_call(forgot), None))
    assert request_default.method == "RequestDefaultAgent"
    assert lines(lifecycle.manager_reply(request_default, None)) == [("result", "d2")]


def test_a_cancel_after_the_bond_is_refused_and_the_pair_finishes() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.pair("p1", DEVICES[0]))
    start = [e for e in lifecycle.manager_reply(register, None) if isinstance(e, agent_module.PairStart)]
    assert lines(lifecycle.bonded(DEVICES[0])) == [("paired", "p1")]
    assert lifecycle.bonded(DEVICES[0]) == [], "the bond is announced once"

    refused = lifecycle.cancel("c1", DEVICES[0])

    assert lines(refused) == [("error", "c1")] and not any(isinstance(e, agent_module.CancelCall) for e in refused)
    assert refused[0].message["name"] == ALREADY_EXISTS
    done = lifecycle.pair_done(start[0].call, None)
    assert lines(done) == [("result", "p1")] and manager_calls(done) == ["UnregisterAgent"]


def test_the_registration_s_end_by_a_reply_is_announced_once_and_a_release_is_not() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    assert lines(lifecycle.manager_reply(default, None)) == [("result", "d1")]

    unregister = one_call(lifecycle.want_default("d2", False))
    ended = lifecycle.manager_reply(unregister, None)
    assert [type(e) for e in ended] == [agent_module.RegistrationEnded, agent_module.Line]
    assert lines(ended) == [("result", "d2")]

    # a release ends the prompts by itself: the lifecycle announces nothing more for it
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    assert lines(lifecycle.manager_reply(default, None)) == [("result", "d1")]
    released = lifecycle.release()
    assert not any(isinstance(e, agent_module.RegistrationEnded) for e in released)
    assert lines(released) == [("released", "")]


def lost_with_the_unregister_unanswered() -> object:
    """A Pair of ours ended, the automatic UnregisterAgent went out, bluetoothd's name was lost, the call failed."""

    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    paired_and_done(lifecycle)
    unregister = agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, lifecycle.registration)
    assert lines(lifecycle.owner_changed(None)) == [("bluez", "")]
    assert lifecycle.manager_reply(unregister, (NO_REPLY, "no reply")) == [], "nobody to tell, nothing to call"
    assert isinstance(lifecycle.registration, agent_module.Registered)

    return lifecycle


def test_a_registration_a_failed_unregister_left_is_gone_with_a_fresh_owner() -> None:
    lifecycle = lost_with_the_unregister_unanswered()

    fresh = lifecycle.owner_changed(":1.11")

    assert fresh == [agent_module.Line({"type": "bluez", "owner": ":1.11"}), agent_module.Ready()]
    assert lifecycle.registration is None
    register = one_call(lifecycle.pair("p2", DEVICES[1]))
    assert register.method == "RegisterAgent" and register.owner == ":1.11"


def test_a_registration_a_failed_unregister_left_is_kept_through_a_reclaim_and_not_retried() -> None:
    lifecycle = lost_with_the_unregister_unanswered()

    back = lifecycle.owner_changed(FIRST_OWNER)

    assert back == [agent_module.Line({"type": "bluez", "owner": FIRST_OWNER}), agent_module.Ready()]
    assert lifecycle.registration == agent_module.Registered(FIRST_OWNER, False)
    assert one_call(lifecycle.want_default("d1", True)).method == "RequestDefaultAgent", "the demand changed"


def test_a_forgotten_registration_ending_an_opt_in_s_call_leaves_nothing_to_retry() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    paired_and_done(lifecycle)
    unregister = agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, lifecycle.registration)
    assert lifecycle.want_default("d1", True) == [], "queued behind the unregister"
    default = one_call(lifecycle.manager_reply(unregister, (NO_REPLY, "no reply")))
    assert default.method == "RequestDefaultAgent", "the failed unregister leaves the registration, the opt-in uses it"

    forgot = lifecycle.manager_reply(default, (DOES_NOT_EXIST, "forgot"))

    assert [type(e) for e in forgot] == [agent_module.RegistrationEnded, agent_module.Line]
    assert lines(forgot) == [("error", "d1")] and lifecycle.registration is None
    assert one_call(lifecycle.want_default("d2", True)).method == "RegisterAgent", "anew, nothing blocks it"


def test_shutdown_unregisters_an_idle_default_registration() -> None:
    lifecycle = agent_module.Lifecycle(FIRST_OWNER)
    register = one_call(lifecycle.want_default("d1", True))
    default = one_call(lifecycle.manager_reply(register, None))
    assert lines(lifecycle.manager_reply(default, None)) == [("result", "d1")]

    at_shutdown = lifecycle.shutdown()

    undo = agent_module.ManagerCall("UnregisterAgent", FIRST_OWNER, agent_module.Unregistering(FIRST_OWNER, False))
    assert at_shutdown == [undo], "the idle default registration is undone, nothing else"
    assert lifecycle.manager_reply(undo, None) == []
    assert lifecycle.registration is None
