// What drifts silently: a reply standing in for BlueZ's Discovering, or a power event standing in for a reply. A start
// BlueZ answered but never acted on is retried at each grace boundary, then given up with one notice and one stop; a
// start that timed out and took effect later is still stopped at the deadline; the power going ends what we asked for
// and releases what BlueZ held of ours, nothing starts when it returns, and a Scan while the adapter is off is
// refused; a scan that ran earns a fresh budget; a reply for a call that is not the one out is dropped, and a reply
// for a call whose intent moved on records BlueZ's fact (our client gone after an ok stop) but is judged no further;
// a stop that failed is tried again after a grace, three times, and a stop the page issued by itself tells the user
// nothing; another application's scan is joined without a call and never stopped; leaving releases what we asked
// for, and removal drops everything of the path's but a call still out, kept until its reply, so a replacement
// adapter inherits no client, error or deadline of ours; a swap moves starts with no issuer to the next client, and
// every call goes through the existing issuer until it is released; a closed client leaves nothing to stop, and a
// start it took with it counts as an attempt; an unchanged observation keeps the state object; a live intent always
// holds a call, a grace or its deadline; a scan of ours whose stop BlueZ refused, failed or paced stays ours on the
// bar, without a countdown; an ok stop settles for one changed observation or tick, since bluetoothd answers it before
// it announces Discovering false, a same-valued observation leaves it settling, and a call that outlived its entry
// settles nothing on a replacement; the BlueZ store gone (no owner) ends every intent and releases every issuer with
// no call, lost (its channel) ends every intent and keeps each issuer until a cleanup stop releases it; and the bar is
// idle while the adapter is off, whatever Discovering says.
import { describe, expect, test } from "bun:test";

import {
    GRACE_MS,
    INITIAL,
    MAX_STARTS,
    MAX_STOPS,
    type Outcome,
    SCAN_DURATION_MS,
    type ScanEffect,
    type ScanEvent,
    type ScanState,
    type Seen,
    type Step,
    apply,
    minutesAndSeconds,
    scanDisplay,
    secondsLeft,
} from "../../../src/adapter/scan";
import type { ObjectPath } from "../../../src/bluez/types";

const HCI0 = "/org/bluez/hci0" as ObjectPath;
/** The unique name of the bluetoothd every observation is read under, unless a row names another. */
const OWNER = ":1.5";
const ERROR = { sentence: "x", tier: "try-again", detail: "x" } as const;
const OK: Outcome = { result: "ok" };
const FAILED: Outcome = { result: "failed", error: ERROR };
const DENIED: Outcome = { result: "denied", error: ERROR };
const NOT_READY: Outcome = { result: "not-ready", error: ERROR };
const ON: Seen = { discovering: true, powered: true };
const OFF: Seen = { discovering: false, powered: true };
const DARK: Seen = { discovering: false, powered: false };

const START = (id: number, sender = 0) => ({ effect: "start", id, adapter: HCI0, sender }) as const;
const STOP = (id: number, sender = 0) => ({ effect: "stop", id, adapter: HCI0, sender }) as const;
const SWAP = (now: number): ScanEvent => ({ type: "client-swap", now });
const CLOSE = (sender: number, now: number): ScanEvent => ({ type: "client-close", sender, now });
const LOST = (now: number): ScanEvent => ({ type: "bluez-lost", now });
const GONE = (now: number): ScanEvent => ({ type: "bluez-gone", now });
const seen = (discovering: boolean, now = 0, powered = true, owner = OWNER): ScanEvent => ({
    type: "adapter-changed",
    adapter: HCI0,
    discovering,
    powered,
    owner,
    now,
});
const want = (desired: boolean, now = 0): ScanEvent => ({ type: "desired-changed", adapter: HCI0, desired, now });
const reply = (id: number, outcome: Outcome, now = 0): ScanEvent => ({
    type: "reply",
    adapter: HCI0,
    id,
    outcome,
    now,
});
const tick = (now: number): ScanEvent => ({ type: "tick", now });
const UNMOUNT = (now: number): ScanEvent => ({ type: "unmount", now });
const REMOVED: ScanEvent = { type: "adapter-removed", adapter: HCI0 };
const DISMISS: ScanEvent = { type: "dismiss", adapter: HCI0 };

function run(events: readonly ScanEvent[], from: ScanState = INITIAL): { state: ScanState; effects: Step["effects"] } {
    let state = from;
    const effects: Step["effects"][number][] = [];
    for (const event of events) {
        const step = apply(state, event);
        state = step.state;
        effects.push(...step.effects);
    }
    return { state, effects };
}

const entry = (state: ScanState) => state.entries.get(HCI0);
const display = (state: ScanState, at: Seen, now = 0) => scanDisplay(entry(state), at, now);

/** Our scan after its start (call 0) was answered ok at 0, before Discovering was seen. */
const STARTED = run([seen(false), want(true), reply(0, OK)]).state;
/** Our scan, observed running: Discovering seen at 0, deadline at SCAN_DURATION_MS; one call made. */
const RUNNING = run([seen(true)], STARTED).state;
/** The running scan after its read channel failed: the intent over, nothing sent, the issuer retained. */
const LOST_RUNNING = run([{ type: "bluez-lost", now: 100 }], RUNNING).state;

describe("apply: our scan", () => {
    test("Scan starts once; Discovering, not the reply, shows it; the deadline stops it", () => {
        const asked = run([seen(false), want(true, 0)]);
        expect(asked.effects).toEqual([START(0)]);
        expect(display(asked.state, OFF)).toEqual({ kind: "starting" });

        const answered = run([reply(0, OK, 100)], asked.state);
        expect(answered.effects).toEqual([]);
        expect(display(answered.state, OFF, 100)).toEqual({ kind: "starting" });

        const scanning = run([seen(true, 200)], answered.state);
        expect(scanning.effects).toEqual([]);
        expect(display(scanning.state, ON, 200)).toEqual({ kind: "scanning", ours: true, secondsLeft: 300 });

        const over = 200 + SCAN_DURATION_MS;
        const ended = run([tick(over)], scanning.state);
        expect(ended.effects).toEqual([STOP(1)]);
        expect(display(ended.state, ON, over)).toEqual({ kind: "stopping" });
        const released = run([reply(1, OK, over + 100), seen(false, over + 200)], ended.state);
        expect(released.effects).toEqual([]);
        expect(entry(released.state)?.issuer).toBeNull();
        expect(display(released.state, OFF, over + 200)).toEqual({ kind: "idle" });
    });

    test("starts BlueZ answered but never acted on: a retry at each grace boundary, then one notice and one stop", () => {
        let step = run([seen(false), want(true, 0), reply(0, OK, 0)]);
        expect(step.effects).toEqual([START(0)]);
        for (let n = 1; n < MAX_STARTS; n += 1) {
            const at = n * GRACE_MS;
            expect(apply(step.state, tick(at - 1)).effects).toEqual([]);
            expect(display(step.state, OFF, at - 1)).toEqual({ kind: "starting" });
            step = run([tick(at), reply(n, OK, at)], step.state);
            expect(step.effects).toEqual([START(n)]);
        }
        const last = MAX_STARTS * GRACE_MS;
        expect(display(step.state, OFF, last - 1)).toEqual({ kind: "starting" });
        expect(run([tick(last - 1)], step.state).effects).toEqual([]);

        const given = run([tick(last)], step.state);
        expect(given.effects).toEqual([STOP(MAX_STARTS)]);
        expect(entry(given.state)).toMatchObject({
            desired: false,
            lastError: { call: "start", error: null, final: true },
        });
        expect(display(given.state, OFF, last)).toEqual({ kind: "idle" });

        const released = run([reply(MAX_STARTS, OK, last + 10)], given.state);
        expect(released.effects).toEqual([]);
        expect(entry(released.state)).toMatchObject({ issuer: null, lastError: { final: true } });
        const dismissed = run([DISMISS, tick(last + 500)], released.state);
        expect(dismissed.effects).toEqual([]);
        expect(entry(dismissed.state)?.lastError).toBeNull();
    });
});

describe("apply: our scan's failed and late starts", () => {
    test("a start that timed out and took effect later is still stopped, at the deadline and not before", () => {
        const late = run([seen(false), want(true, 0), reply(0, FAILED, 15000), seen(true, 15100)]);
        expect(late.effects).toEqual([START(0)]);
        expect(entry(late.state)).toMatchObject({ desired: true, lastError: null, issuer: { sender: 0 } });
        expect(run([tick(15100 + SCAN_DURATION_MS - 1)], late.state).effects).toEqual([]);
        const ended = run([tick(15100 + SCAN_DURATION_MS)], late.state);
        expect(ended.effects).toEqual([STOP(1)]);
        expect(entry(ended.state)?.desired).toBe(false);
    });

    test("a failed start then a good one leaves no error, before Discovering confirms anything", () => {
        const retried = run([seen(false), want(true, 0), reply(0, FAILED, 0), tick(GRACE_MS)]);
        expect(retried.effects).toEqual([START(0), START(1)]);
        expect(entry(retried.state)?.lastError).toMatchObject({ call: "start", error: ERROR, final: false });
        const good = run([reply(1, OK, GRACE_MS)], retried.state);
        expect(good.effects).toEqual([]);
        expect(entry(good.state)?.lastError).toBeNull();
    });

    test("a failure answered after Discovering already matched the intent is not an error", () => {
        const start = run([seen(false), want(true, 0), seen(true, 10), reply(0, FAILED, 20)]);
        expect(start.effects).toEqual([START(0)]);
        expect(entry(start.state)?.lastError).toBeNull();
        const stop = run([want(false, 100), seen(false, 110), reply(1, FAILED, 120)], RUNNING);
        expect(stop.effects).toEqual([STOP(1)]);
        expect(entry(stop.state)?.lastError).toBeNull();
    });
});

describe("apply: budgets", () => {
    test("a scan that ran earns a fresh budget: once Discovering falls the intent starts again", () => {
        const events: ScanEvent[] = [seen(false), want(true, 0), reply(0, FAILED, 0), tick(GRACE_MS)];
        events.push(reply(1, FAILED, GRACE_MS), tick(2 * GRACE_MS), reply(2, OK, 2 * GRACE_MS));
        const third = run(events);
        expect(third.effects).toEqual([START(0), START(1), START(2)]);
        const ran = run([seen(true, 7000)], third.state);
        expect(entry(ran.state)).toMatchObject({ starts: 0, graceUntil: null, desired: true });
        const fallen = run([seen(false, 8000)], ran.state);
        expect(fallen.effects).toEqual([START(3)]);
    });

    test("a start answered after Discovering already met the intent costs the next gap nothing", () => {
        const met = run([seen(false), want(true, 0), seen(true, 10), reply(0, OK, 20)]);
        expect(entry(met.state)).toMatchObject({ starts: 0, graceUntil: null });
        const gap = run([seen(false, 30)], met.state);
        expect(gap.effects).toEqual([START(1)]);
        const spent = run(
            [reply(1, OK, 30), tick(30 + GRACE_MS), reply(2, OK, 30 + GRACE_MS), tick(30 + 2 * GRACE_MS)],
            gap.state,
        );
        expect(spent.effects).toEqual([START(2), START(3)]);
    });
});

describe("apply: the power going", () => {
    test("the power going ends the intent and releases the issuer: nothing starts when it returns, no notice, no stop", () => {
        // under the running scan: the bar goes idle, and the power's return and the old deadline bring nothing
        const dark = run([seen(false, 100, false)], RUNNING);
        expect(dark.effects).toEqual([]);
        expect(entry(dark.state)).toMatchObject({ desired: false, issuer: null, deadline: null, lastError: null });
        expect(display(dark.state, DARK, 100)).toEqual({ kind: "idle" });
        // the outside power-off shows Powered false a snapshot before Discovering follows: idle already, not theirs
        expect(display(RUNNING, { discovering: true, powered: false }, 100)).toEqual({ kind: "idle" });
        const back = run([seen(false, 200), tick(SCAN_DURATION_MS)], dark.state);
        expect(back.effects).toEqual([]);
        expect(display(back.state, OFF, SCAN_DURATION_MS)).toEqual({ kind: "idle" });

        // with the start out: its reply is judged no further, a Stop meanwhile has nothing to stop, and a second
        // observation of the dark adapter keeps the state object
        const pending = run([seen(false), want(true, 0), seen(false, 8, false), want(false, 9)]);
        expect(pending.effects).toEqual([START(0)]);
        expect(entry(pending.state)).toMatchObject({ desired: false, issuer: null, inFlight: { status: "stale" } });
        expect(display(pending.state, DARK, 9)).toEqual({ kind: "idle" });
        expect(apply(pending.state, seen(false, 9, false)).state).toBe(pending.state);
        for (const outcome of [OK, NOT_READY, FAILED]) {
            const answered = run([reply(0, outcome, 10), seen(false, 20)], pending.state);
            expect(answered.effects).toEqual([]);
            expect(entry(answered.state)).toMatchObject({ issuer: null, inFlight: null, graceUntil: null });
            expect(entry(answered.state)?.lastError).toBeNull();
        }

        // in the last start's grace: the power takes the scan without the give-up notice
        const spent = run([seen(false), want(true, 0), reply(0, OK, 0), tick(GRACE_MS), reply(1, OK, GRACE_MS)]);
        const last = run([tick(2 * GRACE_MS), reply(2, OK, 2 * GRACE_MS)], spent.state);
        expect(last.effects).toEqual([START(2)]);
        const taken = run([seen(false, 2 * GRACE_MS + 10, false), tick(3 * GRACE_MS)], last.state);
        expect(taken.effects).toEqual([]);
        expect(entry(taken.state)).toMatchObject({ desired: false, issuer: null, lastError: null });

        // a Scan while the adapter is off is refused: nothing waits for the power
        const refused = run([seen(false, 0, false), want(true, 5), seen(false, 10)]);
        expect(refused.effects).toEqual([]);
        expect(entry(refused.state)).toMatchObject({ desired: false, powered: true });
        expect(display(refused.state, OFF, 10)).toEqual({ kind: "idle" });
    });
});

describe("apply: stale replies", () => {
    test("a reply from an earlier intent only frees the slot", () => {
        const renewed = run([seen(false), want(true, 0), want(true, 30)]);
        expect(renewed.effects).toEqual([START(0)]);
        const refused = run([reply(0, DENIED, 40)], renewed.state);
        expect(refused.effects).toEqual([START(1)]);
        expect(entry(refused.state)).toMatchObject({ desired: true, lastError: null });
    });

    test("an ok stop is a fact whatever the intent did meanwhile: our client is gone", () => {
        const pending = run([want(false, 100), seen(false, 110), want(true, 120)], RUNNING);
        expect(pending.effects).toEqual([STOP(1)]);
        const answered = apply(pending.state, reply(1, OK, 130));
        expect(answered.effects).toEqual([START(2)]);
        expect(entry(answered.state)?.inFlight).toMatchObject({ kind: "start", id: 2 });
    });
});

describe("apply: NotReady", () => {
    test("NotReady then the power going: the grace ends with the intent, and nothing starts when the power returns", () => {
        const refused = run([seen(false), want(true, 0), reply(0, NOT_READY, 10), seen(false, 20, false)]);
        expect(refused.effects).toEqual([START(0)]);
        expect(entry(refused.state)).toMatchObject({ desired: false, issuer: null, graceUntil: null, lastError: null });
        expect(display(refused.state, DARK, 21)).toEqual({ kind: "idle" });
        const later = [tick(10 + GRACE_MS), seen(false, 5000), tick(5000 + GRACE_MS)];
        expect(run(later, refused.state).effects).toEqual([]);
    });

    test("NotReady while Powered reads true is an attempt each time, with a grace before each, then the notice", () => {
        let step = run([seen(false), want(true, 0), reply(0, NOT_READY, 0)]);
        expect(step.effects).toEqual([START(0)]);
        for (let n = 1; n < MAX_STARTS; n += 1) {
            expect(apply(step.state, tick(n * GRACE_MS - 1)).effects).toEqual([]);
            step = run([tick(n * GRACE_MS), reply(n, NOT_READY, n * GRACE_MS)], step.state);
            expect(step.effects).toEqual([START(n)]);
        }
        // each NotReady released the issuer, so the give-up has nothing to stop
        const given = run([tick(MAX_STARTS * GRACE_MS)], step.state);
        expect(given.effects).toEqual([]);
        expect(entry(given.state)).toMatchObject({
            desired: false,
            issuer: null,
            lastError: { call: "start", error: ERROR, final: true },
        });
    });

    test("NotReady on a start proves nothing of ours is registered: the retry after a swap goes through the new client", () => {
        const held = run([seen(false), want(true, 0), reply(0, NOT_READY, 0), SWAP(10)]);
        expect(held.effects).toEqual([START(0, 0)]);
        expect(entry(held.state)).toMatchObject({ desired: true, issuer: null, graceUntil: GRACE_MS });
        const retried = run([tick(GRACE_MS)], held.state);
        expect(retried.effects).toEqual([START(1, 1)]);
        expect(entry(retried.state)?.issuer?.sender).toBe(1);
    });
});

describe("apply: refusals and stops", () => {
    test("AccessDenied on a start ends the intent with the permission error and releases the issuer without a stop", () => {
        const denied = run([seen(false), want(true, 0), reply(0, DENIED, 0)]);
        expect(denied.effects).toEqual([START(0)]);
        expect(entry(denied.state)).toMatchObject({
            desired: false,
            issuer: null,
            inFlight: null,
            graceUntil: null,
            lastError: { call: "start", error: ERROR, final: true },
        });
        expect(run([tick(GRACE_MS)], denied.state).effects).toEqual([]);
        expect(entry(run([DISMISS], denied.state).state)?.lastError).toBeNull();
        expect(run([want(true, 9000)], denied.state).effects).toEqual([START(1, 0)]);
        // access gained: the next Scan goes through the new client, not the refused one
        const regained = run([SWAP(10), want(true, 20)], denied.state);
        expect(regained.effects).toEqual([START(1, 1)]);
        expect(entry(regained.state)).toMatchObject({ desired: true, issuer: { sender: 1 }, lastError: null });
        // a stale refusal is the same fact
        const stale = run([seen(false), want(true, 0), want(false, 5), reply(0, DENIED, 10)]);
        expect(stale.effects).toEqual([START(0)]);
        expect(entry(stale.state)).toMatchObject({ issuer: null, lastError: null });
    });

    test("a refused stop waits for the user; a failed stop is tried again after a grace, three times, then waits", () => {
        const flap = [seen(false, 20000), seen(true, 20100)];
        const refused = run([want(false, 100), reply(1, DENIED, 100), tick(100 + GRACE_MS), ...flap], RUNNING);
        expect(refused.effects).toEqual([STOP(1)]);
        // our client may still be registered: the scan stays ours on the bar, with no countdown to show
        expect(display(refused.state, ON)).toEqual({ kind: "scanning", ours: true, secondsLeft: null });
        expect(entry(refused.state)?.lastError).toMatchObject({ call: "stop", error: ERROR, final: true });
        expect(run([want(false, SCAN_DURATION_MS + 100)], refused.state).effects).toEqual([STOP(2)]);

        for (const outcome of [FAILED, NOT_READY]) {
            let step = run([want(false, 100), reply(1, outcome, 100)], RUNNING);
            expect(step.effects).toEqual([STOP(1)]);
            expect(entry(step.state)).toMatchObject({
                issuer: { sender: 0 },
                lastError: { call: "stop", final: false },
            });
            // between the failure and the retry the scan is still ours on the bar, with no countdown
            expect(display(step.state, ON, 100)).toEqual({ kind: "scanning", ours: true, secondsLeft: null });
            for (let n = 1; n < MAX_STOPS; n += 1) {
                const at = 100 + n * GRACE_MS;
                expect(apply(step.state, tick(at - 1)).effects).toEqual([]);
                step = run([tick(at), reply(1 + n, outcome, at)], step.state);
                expect(step.effects).toEqual([STOP(1 + n)]);
                expect(display(step.state, ON, at)).toEqual({ kind: "scanning", ours: true, secondsLeft: null });
            }
            // the last failure of the budget paces nothing: no grace, so the clock has nothing to wait for
            expect(entry(step.state)).toMatchObject({ stops: MAX_STOPS, graceUntil: null, inFlight: null });
            expect(run([tick(100 + MAX_STOPS * GRACE_MS)], step.state).effects).toEqual([]);
            expect(run(flap, step.state).effects).toEqual([STOP(1 + MAX_STOPS)]);
            // the last failure put away once the budget is spent: nothing stands in for it, Scan and Stop stay the user's
            const quietEnd = run([DISMISS, tick(100 + MAX_STOPS * GRACE_MS)], step.state);
            expect(quietEnd.effects).toEqual([]);
            expect(entry(quietEnd.state)).toMatchObject({ desired: false, issuer: { sender: 0 }, lastError: null });
            expect(display(quietEnd.state, ON)).toEqual({ kind: "scanning", ours: true, secondsLeft: null });
            expect(run([want(false, 20000)], quietEnd.state).effects).toEqual([STOP(1 + MAX_STOPS)]);
        }
    });

    test("a stop the page issued on its own tells the user nothing when it fails, and is tried again after a grace", () => {
        const at = SCAN_DURATION_MS;
        const byDeadline = run([tick(at), reply(1, FAILED, at + 10)], RUNNING);
        expect(byDeadline.effects).toEqual([STOP(1)]);
        expect(entry(byDeadline.state)).toMatchObject({ issuer: { sender: 0 }, lastError: null });
        expect(display(byDeadline.state, ON, at + 10)).toEqual({ kind: "scanning", ours: true, secondsLeft: null });
        const retried = run([tick(at + 10 + GRACE_MS), reply(2, OK, at + 20 + GRACE_MS)], byDeadline.state);
        expect(retried.effects).toEqual([STOP(2)]);
        expect(entry(retried.state)).toMatchObject({ issuer: null, stops: 0 });
    });
});

describe("apply: the ok stop settles", () => {
    test("Stopping until Discovering is seen or a tick passes, then idle or another program's; a stale ok stop the same", () => {
        // bluetoothd answers the stop before it announces Discovering false: the bar keeps Stopping meanwhile
        const stopped = run([want(false, 100), reply(1, OK, 110)], RUNNING);
        expect(stopped.effects).toEqual([STOP(1)]);
        expect(entry(stopped.state)).toMatchObject({ issuer: null, settling: true });
        expect(display(stopped.state, ON, 110)).toEqual({ kind: "stopping" });
        // a device or battery update replays the adapter's record unchanged: still settling
        const replayed = run([seen(true, 115)], stopped.state);
        expect(entry(replayed.state)?.settling).toBe(true);
        expect(display(replayed.state, ON, 115)).toEqual({ kind: "stopping" });
        // the observation first: Discovering fell, idle
        const fell = run([seen(false, 120)], replayed.state);
        expect(entry(fell.state)?.settling).toBe(false);
        expect(display(fell.state, OFF, 120)).toEqual({ kind: "idle" });
        // the tick first with Discovering still true: another program's scan; then Discovering false: idle
        const ticked = run([tick(1110)], stopped.state);
        expect(entry(ticked.state)?.settling).toBe(false);
        expect(display(ticked.state, ON, 1110)).toEqual({ kind: "scanning", ours: false });
        expect(display(run([seen(false, 1200)], ticked.state).state, OFF, 1200)).toEqual({ kind: "idle" });
        // the intent withdrawn again before the reply: no start follows the stale ok stop, and it settles the same
        const stale = run([want(false, 100), want(true, 120), want(false, 125), reply(1, OK, 130)], RUNNING);
        expect(stale.effects).toEqual([STOP(1)]);
        expect(entry(stale.state)).toMatchObject({ issuer: null, desired: false, inFlight: null, settling: true });
        expect(display(stale.state, ON, 130)).toEqual({ kind: "stopping" });
        expect(display(run([tick(1130)], stale.state).state, ON, 1130)).toEqual({ kind: "scanning", ours: false });
    });
});

describe("apply: the BlueZ store gone or lost", () => {
    test("gone (no owner): every intent ends, every issuer is released, nothing is sent; a call out is a fact only", () => {
        // the running scan, and a held one whose stop was refused: nothing goes to a name nobody owns
        expect(run([GONE(100)], RUNNING).effects).toEqual([]);
        expect(run([GONE(100)], RUNNING).state.entries.size).toBe(0);
        const held = run([want(false, 100), reply(1, DENIED, 110), GONE(120)], RUNNING);
        expect(held.effects).toEqual([STOP(1)]);
        expect(held.state.entries.size).toBe(0);
        // a start out: orphaned, its reply ends the entry, no stop follows
        const starting = run([seen(false), want(true, 0), GONE(5)]);
        expect(entry(starting.state)?.inFlight).toMatchObject({ kind: "start", status: "orphan" });
        expect(run([reply(0, OK, 10)], starting.state).state.entries.size).toBe(0);
        // a stop out: orphaned, a second loss changes nothing; a replacement seen before its reply shows another
        // program's scan before and after, and nothing settles on it
        const gone = run([want(false, 100), GONE(105)], RUNNING);
        expect(entry(gone.state)).toMatchObject({ removed: true, issuer: null, inFlight: { id: 1, status: "orphan" } });
        expect(apply(gone.state, GONE(106)).state).toBe(gone.state);
        const stopping = run([seen(true, 150, true, ":1.9")], gone.state);
        expect(display(stopping.state, ON, 150)).toEqual({ kind: "scanning", ours: false });
        const late = run([reply(1, OK, 200)], stopping.state);
        expect(late.effects).toEqual([]);
        expect(entry(late.state)).toMatchObject({ removed: false, issuer: null, settling: false, inFlight: null });
        expect(display(late.state, ON, 200)).toEqual({ kind: "scanning", ours: false });
    });

    test("lost (its channel): every intent ends and nothing is sent; the next ready snapshot decides the retained issuer", () => {
        // no call, no notice, the issuer retained; ticks and presses send nothing while not ready
        expect(run([LOST(100)], RUNNING).effects).toEqual([]);
        expect(LOST_RUNNING.owner).toBeNull();
        expect(entry(LOST_RUNNING)).toMatchObject({ desired: false, deadline: null, lastError: null });
        expect(entry(LOST_RUNNING)?.issuer).toEqual({ sender: 0, owner: OWNER });
        expect(apply(LOST_RUNNING, LOST(101)).state.entries.get(HCI0)).toBe(entry(LOST_RUNNING));
        expect(run([tick(1100), tick(4100), want(true, 4200), want(false, 4300)], LOST_RUNNING).effects).toEqual([]);
        // the same owner with the adapter present: the cleanup stop goes now, Stopping meanwhile, then settling
        const back = run([seen(true, 200)], LOST_RUNNING);
        expect(back.effects).toEqual([STOP(1)]);
        expect(display(back.state, ON, 200)).toEqual({ kind: "stopping" });
        expect(entry(run([reply(1, OK, 210)], back.state).state)).toMatchObject({ issuer: null, settling: true });
        // another owner: the old daemon's sessions died with it; released, no call, the scan is another program's
        const replaced = run([seen(true, 200, true, ":1.6")], LOST_RUNNING);
        expect(replaced.effects).toEqual([]);
        expect(entry(replaced.state)).toMatchObject({ issuer: null, inFlight: null });
        expect(display(replaced.state, ON, 200)).toEqual({ kind: "scanning", ours: false });
        // the same owner with the adapter absent: released, no call; a scan on a replacement there is theirs
        const absent = run([REMOVED], LOST_RUNNING);
        expect(absent.effects).toEqual([]);
        expect(absent.state.entries.size).toBe(0);
        expect(display(run([seen(true, 300)], absent.state).state, ON, 300)).toEqual({ kind: "scanning", ours: false });
        // the user's stop refused before the loss, the channel reopening, ready with the adapter gone: released
        const refused = run([want(false, 100), reply(1, DENIED, 110), LOST(120), LOST(130), REMOVED], RUNNING);
        expect(refused.effects).toEqual([STOP(1)]);
        expect(refused.state.entries.size).toBe(0);
        // the user's stop failed before the loss, ready under another owner: the failure died with the old daemon
        const inherited = run(
            [want(false, 100), reply(1, FAILED, 110), LOST(120), seen(true, 200, true, ":1.9")],
            RUNNING,
        );
        expect(inherited.effects).toEqual([STOP(1)]);
        expect(entry(inherited.state)).toMatchObject({ issuer: null, lastError: null, stopRefused: false, stops: 0 });
        expect(display(inherited.state, ON, 200)).toEqual({ kind: "scanning", ours: false });
        // the stale ok of a retried stop, or the issuer's close, during the loss leaves no issuer: the replacement
        // still starts the entry over, the old daemon's error with it; after the replacement, the same events change
        // nothing
        const retry = 110 + GRACE_MS;
        const retried = run([want(false, 100), reply(1, FAILED, 110), tick(retry), LOST(retry + 100)], RUNNING);
        expect(retried.effects).toEqual([STOP(1), STOP(2)]);
        for (const during of [(at: number) => reply(2, OK, at), (at: number) => CLOSE(0, at)]) {
            const replaced = run([during(retry + 200), seen(true, retry + 300, true, ":1.9")], retried.state);
            expect(replaced.effects).toEqual([]);
            expect(entry(replaced.state)).toMatchObject({ issuer: null, lastError: null, settling: false, stops: 0 });
            expect(display(replaced.state, ON, retry + 300)).toEqual({ kind: "scanning", ours: false });
            const after = run([seen(true, retry + 300, true, ":1.9"), during(retry + 400)], retried.state);
            expect(after.effects).toEqual([]);
            expect(entry(after.state)).toMatchObject({ issuer: null, lastError: null, settling: false });
        }
    });
});

describe("apply: the cleanup stop after a loss", () => {
    test("a cleanup that fails is retried under ready alone; one that is refused leaves the scan ours", () => {
        // the grace paces the retry; a loss inside the grace holds it until ready under the same owner
        const failing = run([seen(true, 200), reply(1, FAILED, 210)], LOST_RUNNING);
        expect(failing.effects).toEqual([STOP(1)]);
        expect(entry(failing.state)).toMatchObject({ issuer: { sender: 0 }, graceUntil: 210 + GRACE_MS });
        expect(display(failing.state, ON, 210)).toEqual({ kind: "scanning", ours: true, secondsLeft: null });
        expect(run([tick(210 + GRACE_MS)], failing.state).effects).toEqual([STOP(2)]);
        const paused = run([LOST(220), tick(210 + GRACE_MS), tick(220 + 2 * GRACE_MS)], failing.state);
        expect(paused.effects).toEqual([]);
        expect(run([seen(true, 10000)], paused.state).effects).toEqual([STOP(2)]);
        // refused: held on the bar, and the stop goes through that issuer on the user's press
        const held = run([seen(true, 200), reply(1, DENIED, 210)], LOST_RUNNING);
        expect(entry(held.state)).toMatchObject({ issuer: { sender: 0 }, stopRefused: true, lastError: null });
        expect(display(held.state, ON, 210)).toEqual({ kind: "scanning", ours: true, secondsLeft: null });
        expect(run([want(true, 300), want(false, 310)], held.state).effects).toEqual([STOP(2)]);
        // the issuer's close under the loss: released, the entry stays as an idle one for the next observation
        const closedIssuer = run([CLOSE(0, 150)], LOST_RUNNING);
        expect(closedIssuer.effects).toEqual([]);
        expect(entry(closedIssuer.state)).toMatchObject({ issuer: null, inFlight: null });
        expect(run([seen(false, 200)], closedIssuer.state).effects).toEqual([]);
        // nothing of ours registered: nothing to decide
        expect(run([seen(true, 0), LOST(5), seen(true, 10)]).effects).toEqual([]);
    });
});

describe("apply: the two rules over every short sequence", () => {
    /** The events selected for the two ownership rules, the replies aimed at whatever call is out; null when none fits. */
    const ALPHABET: readonly ((state: ScanState, now: number) => ScanEvent | null)[] = [
        (_, now) => seen(false, now),
        (_, now) => seen(true, now),
        (_, now) => seen(false, now, false),
        (_, now) => seen(true, now, true, ":1.9"),
        (_, now) => want(true, now),
        (_, now) => want(false, now),
        (s, now) => (entry(s)?.inFlight ? reply(entry(s)?.inFlight?.id ?? 0, OK, now) : null),
        (s, now) => (entry(s)?.inFlight ? reply(entry(s)?.inFlight?.id ?? 0, FAILED, now) : null),
        (s, now) => (entry(s)?.inFlight ? reply(entry(s)?.inFlight?.id ?? 0, DENIED, now) : null),
        (_, now) => tick(now + GRACE_MS),
        (_, now) => LOST(now),
        (_, now) => GONE(now),
        () => REMOVED,
        (_, now) => CLOSE(0, now),
    ];

    /**
     * One effect against the issuer recorded before the step, the reference a retargeted issuer cannot satisfy: a stop
     * needs a prior issuer, and a start keeps the prior one or makes one under the owner of the step.
     */
    function issued(before: ScanState, step: Step, effect: ScanEffect): void {
        const owner = step.state.owner;
        if (owner === null) throw new Error(`${effect.effect} ${effect.id} left a transition while not ready`);
        const prior = before.entries.get(effect.adapter)?.issuer ?? null;
        if (effect.effect === "stop" && prior === null) throw new Error(`stop ${effect.id} with no issuer before it`);
        if (prior !== null) expect(prior).toEqual({ sender: effect.sender, owner });
        expect(step.state.entries.get(effect.adapter)?.issuer).toEqual({ sender: effect.sender, owner });
    }

    /** The two rules on one step: nothing leaves a non-ready transition, and every call goes to the daemon that issued. */
    function ruled(before: ScanState, event: ScanEvent, step: Step): void {
        if (event.type === "bluez-lost" || event.type === "bluez-gone") expect(step.effects).toEqual([]);
        for (const effect of step.effects) issued(before, step, effect);
    }

    /** Every sequence of `depth` events from `state`; the number of steps taken. */
    function walk(state: ScanState, depth: number, now: number): number {
        let steps = 0;
        for (const next of ALPHABET) {
            const event = next(state, now);
            if (event === null) continue;
            const step = apply(state, event);
            ruled(state, event, step);
            steps += 1 + (depth > 1 ? walk(step.state, depth - 1, now + 10) : 0);
        }
        return steps;
    }

    test("no effect leaves a non-ready transition, and no call targets a daemon other than the issuer's", () => {
        expect(walk(INITIAL, 5, 0)).toBeGreaterThan(100000);
    });
});

describe("apply: a privilege change swaps the client for the next intent", () => {
    test("a running scan keeps its issuer through its stop; the next Scan starts through the new client", () => {
        const swapped = run([SWAP(100)], RUNNING);
        expect(swapped.effects).toEqual([]);
        expect(swapped.state.sender).toBe(1);
        expect(entry(swapped.state)).toEqual(entry(RUNNING));
        const ended = run([tick(SCAN_DURATION_MS)], swapped.state);
        expect(ended.effects).toEqual([STOP(1, 0)]);
        const released = run([reply(1, OK, SCAN_DURATION_MS + 10), seen(false, SCAN_DURATION_MS + 20)], ended.state);
        expect(entry(released.state)?.issuer).toBeNull();
        const next = run([want(true, SCAN_DURATION_MS + 1000)], released.state);
        expect(next.effects).toEqual([START(2, 1)]);
        expect(entry(next.state)?.issuer?.sender).toBe(1);
    });

    test("an open intent keeps its issuer: the retries after a swap and the give-up's stop go through it", () => {
        const spent = run([seen(false), want(true, 0), reply(0, OK, 0), SWAP(1000), tick(GRACE_MS)]);
        expect(spent.effects).toEqual([START(0, 0), START(1, 0)]);
        expect(entry(spent.state)).toMatchObject({ issuer: { sender: 0 }, starts: 1 });
        const more = [reply(1, OK, GRACE_MS), tick(2 * GRACE_MS), reply(2, OK, 2 * GRACE_MS), tick(3 * GRACE_MS)];
        const given = run(more, spent.state);
        expect(given.effects).toEqual([START(2, 0), STOP(3, 0)]);
        expect(entry(given.state)).toMatchObject({ desired: false, lastError: { call: "start", final: true } });

        // a swap while the start is out: the reply's grace, then the retry through the issuer
        const pending = run([seen(false), want(true, 0), SWAP(5), reply(0, FAILED, 10), tick(10 + GRACE_MS)]);
        expect(pending.effects).toEqual([START(0, 0), START(1, 0)]);
    });

    test("a swap with nothing of ours to stop changes only the generation; the joined intent starts through the next", () => {
        const before = run([seen(true, 0), want(true, 0)]);
        const joined = run([SWAP(5)], before.state);
        expect(joined.effects).toEqual([]);
        expect(joined.state.sender).toBe(1);
        expect(entry(joined.state)).toEqual(entry(before.state));
        expect(entry(joined.state)?.deadline).toBe(SCAN_DURATION_MS);
        const fallen = run([seen(false, 10)], joined.state);
        expect(fallen.effects).toEqual([START(0, 1)]);
    });
});

describe("apply: Cockpit closed a client", () => {
    test("the issuing client's close leaves nothing to stop: the intent starts anew through the next client", () => {
        const closed = run([CLOSE(0, 100)], RUNNING);
        expect(closed.effects).toEqual([]);
        expect(closed.state.sender).toBe(1);
        expect(entry(closed.state)).toMatchObject({
            desired: true,
            issuer: null,
            deadline: SCAN_DURATION_MS,
            starts: 0,
        });
        const fallen = run([seen(false, 200)], closed.state);
        expect(fallen.effects).toEqual([START(1, 1)]);
        expect(entry(fallen.state)?.issuer?.sender).toBe(1);
    });

    test("a start the close took with it is an attempt: judged no further, counted, and the next waits for the grace", () => {
        const pending = run([seen(false), want(true, 0), CLOSE(0, 5)]);
        expect(pending.effects).toEqual([START(0, 0)]);
        expect(entry(pending.state)).toMatchObject({ issuer: null, starts: 1, graceUntil: 5 + GRACE_MS });
        expect(entry(pending.state)?.inFlight).toMatchObject({ kind: "start", sender: 0, status: "stale" });
        const answered = run([reply(0, FAILED, 10)], pending.state);
        expect(answered.effects).toEqual([]);
        expect(entry(answered.state)).toMatchObject({ lastError: null, issuer: null, inFlight: null });
        const next = run([tick(5 + GRACE_MS)], answered.state);
        expect(next.effects).toEqual([START(1, 1)]);
        expect(entry(next.state)).toMatchObject({ issuer: { sender: 1 }, starts: 1 });
    });

    test("a channel that closes before each start resolves is given up on after three, in either order", () => {
        // the close first (cockpit.js rejects the calls, then says close; the rejections reach us in a later
        // macrotask, deferred.js's later_invoke)
        let step = run([seen(false), want(true, 0)]);
        for (let n = 0; n < MAX_STARTS; n += 1) {
            const at = n * GRACE_MS;
            expect(step.effects).toEqual([START(n, n)]);
            step = run([CLOSE(n, at), reply(n, FAILED, at)], step.state);
            expect(step.effects).toEqual([]);
            expect(entry(step.state)).toMatchObject({ issuer: null, inFlight: null, starts: n + 1 });
            step = run([tick(at + GRACE_MS)], step.state);
        }
        expect(step.effects).toEqual([]);
        expect(entry(step.state)).toMatchObject({ desired: false, issuer: null, lastError: { final: true } });
        expect(step.state.sender).toBe(MAX_STARTS);

        // the rejection first
        step = run([seen(false), want(true, 0)]);
        for (let n = 0; n < MAX_STARTS; n += 1) {
            const at = n * GRACE_MS;
            expect(step.effects).toEqual([START(n, n)]);
            step = run([reply(n, FAILED, at), CLOSE(n, at)], step.state);
            expect(step.effects).toEqual([]);
            expect(entry(step.state)).toMatchObject({ issuer: null, starts: n + 1, graceUntil: at + GRACE_MS });
            step = run([tick(at + GRACE_MS)], step.state);
        }
        expect(step.effects).toEqual([]);
        expect(entry(step.state)).toMatchObject({ desired: false, lastError: { call: "start", final: true } });
    });

    test("a close under a failed stop of the user's: nothing is left to stop, the error stays until BlueZ follows", () => {
        const stopped = run([want(false, 100), reply(1, FAILED, 110), CLOSE(0, 200)], RUNNING);
        expect(stopped.effects).toEqual([STOP(1, 0)]);
        expect(stopped.state.sender).toBe(1);
        expect(entry(stopped.state)).toMatchObject({
            issuer: null,
            stops: 0,
            lastError: { call: "stop", final: false },
        });
        expect(entry(stopped.state)?.graceUntil).toBeNull();
        const followed = run([tick(110 + GRACE_MS), seen(false, 4000)], stopped.state);
        expect(followed.effects).toEqual([]);
        expect(entry(followed.state)?.lastError).toBeNull();
        // a close of a client that issued nothing changes nothing
        expect(apply(RUNNING, CLOSE(5, 100)).state).toBe(RUNNING);
    });
});

describe("apply: adapter removal", () => {
    test("removal drops a clean entry, keeps one with a call out until its reply, sends no stop for it, and numbers on", () => {
        expect(run([seen(false), REMOVED]).state.entries.size).toBe(0);

        const once = run([seen(false), want(true, 0), REMOVED]);
        expect(once.effects).toEqual([START(0)]);
        expect(entry(once.state)).toMatchObject({ desired: false, issuer: null, removed: true });
        expect(entry(once.state)?.inFlight).toMatchObject({ kind: "start", status: "orphan" });
        expect(apply(once.state, REMOVED).state).toBe(once.state);
        // the reply reports facts and nothing else: refused or ok, nothing of ours is stopped through a gone path
        for (const outcome of [DENIED, OK]) {
            const answered = run([reply(0, outcome, 10)], once.state);
            expect(answered.effects).toEqual([]);
            expect(answered.state.entries.size).toBe(0);
        }

        // removal during the release: the outstanding stop's ok reply is read in full
        const midStop = run([want(false, 100), REMOVED, reply(1, OK, 110)], RUNNING);
        expect(midStop.effects).toEqual([STOP(1)]);
        expect(midStop.state.entries.size).toBe(0);
        // a replacement seen before that reply: the stop was the old adapter's, so the replacement's scan is another
        // program's before the reply and after, and nothing settles on it
        const replaced = run([want(false, 100), REMOVED, seen(true, 105)], RUNNING);
        expect(display(replaced.state, ON, 105)).toEqual({ kind: "scanning", ours: false });
        const answered = run([reply(1, OK, 110)], replaced.state);
        expect(entry(answered.state)).toMatchObject({ settling: false, inFlight: null, issuer: null });
        expect(display(answered.state, ON, 110)).toEqual({ kind: "scanning", ours: false });

        const released = run([reply(0, OK, 10)], once.state);
        const fresh = run([seen(false, 40), want(true, 50)], released.state);
        expect(fresh.effects).toEqual([START(1)]);
        expect(apply(fresh.state, reply(0, OK, 60)).state).toBe(fresh.state);
    });

    test("a removed adapter takes the page's client and its error with it: the replacement starts fresh, and the old client's close changes nothing", () => {
        const kept = run([want(false, 100), reply(1, DENIED, 110)], RUNNING);
        expect(kept.effects).toEqual([STOP(1)]);
        expect(entry(kept.state)).toMatchObject({
            issuer: { sender: 0 },
            stopRefused: true,
            lastError: { final: true },
        });
        const gone = run([REMOVED], kept.state);
        expect(gone.effects).toEqual([]);
        expect(gone.state.entries.size).toBe(0);
        // another program scans on the replacement: theirs, and a Stop has nothing of ours to send
        const replaced = run([seen(true, 200)], gone.state);
        expect(display(replaced.state, ON, 200)).toEqual({ kind: "scanning", ours: false });
        expect(run([want(false, 300)], replaced.state).effects).toEqual([]);
        expect(apply(replaced.state, CLOSE(0, 400)).state.entries.get(HCI0)).toBe(entry(replaced.state));

        // removal while a failed start's retry is out: the replacement shows neither the failure nor the retry's answer
        const retrying = run([seen(false), want(true, 0), reply(0, FAILED, 0), tick(GRACE_MS), REMOVED]);
        expect(retrying.effects).toEqual([START(0), START(1)]);
        expect(entry(retrying.state)).toMatchObject({
            removed: true,
            lastError: null,
            inFlight: { id: 1, status: "orphan" },
        });
        for (const outcome of [FAILED, OK]) {
            const late = run([seen(true, 4000), reply(1, outcome, 4010)], retrying.state);
            expect(late.effects).toEqual([]);
            expect(entry(late.state)).toMatchObject({ removed: false, issuer: null, inFlight: null, lastError: null });
            expect(display(late.state, ON, 4010)).toEqual({ kind: "scanning", ours: false });
        }
    });
});

describe("apply: nothing waits for nothing", () => {
    /** Answer every call with `outcome` until no call is out, then run the clock to the next timer, and repeat. */
    function drained(from: ScanState, outcome: Outcome, until: number): { state: ScanState; sent: Step["effects"] } {
        let state = from;
        const sent: Step["effects"][number][] = [];
        let pending = [...from.entries.values()].flatMap((e) => (e.inFlight === null ? [] : [e.inFlight.id]));
        let now = until;
        const took = (step: Step) => {
            state = step.state;
            sent.push(...step.effects);
            pending = step.effects.map((effect) => effect.id);
        };
        for (let round = 0; round < 60; round += 1) {
            for (const id of pending) took(apply(state, reply(id, outcome, now)));
            if (pending.length > 0) continue;
            const entries = [...state.entries.values()];
            const timers = entries.flatMap((e) => [e.deadline, e.graceUntil].filter((t) => t !== null));
            const settling = entries.some((e) => e.settling);
            if (timers.length === 0 && !settling) return { state, sent };
            // an ok stop settles until the next tick, a second on the store's clock
            now = timers.length === 0 ? now + 1000 : Math.max(now, Math.min(...timers));
            took(apply(state, tick(now)));
        }
        throw new Error("the reducer never settled");
    }

    /**
     * No call out, no timer, nothing settling. A live intent holds a call, a grace, a deadline or a final error (which
     * ends it), and the power going ends one: so what remains wants nothing.
     */
    const quiet = ({ state }: { state: ScanState }) => {
        for (const e of state.entries.values()) {
            expect(e.inFlight).toBeNull();
            expect(e.graceUntil).toBeNull();
            expect(e.deadline).toBeNull();
            expect(e.settling).toBe(false);
            expect(e.desired).toBe(false);
        }
    };

    test("once the calls are answered and the clock has run out, nothing is wanted: every entry is over or final", () => {
        // the plain path: the scan ran and ended at the deadline
        quiet(drained(RUNNING, OK, 100));
        // the issuing client closed while scanning, Discovering fell, the start through the next client never acted
        quiet(drained(run([CLOSE(0, 100), seen(false, 200)], RUNNING).state, OK, 200));
        // a swap under the running scan: the deadline's stop goes through the issuer and releases it
        const swappedRun = drained(run([SWAP(100)], RUNNING).state, OK, 100);
        quiet(swappedRun);
        expect(swappedRun.sent).toEqual([STOP(1, 0)]);
        expect(entry(swappedRun.state)).toMatchObject({ issuer: null, lastError: null });
        // every stop of the user's failed: the entry waits for the user, who has Scan and Try again
        quiet(drained(run([want(false, 100)], RUNNING).state, FAILED, 100));
        // the adapter went dark under the intent
        quiet(
            drained(run([seen(false), want(true, 0), reply(0, NOT_READY, 10), seen(false, 20, false)]).state, OK, 20),
        );
        // the swap in the last start's grace: the give-up and its stop go through the issuer
        const spent = run([seen(false), want(true, 0), reply(0, OK, 0), tick(GRACE_MS), reply(1, OK, GRACE_MS)]);
        const third = run([tick(2 * GRACE_MS), reply(2, OK, 2 * GRACE_MS), SWAP(7000)], spent.state);
        const over = drained(third.state, OK, 7000);
        quiet(over);
        expect(over.sent).toEqual([STOP(3, 0)]);
        expect(entry(over.state)).toMatchObject({
            desired: false,
            lastError: { call: "start", error: null, final: true },
        });
        // a channel that closes before each start resolves
        let closing = run([seen(false), want(true, 0)]);
        for (let n = 0; n < MAX_STARTS; n += 1) {
            closing = run(
                [CLOSE(n, n * GRACE_MS), reply(n, FAILED, n * GRACE_MS), tick((n + 1) * GRACE_MS)],
                closing.state,
            );
        }
        quiet(closing);
        expect(entry(closing.state)).toMatchObject({ desired: false, issuer: null, lastError: { final: true } });
    });
});

describe("apply: other scans, leaving, identity", () => {
    test("another application's scan: Scan joins without a call, Stop leaves it alone", () => {
        const theirs = run([seen(true, 0)]);
        expect(display(theirs.state, ON)).toEqual({ kind: "scanning", ours: false });

        const joined = run([want(true, 0)], theirs.state);
        expect(joined.effects).toEqual([]);
        expect(display(joined.state, ON)).toEqual({ kind: "scanning", ours: true, secondsLeft: 300 });

        const left = run([want(false, 10)], joined.state);
        expect(left.effects).toEqual([]);
        expect(display(left.state, ON)).toEqual({ kind: "scanning", ours: false });
    });

    test("leaving releases what we asked for once the start is answered, and nothing we never sent", () => {
        const pending = run([seen(false), want(true, 0), UNMOUNT(6)]);
        expect(pending.effects).toEqual([START(0)]);
        expect(run([reply(0, OK, 10)], pending.state).effects).toEqual([STOP(1)]);
        expect(run([UNMOUNT(500)], RUNNING).effects).toEqual([STOP(1)]);
        expect(run([seen(true, 0), want(true, 2), UNMOUNT(5)]).effects).toEqual([]);
    });

    test("a reply for a call not in flight and an unchanged observation keep the state object", () => {
        // the first observation records the daemon's owner; the same observation again keeps the state object
        const owned = apply(INITIAL, seen(false, 0, false)).state;
        expect(owned).toMatchObject({ owner: OWNER });
        expect(owned.entries.size).toBe(0);
        expect(apply(owned, seen(false, 0, false)).state).toBe(owned);
        expect(apply(RUNNING, reply(7, OK, 1)).state).toBe(RUNNING);
        expect(apply(RUNNING, seen(true, 1)).state).toBe(RUNNING);
    });

    test("the display follows the rendered snapshot, not the reducer's last observation", () => {
        expect(display(RUNNING, OFF)).toEqual({ kind: "starting" });
        expect(display(RUNNING, ON, 1000)).toMatchObject({ kind: "scanning", ours: true, secondsLeft: 299 });
    });
});

describe("secondsLeft and the countdown", () => {
    test("rounds up so the label never shows 0:00 while time remains, and clamps after the deadline", () => {
        expect(secondsLeft(SCAN_DURATION_MS, 0)).toBe(300);
        expect(secondsLeft(SCAN_DURATION_MS, SCAN_DURATION_MS - 999)).toBe(1);
        expect(secondsLeft(SCAN_DURATION_MS, SCAN_DURATION_MS)).toBe(0);
        expect(secondsLeft(SCAN_DURATION_MS, SCAN_DURATION_MS + 1000)).toBe(0);
        // a fractional clock reading puts the difference a rounding hair past the whole length: capped, never 5:01,
        // with the deadline still to be established and with one set
        const fractional = 270000.3;
        expect(secondsLeft(fractional + SCAN_DURATION_MS, fractional)).toBe(300);
        const pending = run([seen(false), want(true, 0)]);
        expect(display(pending.state, ON, fractional)).toEqual({ kind: "scanning", ours: true, secondsLeft: 300 });
        const set = run([seen(true, fractional)], pending.state);
        expect(display(set.state, ON, fractional)).toEqual({ kind: "scanning", ours: true, secondsLeft: 300 });
    });

    test.each([
        [61, "1:01"],
        [60, "1:00"],
        [59, "0:59"],
        [5, "0:05"],
        [0, "0:00"],
    ])("%i seconds read %s", (seconds, shown) => {
        expect(minutesAndSeconds(seconds)).toBe(shown);
    });
});
