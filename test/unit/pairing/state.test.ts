// The provider's reducer and decisions against the helper's sequences, read two ways: named traces for the facts a
// reader looks up (what ready, released and an owner change do to the opt-in; how a Pair's phases move; what a
// hidden page does to the claim), and fast-check properties over arbitrary batches of page intents, visibility and
// helper events. The property's model keeps its own books from the events it generates (its own epoch, claims,
// grants, sight, Pairs and cancels) and reads the reducer only through what the page reads: the decisions, the busy
// set, the declines, the switch's words. The facts it pins: nothing is registered or in flight without a live helper,
// the opt-in implies a ready helper, a device stays busy until its Pair and its cancel both settled, at most one
// cancel per device is out, a cancelling device declines prompts, a stale grant is given up, a hide owes one drop,
// and every sent message settles once, late or repeated answers changing nothing.

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { ObjectPath } from "../../../src/bluez/types";
import type { HelperMessage, PairingRequest } from "../../../src/pairing/protocol";
import type { Action, Decision, Intent, Sent, State } from "../../../src/pairing/state";
import { fuzz } from "../fuzz";
import { gettext } from "../gettext";
import { installCockpitStub } from "./cockpit-stub";

installCockpitStub();
const { INITIAL_STATE, answerHereBusy, answersHere, decide, declines, pairPhase, reduce, shouldDropClaim } =
    await import("../../../src/pairing/state");

const property = fuzz(import.meta.path);
const DEVICE = "/org/bluez/hci0/dev_00_11_22_33_44_03" as ObjectPath;
const OTHER = "/org/bluez/hci0/dev_00_11_22_33_44_04" as ObjectPath;
const SERVICE_UNKNOWN = "org.freedesktop.DBus.Error.ServiceUnknown";
const CANCELED = "org.bluez.Error.AuthenticationCanceled";

function helper(message: HelperMessage): Action {
    return { type: "helper", message };
}

function ready(id: string, bluezOwner: string | null = ":1.4"): Action {
    return helper({ type: "ready", id, agent_path: "/agent", unique_name: ":1.9", bluez_owner: bluezOwner });
}

function error(id: string, name: string, message = "from the helper"): Action {
    return helper({ type: "error", id, name, message });
}

function result(id: string): Action {
    return helper({ type: "result", id });
}

function paired(id: string, device: ObjectPath = DEVICE): Action {
    return helper({ type: "paired", id, device });
}

function owner(name: string | null): Action {
    return helper({ type: "bluez", owner: name });
}

function sent(id: string, request: Sent): Action {
    return { type: "sent", id, request };
}

function claim(epoch = 1): Sent {
    return { kind: "set-default", on: true, epoch };
}

function drop(epoch = 1, automatic = false): Sent {
    return { kind: "set-default", on: false, epoch, automatic };
}

function cancelOf(pairId: string, device: ObjectPath = DEVICE): Sent {
    return { kind: "cancel", device, pairId };
}

function visibility(hidden: boolean): Action {
    return { type: "visibility", hidden };
}

function run(actions: readonly Action[], from: State = INITIAL_STATE): State {
    return actions.reduce(reduce, from);
}

function titles(state: State): string[] {
    return state.notices.map((notice) => `${notice.variant}: ${notice.title}`);
}

function phase(state: State, device: ObjectPath = DEVICE): string | undefined {
    const pair = state.pairs.get(device);

    return pair === undefined ? undefined : pairPhase(pair);
}

/** What the reducer must hold after a stopped helper's exit, field by field: nothing kept but the notices. */
const FRESH: State = {
    helper: { kind: "starting" },
    helloId: null,
    helloPending: false,
    answerHere: "off",
    dropOwed: false,
    epoch: 0,
    staleClaim: false,
    pairs: new Map(),
    notices: [],
    sent: new Map(),
    nextNotice: 1,
};

/** Said hello as m1 and heard ready: where most sequences start. */
const READY = run([{ type: "hello-sent", id: "m1" }, ready("m1")]);
/** Holds the opt-in through m2. */
const CLAIMED = run([sent("m2", claim()), result("m2")], READY);
/** Pairing DEVICE through m3. */
const PAIRING = run([sent("m3", { kind: "pair", device: DEVICE })], READY);
/** Cancelling that Pair through m4. */
const CANCELLING = run([sent("m4", cancelOf("m3"))], PAIRING);

describe("the helper's standing", () => {
    test("starting until a ready names bluetoothd's owner; a ready without one is unavailable", () => {
        expect(INITIAL_STATE.helper).toEqual({ kind: "starting" });
        expect(run([{ type: "hello-sent", id: "m1" }]).helper).toEqual({ kind: "starting" });
        expect(READY.helper).toEqual({ kind: "ready" });
        expect(run([{ type: "hello-sent", id: "m1" }, ready("m1", null)]).helper).toEqual({ kind: "unavailable" });
    });

    test("the owner leaving makes the helper unavailable; its return is starting until the next ready", () => {
        const gone = run([owner(null)], READY);
        expect(gone.helper).toEqual({ kind: "unavailable" });

        const back = run([owner(":1.5")], gone);
        expect(back.helper).toEqual({ kind: "starting" });
        expect(run([ready("m1", ":1.5")], back).helper).toEqual({ kind: "ready" });

        // an owner change the helper never lost
        expect(run([owner(":1.5")], READY).helper).toEqual({ kind: "ready" });
    });

    test("an error for the hello id fails the helper with its own words; a retry starts it again", () => {
        const failed = run([{ type: "hello-sent", id: "m1" }, error("m1", SERVICE_UNKNOWN)]);
        expect(failed.helper).toEqual({ kind: "failed", message: "The Bluetooth service is not available." });
        expect(titles(failed)).toEqual([]);

        const refused = run([{ type: "hello-sent", id: "m1" }, error("m1", "org.bluez.Error.AlreadyExists")]);
        expect(refused.helper).toEqual({
            kind: "failed",
            message: "A pairing agent is already registered for this session.",
        });

        expect(run([{ type: "hello-sent", id: "m9" }], failed).helper).toEqual({ kind: "starting" });
        expect(run([owner(null), owner(":1.6")], failed).helper).toEqual(failed.helper);
    });

    // The registration sentence translates when the failure is reduced, not when the module loads.
    test("a registration failure's sentence goes through gettext when it is reduced", async () => {
        await gettext.withImplementation((text) => `[${text}]`, async () => {
            const refused = run([{ type: "hello-sent", id: "m1" }, error("m1", "org.bluez.Error.AlreadyExists")]);
            expect(refused.helper).toEqual({
                kind: "failed",
                message: "[A pairing agent is already registered for this session.]",
            });
        });
    });

    test("an error for a hello that ready already answered is stale and changes nothing", () => {
        expect(reduce(READY, error("m1", SERVICE_UNKNOWN))).toBe(READY);
        expect(reduce(CLAIMED, error("m1", "org.bluez.Error.AlreadyExists"))).toBe(CLAIMED);
    });

    test("a refused intent says why: the service is not running, or pairing is not available yet", () => {
        expect(titles(run([{ type: "refused" }], run([owner(null)], READY)))).toEqual([
            "warning: The Bluetooth service is not running.",
        ]);
        expect(titles(run([{ type: "refused" }]))).toEqual(["warning: Pairing is not available right now."]);
    });

    test("the helper's requests and their ends are the prompt host's business: the reducer leaves them alone", () => {
        const request: PairingRequest = {
            type: "request",
            req: "r1",
            kind: "confirm",
            device: DEVICE,
            incoming: true,
            passkey: 42817,
            deadline_ms: 55000,
        };
        expect(reduce(CLAIMED, helper(request))).toBe(CLAIMED);
        expect(reduce(CLAIMED, helper({ type: "request-cancelled", req: "r1" }))).toBe(CLAIMED);
        expect(reduce(CLAIMED, helper({ type: "log", level: "warn", text: "noise" }))).toBe(CLAIMED);
    });
});

describe("the opt-in", () => {
    test("claiming until the answer: a result holds it, an error ends it with the reason", () => {
        const claiming = run([sent("m2", claim())], READY);
        expect([claiming.answerHere, answersHere(claiming), answerHereBusy(claiming)]).toEqual([
            "claiming",
            true,
            true,
        ]);

        expect([CLAIMED.answerHere, answersHere(CLAIMED), answerHereBusy(CLAIMED)]).toEqual(["on", true, false]);

        const refused = run([error("m2", "org.bluez.Error.InvalidArguments")], claiming);
        expect([refused.answerHere, answersHere(refused)]).toEqual(["off", false]);
        expect(refused.notices.map((notice) => [notice.variant, notice.title, notice.detail])).toEqual([
            [
                "danger",
                "Could not change who answers pairing requests",
                "Bluetooth did not accept this session as a pairing agent.",
            ],
        ]);
    });

    test("dropping until the answer: a result ends it, an error keeps it with the reason", () => {
        const dropping = run([sent("m3", drop())], CLAIMED);
        expect([dropping.answerHere, answersHere(dropping), answerHereBusy(dropping)]).toEqual([
            "dropping",
            false,
            true,
        ]);

        expect(run([result("m3")], dropping).answerHere).toBe("off");

        const kept = run([error("m3", "org.bluez.Error.DoesNotExist")], dropping);
        expect(kept.answerHere).toBe("on");
        expect(kept.notices.map((notice) => notice.detail)).toEqual([
            "Bluetooth no longer knows this session's pairing agent.",
        ]);
    });
});

describe("the opt-in and the page's sight", () => {
    test("a hide while the opt-in is held owes one drop; the drop is sent once, in sight again or not", () => {
        expect(shouldDropClaim(CLAIMED)).toBe(false);
        const hidden = run([visibility(true)], CLAIMED);
        expect([hidden.dropOwed, shouldDropClaim(hidden)]).toEqual([true, true]);
        expect(shouldDropClaim(run([visibility(false)], hidden))).toBe(true);

        const dropping = run([sent("m3", drop(1, true))], hidden);
        expect([dropping.dropOwed, shouldDropClaim(dropping)]).toEqual([false, false]);

        // a failed drop stays as it is until the page hides again
        const failed = run([error("m3", "org.bluez.Error.NotReady")], dropping);
        expect([failed.answerHere, shouldDropClaim(failed), titles(failed)]).toEqual([
            "on",
            false,
            ["danger: Could not change who answers pairing requests"],
        ]);
        expect(shouldDropClaim(run([visibility(true)], failed))).toBe(true);
    });

    test("a hide while a claim is on its way owes the drop for when it lands; a hide with nothing held owes nothing", () => {
        const claiming = run([sent("m2", claim())], READY);
        const hidThenShown = run([visibility(true), visibility(false)], claiming);
        expect([hidThenShown.dropOwed, shouldDropClaim(hidThenShown)]).toEqual([true, false]);

        const landed = run([result("m2")], hidThenShown);
        expect([landed.answerHere, shouldDropClaim(landed)]).toEqual(["on", true]);

        const failed = run([error("m2", "org.bluez.Error.NotReady")], hidThenShown);
        expect([failed.answerHere, failed.dropOwed]).toEqual(["off", false]);

        // hidden before any claim: the next claim is the user's, made in sight, and stays
        const shownAgain = run([visibility(true), visibility(false), sent("m2", claim())], READY);
        expect([shownAgain.dropOwed, shouldDropClaim(run([result("m2")], shownAgain))]).toEqual([false, false]);
    });

    test("a claim granted under an earlier epoch is stale: the page gives it up once the helper is ready", () => {
        // the claim went out under epoch 1; the owner left and returned; the helper granted it before its ready
        const granted = run([sent("m2", claim()), owner(null), owner(":1.5"), result("m2")], READY);
        expect([granted.answerHere, granted.staleClaim, shouldDropClaim(granted)]).toEqual(["off", true, false]);
        expect(decide(granted, { kind: "answer-here", on: false })).toBe("ignore");

        const readyAgain = run([ready("m1", ":1.5")], granted);
        expect([readyAgain.answerHere, readyAgain.staleClaim, shouldDropClaim(readyAgain)]).toEqual([
            "off",
            true,
            true,
        ]);
        expect(decide(readyAgain, { kind: "answer-here", on: false })).toBe("send");

        const dropping = run([sent("m3", drop(2, true))], readyAgain);
        expect([dropping.answerHere, dropping.staleClaim]).toEqual(["dropping", false]);
        expect(run([result("m3")], dropping).answerHere).toBe("off");

        // granted after a fresh ready (the owner left and returned before the result): stale as well
        const afterReady = run([sent("m2", claim()), owner(null), owner(":1.5"), ready("m1", ":1.5")], READY);
        expect(shouldDropClaim(run([result("m2")], afterReady))).toBe(true);
        // a claim answered under its own epoch is the user's switch, on
        expect(run([sent("m2", claim()), result("m2")], READY).answerHere).toBe("on");
        // a stale error has nothing to undo
        const staleError = run([sent("m2", claim()), owner(null), error("m2", "org.bluez.Error.NotReady")], READY);
        expect([staleError.staleClaim, answerHereBusy(staleError)]).toEqual([false, false]);
    });
});

describe("the opt-in across a release", () => {
    test("a release ends the epoch too: a claim granted after it is stale and given up", () => {
        // a Pair of ours kept the agent registered; bluetoothd released it while the claim was on its way; the
        // helper registered again for the Pair, granted the claim, and the Pair ended
        const released = run([sent("m4", claim()), helper({ type: "released" })], PAIRING);
        expect([released.answerHere, released.epoch, answerHereBusy(released)]).toEqual(["off", 2, true]);

        const granted = run([result("m4")], released);
        expect([granted.answerHere, granted.staleClaim, shouldDropClaim(granted)]).toEqual(["off", true, true]);
        expect(decide(granted, { kind: "answer-here", on: false })).toBe("send");

        // the helper's order: the Pair ends first (its result), the agent unregisters, then the drop is answered
        const pairEnded = run([sent("m5", drop(2, true)), result("m3")], granted);
        expect([pairEnded.pairs.size, pairEnded.answerHere, answerHereBusy(pairEnded)]).toEqual([0, "dropping", true]);

        const settled = run([result("m5")], pairEnded);
        expect([settled.answerHere, settled.staleClaim, answerHereBusy(settled)]).toEqual(["off", false, false]);
    });

    test("a send that raced a release is recorded as outstanding only; its stale answer frees the switch", () => {
        // the switch was on under epoch 1; a release landed (epoch 2); the click's callback still sent under epoch 1
        const released = run([helper({ type: "released" })], CLAIMED);
        const raced = run([sent("m3", drop(1))], released);
        expect([raced.answerHere, raced.epoch, answerHereBusy(raced), raced.sent.size]).toEqual(["off", 2, true, 1]);

        const dropped = run([result("m3")], raced);
        expect([dropped.answerHere, answerHereBusy(dropped), dropped.sent.size]).toEqual(["off", false, 0]);
        expect(decide(dropped, { kind: "answer-here", on: true })).toBe("send");

        // the same race with a claim: a failure frees the switch, a grant is stale and given up
        const claimRaced = run([sent("m4", claim(1))], released);
        expect([claimRaced.answerHere, answerHereBusy(claimRaced)]).toEqual(["off", true]);
        const claimFailed = run([error("m4", "org.bluez.Error.NotReady")], claimRaced);
        expect([claimFailed.answerHere, answerHereBusy(claimFailed), titles(claimFailed)]).toEqual([
            "off",
            false,
            ["warning: This session no longer answers pairing requests."],
        ]);
        const claimGranted = run([result("m4")], claimRaced);
        expect([claimGranted.answerHere, claimGranted.staleClaim, shouldDropClaim(claimGranted)]).toEqual([
            "off",
            true,
            true,
        ]);
    });
});

describe("the opt-in while a set-default is outstanding", () => {
    test("while a set-default is outstanding the switch is busy and a new opt-in waits; a stale answer never flips it", () => {
        // the claim went out under epoch 1; the owner left and returned; the helper is ready again (epoch 2)
        const unanswered = run([sent("m2", claim()), owner(null), owner(":1.5"), ready("m1", ":1.5")], READY);
        expect([unanswered.answerHere, answerHereBusy(unanswered)]).toEqual(["off", true]);
        expect(decide(unanswered, { kind: "answer-here", on: true })).toBe("ignore");

        // the stale claim fails: nothing to undo, the switch is free again
        const failed = run([error("m2", "org.bluez.Error.NotReady")], unanswered);
        expect([failed.answerHere, failed.staleClaim, answerHereBusy(failed), titles(failed)]).toEqual([
            "off",
            false,
            false,
            [],
        ]);
        expect(decide(failed, { kind: "answer-here", on: true })).toBe("send");

        // the stale claim lands: the page gives it up before it takes a new one
        const landed = run([result("m2")], unanswered);
        expect([landed.answerHere, landed.staleClaim, answerHereBusy(landed), shouldDropClaim(landed)]).toEqual([
            "off",
            true,
            true,
            true,
        ]);
        expect(decide(landed, { kind: "answer-here", on: true })).toBe("ignore");
        expect(decide(landed, { kind: "answer-here", on: false })).toBe("send");
        const dropped = run([sent("m3", drop(2, true)), result("m3")], landed);
        expect([dropped.answerHere, dropped.staleClaim, answerHereBusy(dropped)]).toEqual(["off", false, false]);
        expect(decide(dropped, { kind: "answer-here", on: true })).toBe("send");
    });
});

describe("the opt-in and what ends it", () => {
    test("a fresh ready, the owner leaving, or a release ends the opt-in; only the release says so", () => {
        expect(run([ready("m1")], CLAIMED).answerHere).toBe("off");

        const gone = run([owner(null)], CLAIMED);
        expect([gone.answerHere, titles(gone)]).toEqual(["off", []]);

        const released = run([helper({ type: "released" })], CLAIMED);
        expect([released.answerHere, titles(released)]).toEqual([
            "off",
            ["warning: This session no longer answers pairing requests."],
        ]);
        expect(titles(run([helper({ type: "released" })], READY))).toEqual([]);
    });

    test("an answer that finds the opt-in already settled by something else changes nothing", () => {
        const dropping = run([sent("m3", drop())], CLAIMED);
        const gone = run([owner(null)], dropping);
        expect(gone.answerHere).toBe("off");

        const answered = run([error("m3", "org.freedesktop.DBus.Error.NameHasNoOwner")], gone);
        expect([answered.answerHere, titles(answered), answered.sent.size]).toEqual(["off", [], 0]);
    });
});

describe("pairs in flight", () => {
    test("pairing, then finishing once the helper saw the device bonded; a paired for another id is ignored", () => {
        expect(PAIRING.pairs.get(DEVICE)).toEqual({
            id: "m3",
            alias: "",
            bonded: false,
            cancel: null,
            cancelled: false,
            ended: false,
        });
        expect(phase(PAIRING)).toBe("pairing");

        const bonded = run([paired("m3")], PAIRING);
        expect(phase(bonded)).toBe("finishing");
        expect(run([paired("m8")], PAIRING)).toBe(PAIRING);
        expect(run([paired("m3", OTHER)], PAIRING)).toBe(PAIRING);

        const done = run([{ type: "alias", id: "m3", device: DEVICE, alias: "Test phone" }, result("m3")], bonded);
        expect([done.pairs.size, titles(done)]).toEqual([0, ["success: Test phone paired."]]);
    });

    test("a Pair finishing before its alias read names the device by the address its path carries", () => {
        const done = run([paired("m3"), result("m3")], PAIRING);
        expect(titles(done)).toEqual(["success: 00:11:22:33:44:03 paired."]);
    });

    test("a cancel names its Pair: cancelling until it settles, the device busy until both have", () => {
        expect(phase(CANCELLING)).toBe("cancelling");
        expect(declines(CANCELLING, DEVICE)).toBe(true);
        expect(decide(CANCELLING, { kind: "cancel", device: DEVICE })).toBe("ignore");

        // the Pair ends first: the row stays busy until the cancel's answer
        const pairEnded = run([error("m3", CANCELED)], CANCELLING);
        expect([pairEnded.pairs.get(DEVICE)?.ended, phase(pairEnded), titles(pairEnded)]).toEqual([
            true,
            "cancelling",
            ["info: Pairing was cancelled."],
        ]);
        expect(decide(pairEnded, { kind: "pair", device: DEVICE })).toBe("ignore");
        expect(decide(pairEnded, { kind: "cancel", device: DEVICE })).toBe("ignore");
        const settled = run([result("m4")], pairEnded);
        expect([settled.pairs.size, settled.sent.size]).toEqual([0, 0]);
        // the cancel failing after the Pair ended has nothing left to say: the Pair's own outcome was the word
        const lateFailure = run([error("m4", "org.bluez.Error.NotReady")], pairEnded);
        expect([lateFailure.pairs.size, titles(lateFailure)]).toEqual([0, ["info: Pairing was cancelled."]]);

        // the cancel settles first: bluetoothd ends the Pair, so the row stays cancelling and takes no second cancel
        const cancelLanded = run([result("m4")], CANCELLING);
        expect([phase(cancelLanded), cancelLanded.pairs.get(DEVICE)?.cancel]).toEqual(["cancelling", null]);
        expect(decide(cancelLanded, { kind: "cancel", device: DEVICE })).toBe("ignore");
        expect(declines(cancelLanded, DEVICE)).toBe(true);
        expect(run([error("m3", CANCELED)], cancelLanded).pairs.size).toBe(0);
    });

    test("a failed cancel leaves the Pair cancellable again, with a word unless there was nothing to cancel", () => {
        const failed = run([error("m4", "org.bluez.Error.NotReady")], CANCELLING);
        expect([phase(failed), titles(failed)]).toEqual(["pairing", ["danger: Could not cancel pairing"]]);
        expect(failed.notices[0]?.detail).toBe("Turn Bluetooth on first.");
        expect(decide(failed, { kind: "cancel", device: DEVICE })).toBe("send");

        const pointless = run([error("m4", "org.bluez.Error.DoesNotExist")], CANCELLING);
        expect([phase(pointless), titles(pointless)]).toEqual(["pairing", []]);

        const bondedMeanwhile = run([paired("m3"), error("m4", "org.bluez.Error.AlreadyExists")], CANCELLING);
        expect([phase(bondedMeanwhile), titles(bondedMeanwhile)]).toEqual(["finishing", []]);
        expect(decide(bondedMeanwhile, { kind: "cancel", device: DEVICE })).toBe("ignore");
    });

    test("a cancel is a send like any other: nothing goes out while the helper is unavailable", () => {
        // the owner left mid-pairing: the Pair's entry is still there, the helper is not
        const unavailable = run([owner(null)], PAIRING);
        expect(decide(unavailable, { kind: "cancel", device: DEVICE })).toBe("ignore");
        expect(decide(PAIRING, { kind: "cancel", device: DEVICE })).toBe("send");
    });
});

describe("pairs that replace one another", () => {
    test("a cancel for an earlier Pair of the device never touches the Pair that replaced it", () => {
        const replaced = run(
            [
                { type: "exit", exit: { kind: "failed", message: "The pairing helper exited" } },
                { type: "hello-sent", id: "m5" },
                ready("m5"),
                sent("m6", { kind: "pair", device: DEVICE }),
                sent("m7", cancelOf("m3")),
            ],
            CANCELLING,
        );
        expect(replaced.pairs.get(DEVICE)).toEqual({
            id: "m6",
            alias: "",
            bonded: false,
            cancel: null,
            cancelled: false,
            ended: false,
        });
        expect(run([result("m7")], replaced).pairs.get(DEVICE)).toEqual(replaced.pairs.get(DEVICE));
    });

    test("a second Pair for a busy device never displaces the first; only the first's outcome frees the row", () => {
        const twice = run(
            [sent("m4", { kind: "pair", device: DEVICE }), error("m4", "org.bluez.Error.InProgress")],
            PAIRING,
        );

        expect([...twice.pairs.keys()]).toEqual([DEVICE]);
        expect(twice.pairs.get(DEVICE)?.id).toBe("m3");
        expect(titles(twice)).toEqual([]);
        expect(run([result("m3")], twice).pairs.size).toBe(0);
    });

    test("an alias read for an earlier Pair never labels the replacement Pair for the same device", () => {
        const replaced = run(
            [
                { type: "exit", exit: { kind: "failed", message: "The pairing helper exited" } },
                { type: "hello-sent", id: "m4" },
                ready("m4"),
                sent("m5", { kind: "pair", device: DEVICE }),
                { type: "alias", id: "m3", device: DEVICE, alias: "Old phone" },
            ],
            PAIRING,
        );
        expect(replaced.pairs.get(DEVICE)?.alias).toBe("");

        const named = run([{ type: "alias", id: "m5", device: DEVICE, alias: "Test phone" }], replaced);
        expect(named.pairs.get(DEVICE)?.alias).toBe("Test phone");
    });

    test("a failed Pair ends with a danger notice naming the error", () => {
        const failed = run([error("m3", "org.bluez.Error.AuthenticationFailed")], PAIRING);

        expect(failed.notices.map((notice) => [notice.variant, notice.detail])).toEqual([
            ["danger", "org.bluez.Error.AuthenticationFailed: from the helper"],
        ]);
    });
});

describe("the helper's exit", () => {
    // two notices on the board (a failed Pair, a failed drop), another Pair out, the page hidden
    const BUSY = run(
        [
            sent("m3", { kind: "pair", device: OTHER }),
            error("m3", "org.bluez.Error.AuthenticationFailed"),
            sent("m4", { kind: "pair", device: DEVICE }),
            sent("m5", drop()),
            error("m5", "org.bluez.Error.NotReady"),
            visibility(true),
        ],
        CLAIMED,
    );

    test("stopped resets everything but the notices; failed does the same and says why", () => {
        expect(titles(BUSY)).toEqual([
            "danger: The devices could not verify each other.",
            "danger: Could not change who answers pairing requests",
        ]);
        expect([BUSY.pairs.size, BUSY.sent.size, BUSY.answerHere, BUSY.dropOwed]).toEqual([1, 1, "on", true]);

        const stopped = run([{ type: "exit", exit: { kind: "stopped" } }], BUSY);
        const kept: State["notices"][number][] = [
            {
                id: 1,
                variant: "danger",
                title: "The devices could not verify each other.",
                detail: "org.bluez.Error.AuthenticationFailed: from the helper",
            },
            {
                id: 2,
                variant: "danger",
                title: "Could not change who answers pairing requests",
                detail: "This session's pairing agent is not registered.",
            },
        ];
        expect(stopped).toEqual({ ...FRESH, notices: kept, nextNotice: 3 });

        const failed = run([{ type: "exit", exit: { kind: "failed", message: "The pairing helper exited" } }], BUSY);
        const helper = { kind: "failed", message: "The pairing helper exited" } as const;
        expect(failed).toEqual({ ...FRESH, helper, notices: kept, nextNotice: 3 });
    });
});

describe("decide", () => {
    const UNAVAILABLE = run([owner(null)], READY);

    test.each([
        ["pair while ready", READY, { kind: "pair", device: DEVICE }, "send"],
        ["pair while unavailable", UNAVAILABLE, { kind: "pair", device: DEVICE }, "refuse"],
        ["pair before ready", INITIAL_STATE, { kind: "pair", device: DEVICE }, "refuse"],
        ["pair a device already pairing", PAIRING, { kind: "pair", device: DEVICE }, "ignore"],
        ["cancel a plain pairing", PAIRING, { kind: "cancel", device: DEVICE }, "send"],
        ["cancel a finishing pairing", run([paired("m3")], PAIRING), { kind: "cancel", device: DEVICE }, "ignore"],
        ["cancel while a cancel is out", CANCELLING, { kind: "cancel", device: DEVICE }, "ignore"],
        ["cancel nothing", READY, { kind: "cancel", device: DEVICE }, "ignore"],
        ["opt in while ready and off", READY, { kind: "answer-here", on: true }, "send"],
        ["opt in while on", CLAIMED, { kind: "answer-here", on: true }, "ignore"],
        ["opt out while on", CLAIMED, { kind: "answer-here", on: false }, "send"],
        ["opt out while off", READY, { kind: "answer-here", on: false }, "ignore"],
        ["opt in while unavailable", UNAVAILABLE, { kind: "answer-here", on: true }, "ignore"],
    ] as const)("%s", (_name, state, intent, decision) => {
        expect(decide(state, intent as Intent)).toBe(decision);
    });
});

// -- the properties ------------------------------------------------------------------------------------------

const DEVICES = [DEVICE, OTHER] as const;
const ERROR_NAMES = [
    CANCELED,
    "org.bluez.Error.AlreadyExists",
    "org.bluez.Error.InProgress",
    "org.bluez.Error.NotReady",
    "org.freedesktop.DBus.Error.NameHasNoOwner",
    SERVICE_UNKNOWN,
] as const;
const REQUEST_KINDS = ["confirm", "authorize", "display-passkey"] as const;
type Variant = State["notices"][number]["variant"];
/** The notice a Pair's failure with each name earns: plain news for an outcome the user caused, else an alarm. */
const OUTCOME_NOTICES: Readonly<Record<(typeof ERROR_NAMES)[number], readonly [Variant, string]>> = {
    [CANCELED]: ["info", "Pairing was cancelled."],
    "org.bluez.Error.AlreadyExists": ["info", "This device is already paired."],
    "org.bluez.Error.InProgress": ["danger", "This operation is already in progress."],
    "org.bluez.Error.NotReady": ["danger", "Turn Bluetooth on first."],
    "org.freedesktop.DBus.Error.NameHasNoOwner": ["danger", "The Bluetooth service is not running."],
    [SERVICE_UNKNOWN]: ["danger", "The Bluetooth service is not installed or cannot be started."],
};
/** What a set-default failure with each name says behind the title: the registration's own sentences first. */
const REGISTRATION_DETAILS: Readonly<Record<(typeof ERROR_NAMES)[number], string>> = {
    [CANCELED]: "Pairing was cancelled.",
    "org.bluez.Error.AlreadyExists": "A pairing agent is already registered for this session.",
    "org.bluez.Error.InProgress": "A change to who answers pairing requests is already in progress.",
    "org.bluez.Error.NotReady": "This session's pairing agent is not registered.",
    "org.freedesktop.DBus.Error.NameHasNoOwner": "The Bluetooth service is not running.",
    [SERVICE_UNKNOWN]: "The Bluetooth service is not available.",
};
/** The helper's message in every generated error; a danger notice for a Pair quotes name and message. */
const LATE = "late";
type Notice = readonly [variant: Variant, title: string, detail: string];
type Board = State["notices"][number];

/** The address each generated device's path carries: the name a success notice uses while the alias read is pending. */
const ADDRESSES: Readonly<Record<string, string>> = {
    [DEVICE]: "00:11:22:33:44:03",
    [OTHER]: "00:11:22:33:44:04",
};

/** A Pair's outcome: its success, or its failure's sentence, with the raw error behind an alarm. */
function pairNotice(d: ObjectPath, ok: boolean, name: (typeof ERROR_NAMES)[number]): Notice {
    if (ok) {
        return ["success", `${ADDRESSES[d]} paired.`, ""];
    }
    const [variant, sentence] = OUTCOME_NOTICES[name];

    return [variant, sentence, variant === "danger" ? `${name}: ${LATE}` : ""];
}

/**
 * A failed cancel is news only when there was something to cancel: a reason other than nothing-to-do, and a Pair
 * still running (one that ended meanwhile had its own say); a cancel that landed says nothing itself.
 */
function cancelNotice(ok: boolean, name: (typeof ERROR_NAMES)[number]): Notice[] {
    const [variant, sentence] = OUTCOME_NOTICES[name];

    return !ok && variant === "danger" ? [["danger", "Could not cancel pairing", sentence]] : [];
}

type Event =
    | { readonly kind: "launch" }
    | { readonly kind: "intent"; readonly intent: Intent }
    | { readonly kind: "visibility"; readonly hidden: boolean }
    | { readonly kind: "ready"; readonly owner: boolean }
    | { readonly kind: "outcome"; readonly which: number; readonly ok: boolean; readonly name: string }
    | { readonly kind: "paired"; readonly which: number }
    | { readonly kind: "released" }
    | { readonly kind: "bluez"; readonly owner: boolean }
    | { readonly kind: "exit"; readonly stopped: boolean }
    | { readonly kind: "request"; readonly device: ObjectPath; readonly prompt: (typeof REQUEST_KINDS)[number] }
    | { readonly kind: "request-cancelled" }
    | { readonly kind: "dismiss"; readonly which: number }
    | { readonly kind: "noise" };

const device = fc.constantFrom(...DEVICES);
const intent: fc.Arbitrary<Intent> = fc.oneof(
    device.map((d) => ({ kind: "pair", device: d }) as const),
    device.map((d) => ({ kind: "cancel", device: d }) as const),
    fc.boolean().map((on) => ({ kind: "answer-here", on }) as const),
);
const event: fc.Arbitrary<Event> = fc.oneof(
    { weight: 2, arbitrary: fc.constant({ kind: "launch" } as const) },
    { weight: 6, arbitrary: intent.map((i) => ({ kind: "intent", intent: i }) as const) },
    { weight: 3, arbitrary: fc.boolean().map((h) => ({ kind: "visibility", hidden: h }) as const) },
    { weight: 2, arbitrary: fc.boolean().map((o) => ({ kind: "ready", owner: o }) as const) },
    {
        weight: 7,
        arbitrary: fc
            .record({ which: fc.nat(9), ok: fc.boolean(), name: fc.constantFrom(...ERROR_NAMES) })
            .map((o) => ({ kind: "outcome", ...o }) as const),
    },
    { weight: 2, arbitrary: fc.nat(3).map((w) => ({ kind: "paired", which: w }) as const) },
    { weight: 1, arbitrary: fc.constant({ kind: "released" } as const) },
    { weight: 1, arbitrary: fc.boolean().map((o) => ({ kind: "bluez", owner: o }) as const) },
    { weight: 1, arbitrary: fc.boolean().map((s) => ({ kind: "exit", stopped: s }) as const) },
    {
        weight: 2,
        arbitrary: fc
            .record({ device, prompt: fc.constantFrom(...REQUEST_KINDS) })
            .map((r) => ({ kind: "request", ...r }) as const),
    },
    { weight: 1, arbitrary: fc.constant({ kind: "request-cancelled" } as const) },
    { weight: 2, arbitrary: fc.nat(5).map((w) => ({ kind: "dismiss", which: w }) as const) },
    { weight: 1, arbitrary: fc.constant({ kind: "noise" } as const) },
);
/** React commits a batch at a time: the runtime's effect runs after the batch, not after each event. */
const batch = fc.array(event, { minLength: 1, maxLength: 4, size: "max" });
/** A page session: the lengths run up to the cap, so the opt-in gets held and the Pairs get answered. */
const batches = (maxLength: number) => fc.array(batch, { maxLength, size: "max" });

const NOISE: HelperMessage = { type: "log", level: "info", text: "noise" };
type OptIn = "off" | "claiming" | "on" | "dropping";
type HelperKind = State["helper"]["kind"];

interface SetDefaultSent {
    readonly on: boolean;
    readonly epoch: number;
}

interface Ledger {
    readonly pair: string;
    readonly pairSettled: boolean;
    readonly cancel: string | null;
    readonly cancelled: boolean;
    readonly bonded: boolean;
}

/**
 * The provider as the page sees it, with books of its own. The model generates every event, so it knows what the
 * helper said and what the page sent; from that alone it works out what the switch, the busy set, the declines,
 * the notices and the decisions must read. It reads the reducer's public state only to compare it with those
 * books, never to derive an expectation. The helper it talks to is an operation model: it answers ids the page
 * issued, once each or again later, and ids nobody issued.
 */
class Model {
    state = INITIAL_STATE;
    running = false;
    helper: HelperKind = "starting";
    helloId: string | null = null;
    helloPending = false;
    epoch = 0;
    optIn: OptIn = "off";
    staleGrant = false;
    dropOwed = false;
    /** The automatic drop the runtime's effect sent after the last batch, if any. */
    autoDropSent = false;
    nextId = 0;
    nextReq = 0;
    /** Every id the page sent and the helper has not answered yet, the set-defaults among them with their terms. */
    readonly issued = new Set<string>();
    readonly outstanding = new Map<string, SetDefaultSent>();
    readonly ledger = new Map<ObjectPath, Ledger>();
    /** Ids the helper already answered or the exit swept; an answer for one of them changes nothing. */
    readonly stale: string[] = [];
    /** The notice board as it must read: one notice per outcome that earned one, less those dismissed. */
    readonly board: Board[] = [];
    /** The id the next notice gets; a dismissal never gives a number back. */
    nextNoticeId = 1;
    /** Ids dismissed already; dismissing one again changes nothing. */
    readonly dismissed: number[] = [];

    /** One React batch: the events land, then the runtime's effect runs once, then the facts are checked. */
    applyBatch(events: readonly Event[]): void {
        for (const next of events) {
            this.apply(next);
        }
        this.check();
        this.effect();
        this.check();
    }

    private apply(event: Event): void {
        switch (event.kind) {
            case "launch":
                if (!this.running) {
                    this.running = true;
                    this.helper = "starting";
                    this.helloPending = true;
                    this.helloId = this.fresh();
                    this.reduceWith({ type: "hello-sent", id: this.helloId });
                }
                return;
            case "intent":
                this.act(event.intent);
                return;
            case "visibility":
                if (event.hidden && (this.optIn === "on" || this.optIn === "claiming")) {
                    this.dropOwed = true;
                }
                this.reduceWith({ type: "visibility", hidden: event.hidden });
                return;
            case "exit":
                this.exit(event.stopped);
                return;
            case "dismiss":
                this.dismiss(event.which);
                return;
            default:
                if (this.running) {
                    this.helperMessage(event);
                }
        }
    }

    /** What the runtime does after a commit: give the claim up when the state says so. */
    private effect(): void {
        const expected = this.staleGrant ? this.helper === "ready" : this.optIn === "on" && this.dropOwed;
        expect(shouldDropClaim(this.state)).toBe(expected);
        this.autoDropSent = expected && this.act({ kind: "answer-here", on: false, automatic: true });
    }

    /** The decision the books call for: the one `decide` must give, manual or automatic alike. */
    private expectedDecision(wanted: Intent): Decision {
        const ready = this.helper === "ready";
        if (wanted.kind === "pair") {
            if (this.busy(wanted.device)) {
                return "ignore";
            }

            return ready ? "send" : "refuse";
        }
        if (wanted.kind === "cancel") {
            const entry = this.ledger.get(wanted.device);
            const cancellable =
                entry !== undefined && !entry.pairSettled && !this.cancelling(wanted.device) && !entry.bonded;

            return cancellable && ready ? "send" : "ignore";
        }

        return this.expectedSwitch(wanted.on) ? "send" : "ignore";
    }

    /** Whether a flip of the switch goes out: only to a ready helper with nothing outstanding, and only as a change. */
    private expectedSwitch(on: boolean): boolean {
        if (this.helper !== "ready" || this.outstanding.size > 0) {
            return false;
        }
        if (on) {
            return !this.staleGrant && this.optIn === "off";
        }

        return this.staleGrant || this.optIn === "on";
    }

    private busy(d: ObjectPath): boolean {
        const entry = this.ledger.get(d);

        return entry !== undefined && !(entry.pairSettled && entry.cancel === null);
    }

    private cancelling(d: ObjectPath): boolean {
        const entry = this.ledger.get(d);

        return entry !== undefined && (entry.cancel !== null || entry.cancelled);
    }

    /** The board as the page must show it: the complete notices, in order. */
    notices(): Board[] {
        return [...this.board];
    }

    private notice([variant, title, detail]: Notice): void {
        this.board.push({ id: this.nextNoticeId, variant, title, detail });
        this.nextNoticeId += 1;
    }

    /** The user dismisses a notice by id: that one goes, the numbering does not move; a stale or bogus id does nothing. */
    private dismiss(which: number): void {
        const ids = [...this.board.map((n) => n.id), ...this.dismissed.slice(-2), 0];
        const id = ids[which % ids.length] as number;
        const index = this.board.findIndex((n) => n.id === id);
        if (index === -1) {
            const before = this.state;
            this.reduceWith({ type: "dismiss", id });
            expect(this.state).toEqual(before);
            return;
        }

        this.board.splice(index, 1);
        this.dismissed.push(id);
        this.reduceWith({ type: "dismiss", id });
    }

    /** Everything the page reads, against the model's own books. */
    check(): void {
        const { state } = this;
        expect(state.helper.kind).toBe(this.helper);
        expect([...state.sent.keys()].sort()).toEqual([...this.issued].sort());
        expect(state.notices).toEqual(this.notices());
        expect(state.nextNotice).toBe(this.nextNoticeId);
        expect(answersHere(state)).toBe(this.optIn === "on" || this.optIn === "claiming");
        const transitional = this.optIn === "claiming" || this.optIn === "dropping";
        expect(answerHereBusy(state)).toBe(transitional || this.outstanding.size > 0 || this.staleGrant);
        if (answersHere(state)) {
            expect(this.helper).toBe("ready");
        }
        if (this.helper === "ready" || this.ledger.size > 0 || this.outstanding.size > 0) {
            expect(this.running).toBe(true);
        }

        for (const on of [true, false]) {
            const intent: Intent = { kind: "answer-here", on };
            expect(decide(state, intent)).toBe(this.expectedDecision(intent));
            expect(decide(state, { ...intent, automatic: true })).toBe(this.expectedDecision(intent));
        }
        this.checkPairs();
    }

    /** The busy set, the declines and the Pair decisions follow the model's own ledger, both ways. */
    private checkPairs(): void {
        const { state } = this;
        for (const d of DEVICES) {
            expect(state.pairs.has(d)).toBe(this.busy(d));
            expect(declines(state, d)).toBe(this.cancelling(d));
            for (const intent of [{ kind: "pair", device: d } as const, { kind: "cancel", device: d } as const]) {
                expect(decide(state, intent)).toBe(this.expectedDecision(intent));
            }
        }
        expect(state.pairs.size).toBe(DEVICES.filter((d) => this.busy(d)).length);
    }

    /** A cancel's answer: news only while its Pair still runs; a cancel that landed keeps the Pair cancelling. */
    private bookCancel(d: ObjectPath, entry: Ledger, ok: boolean, name: (typeof ERROR_NAMES)[number]): void {
        if (!entry.pairSettled) {
            for (const earned of cancelNotice(ok, name)) {
                this.notice(earned);
            }
        }
        this.ledger.set(d, { ...entry, cancel: null, cancelled: entry.cancelled || ok });
    }

    private fresh(): string {
        this.nextId += 1;
        return `m${this.nextId}`;
    }

    private reduceWith(action: Action): void {
        this.state = reduce(this.state, action);
    }

    /** A helper line the reducer must leave alone: the state object stays the same. */
    private ignoredBy(message: HelperMessage): void {
        const before = this.state;
        this.reduceWith(helper(message));
        expect(this.state).toBe(before);
    }

    /** The page acts on an intent: the decision must be the books' one; true when a message went out. */
    private act(wanted: Intent): boolean {
        const decision = this.expectedDecision(wanted);
        expect(decide(this.state, wanted)).toBe(decision);
        if (decision === "refuse") {
            const why =
                this.helper === "unavailable"
                    ? "The Bluetooth service is not running."
                    : "Pairing is not available right now.";
            this.notice(["warning", why, ""]);
            this.reduceWith({ type: "refused" });
            return false;
        }
        if (decision === "ignore") {
            return false;
        }

        const id = this.fresh();
        this.issued.add(id);
        this.reduceWith({ type: "sent", id, request: this.record(id, wanted) });

        return true;
    }

    /** Book a send and turn it into the reducer's record. */
    private record(id: string, wanted: Intent): Sent {
        switch (wanted.kind) {
            case "pair":
                this.ledger.set(wanted.device, {
                    pair: id,
                    pairSettled: false,
                    cancel: null,
                    cancelled: false,
                    bonded: false,
                });
                return { kind: "pair", device: wanted.device };
            case "cancel": {
                const entry = this.ledger.get(wanted.device);
                if (entry === undefined) {
                    throw new Error("a cancel was decided for a device without a Pair");
                }
                this.ledger.set(wanted.device, { ...entry, cancel: id });
                return { kind: "cancel", device: wanted.device, pairId: entry.pair };
            }
            case "answer-here":
                this.outstanding.set(id, { on: wanted.on, epoch: this.epoch });
                this.optIn = wanted.on ? "claiming" : "dropping";
                this.dropOwed = false;
                if (!wanted.on) {
                    this.staleGrant = false;
                }
                return { kind: "set-default", on: wanted.on, epoch: this.epoch, automatic: wanted.automatic === true };
        }
    }

    private exit(stopped: boolean): void {
        if (!this.running) {
            return;
        }

        this.running = false;
        for (const id of this.issued) {
            this.settle(id);
        }
        this.helper = stopped ? "starting" : "failed";
        this.helloPending = false;
        this.helloId = null;
        // the next helper starts a new count; nothing sent to the old one is outstanding any more
        this.epoch = 0;
        this.optIn = "off";
        this.staleGrant = false;
        this.dropOwed = false;
        this.outstanding.clear();
        this.ledger.clear();
        this.reduceWith({ type: "exit", exit: stopped ? { kind: "stopped" } : { kind: "failed", message: "gone" } });
    }

    /** The helper's answer, or the exit, closes the id: the record must leave `sent` with it (check compares). */
    private settle(id: string): void {
        this.issued.delete(id);
        this.stale.push(id);
    }

    /** The hello is answered: a later error for its id changes nothing. */
    private helloAnswered(): void {
        if (this.helloPending && this.helloId !== null) {
            this.stale.push(this.helloId);
        }
        this.helloPending = false;
    }

    private helperMessage(event: Exclude<Event, { kind: "launch" | "intent" | "visibility" | "exit" }>): void {
        switch (event.kind) {
            case "ready":
                this.ready(event.owner);
                return;
            case "released":
                if (this.optIn !== "off") {
                    this.notice(["warning", "This session no longer answers pairing requests.", ""]);
                }
                this.epoch += 1;
                this.optIn = "off";
                this.dropOwed = false;
                this.reduceWith(helper({ type: "released" }));
                return;
            case "bluez":
                this.ownerChanged(event.owner);
                return;
            case "outcome":
                this.outcome(event.which, event.ok, event.name);
                return;
            case "paired":
                this.paired(event.which);
                return;
            case "request":
                this.nextReq += 1;
                this.ignoredBy(this.request(event.device, event.prompt));
                return;
            case "request-cancelled":
                this.ignoredBy({ type: "request-cancelled", req: `r${this.nextReq}` });
                return;
            case "noise":
                this.ignoredBy(NOISE);
        }
    }

    /** The helper serves anew: a new epoch, the hello answered, nothing held. */
    private ready(owner: boolean): void {
        this.epoch += 1;
        this.helper = owner ? "ready" : "unavailable";
        this.helloAnswered();
        this.optIn = "off";
        this.dropOwed = false;
        this.reduceWith(
            helper({
                type: "ready",
                id: this.helloId ?? "none",
                agent_path: "/a",
                unique_name: ":1.9",
                bluez_owner: owner ? ":1.4" : null,
            }),
        );
    }

    /** bluetoothd's name changed hands: gone, nothing is held; back, the helper starts again until its ready. */
    private ownerChanged(owner: boolean): void {
        if (this.helper !== "failed") {
            if (!owner) {
                this.helper = "unavailable";
                this.optIn = "off";
                this.dropOwed = false;
            } else if (this.helper === "unavailable") {
                this.helper = "starting";
            }
        }
        this.reduceWith(helper({ type: "bluez", owner: owner ? ":1.4" : null }));
    }

    private request(d: ObjectPath, prompt: (typeof REQUEST_KINDS)[number]): PairingRequest {
        const base = { type: "request" as const, req: `r${this.nextReq}`, device: d, incoming: !this.ledger.has(d) };
        if (prompt === "display-passkey") {
            return { ...base, kind: "display-passkey", passkey: 42817, entered: 0 };
        }
        if (prompt === "confirm") {
            return { ...base, kind: "confirm", passkey: 42817, deadline_ms: 55000 };
        }

        return { ...base, kind: "authorize", deadline_ms: 55000 };
    }

    private paired(which: number): void {
        const pairs = [...this.ledger.entries()].filter(([, e]) => !e.pairSettled);
        const picked = pairs.length === 0 ? null : (pairs[which % pairs.length] as (typeof pairs)[number]);
        if (picked === null) {
            this.ignoredBy({ type: "paired", id: "bogus", device: DEVICE });
            return;
        }

        const [d, entry] = picked;
        this.ledger.set(d, { ...entry, bonded: true });
        this.reduceWith(helper({ type: "paired", id: entry.pair, device: d }));
    }

    /**
     * An answer for one outstanding id (six draws in ten, so claims and Pairs get answered before the next upset),
     * the hello's included, or a late or repeated one for an id already settled, or one for an id nobody issued.
     * The reducer must change nothing for the last two.
     */
    private outcome(which: number, ok: boolean, name: string): void {
        const hello = this.helloPending && this.helloId !== null ? [this.helloId] : [];
        const live = [...this.issued, ...hello];
        const others = [...this.stale.slice(-3), "bogus"];
        const pool = which < 6 && live.length > 0 ? live : others;
        const id = pool[which % pool.length] as string;
        const message: HelperMessage = ok ? { type: "result", id } : { type: "error", id, name, message: LATE };
        if (hello.includes(id) && !ok) {
            // the hello is answered by ready or by error, never by result: a result for its id is noise
            this.helloAnswered();
            this.helper = "failed";
            this.reduceWith(helper(message));
            return;
        }
        if (!this.issued.has(id)) {
            this.ignoredBy(message);
            return;
        }

        this.settle(id);
        if (this.outstanding.has(id)) {
            this.bookSetDefault(id, ok, name as (typeof ERROR_NAMES)[number]);
        } else {
            this.bookPair(id, ok, name as (typeof ERROR_NAMES)[number]);
        }
        this.reduceWith(helper(message));
    }

    /** What a set-default's answer means in the model's own books. */
    private bookSetDefault(id: string, ok: boolean, name: (typeof ERROR_NAMES)[number]): void {
        const change = this.outstanding.get(id);
        if (change === undefined) {
            throw new Error(`no set-default was sent as ${id}`);
        }

        this.outstanding.delete(id);
        if (change.epoch !== this.epoch || this.helper !== "ready") {
            // a stale grant is held by the helper and wanted by nobody; a stale failure left nothing behind
            if (change.on && ok) {
                this.staleGrant = true;
            }
            return;
        }

        if (!ok) {
            this.notice(["danger", "Could not change who answers pairing requests", REGISTRATION_DETAILS[name]]);
        }
        if (change.on) {
            this.optIn = ok ? "on" : "off";
            if (!ok) {
                this.dropOwed = false;
            }
        } else {
            this.optIn = ok ? "off" : "on";
        }
    }

    /**
     * A Pair's or a cancel's answer: a Pair's outcome is always news (success, or the failure's sentence), a
     * cancel's only when it failed for a reason; a cancel that landed keeps the Pair cancelling; the entry goes
     * once both settled.
     */
    private bookPair(id: string, ok: boolean, name: (typeof ERROR_NAMES)[number]): void {
        for (const [d, entry] of this.ledger) {
            if (entry.pair === id) {
                this.notice(pairNotice(d, ok, name));
                this.ledger.set(d, { ...entry, pairSettled: true });
            } else if (entry.cancel === id) {
                this.bookCancel(d, entry, ok, name);
            }
        }
        for (const [d, entry] of this.ledger) {
            if (entry.pairSettled && entry.cancel === null) {
                this.ledger.delete(d);
            }
        }
    }
}

property(
    "the pairing state keeps its invariants over any batches of page intents, visibility and helper events",
    batches(40),
    (batches) => {
        const model = new Model();
        for (const next of batches) {
            model.applyBatch(next);
        }
    },
);

property(
    "a fresh ready leaves the opt-in off and a stopped helper leaves nothing behind, whatever came before",
    fc.tuple(batches(20), fc.boolean()),
    ([batches, viaReady]) => {
        const model = new Model();
        for (const next of batches) {
            model.applyBatch(next);
        }
        model.applyBatch([{ kind: "launch" }]);
        model.applyBatch([viaReady ? { kind: "ready", owner: true } : { kind: "exit", stopped: true }]);

        if (viaReady) {
            expect(model.state.helper.kind).toBe("ready");
            expect(answersHere(model.state)).toBe(false);
            // the ready itself may have sent the drop of a claim granted under an earlier epoch; else plainly off
            expect(model.state.answerHere).toBe(model.autoDropSent ? "dropping" : "off");
        } else {
            // the notices the outcomes earned stay on the board, complete, their counter with them
            expect(model.state).toEqual({ ...FRESH, notices: model.notices(), nextNotice: model.nextNoticeId });
        }
    },
);
