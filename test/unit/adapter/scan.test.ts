// What drifts silently: a reply standing in for BlueZ's Discovering, or a power event standing in for a reply. A start
// BlueZ answered but never acted on is retried at each grace boundary, then given up with one notice and one stop; a
// start that timed out and took effect later is still stopped at the deadline; a power cycle changes nothing about
// what we asked for, and a scan that ran earns a fresh budget; a reply for a call that is not the one out is dropped,
// and a reply for a call whose intent moved on records BlueZ's fact (our client gone after an ok stop) but is judged
// no further; a stop that failed is tried again after a grace, three times, and a stop the page issued by itself
// tells the user nothing; another application's scan is joined without a call and never stopped; leaving and
// removal release what we asked for; a swap moves starts with no issuer to the next client, and every call goes
// through the existing issuer until it is released; a closed client leaves nothing to stop, and a start
// it took with it counts as an attempt; an unchanged observation keeps the state object; an entry that waits for
// nothing is never a bare intent.
import { describe, expect, test } from "bun:test";

import {
    GRACE_MS,
    INITIAL,
    MAX_STARTS,
    MAX_STOPS,
    type Outcome,
    SCAN_DURATION_MS,
    type ScanEvent,
    type ScanState,
    type Seen,
    type Step,
    apply,
    scanDisplay,
    secondsLeft,
} from "../../../src/adapter/scan";
import type { ObjectPath } from "../../../src/bluez/types";

const HCI0 = "/org/bluez/hci0" as ObjectPath;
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
const seen = (discovering: boolean, now = 0, powered = true): ScanEvent => ({
    type: "adapter-changed",
    adapter: HCI0,
    discovering,
    powered,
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
        expect(display(scanning.state, ON, 200)).toEqual({ kind: "scanning", ours: true, secondsLeft: 30 });

        const ended = run([tick(200 + SCAN_DURATION_MS)], scanning.state);
        expect(ended.effects).toEqual([STOP(1)]);
        expect(display(ended.state, ON, 200 + SCAN_DURATION_MS)).toEqual({ kind: "stopping" });
        const released = run([reply(1, OK, 30300), seen(false, 30400)], ended.state);
        expect(released.effects).toEqual([]);
        expect(entry(released.state)?.issuer).toBeNull();
        expect(display(released.state, OFF, 30400)).toEqual({ kind: "idle" });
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

    test("a start that timed out and took effect later is still stopped, at the deadline and not before", () => {
        const late = run([seen(false), want(true, 0), reply(0, FAILED, 15000), seen(true, 15100)]);
        expect(late.effects).toEqual([START(0)]);
        expect(entry(late.state)).toMatchObject({ desired: true, lastError: null, issuer: 0 });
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

describe("apply: power and stale replies", () => {
    test("a scan that ran earns a fresh budget: after a power cycle the intent starts again", () => {
        const events: ScanEvent[] = [seen(false), want(true, 0), reply(0, FAILED, 0), tick(GRACE_MS)];
        events.push(reply(1, FAILED, GRACE_MS), tick(2 * GRACE_MS), reply(2, OK, 2 * GRACE_MS));
        const third = run(events);
        expect(third.effects).toEqual([START(0), START(1), START(2)]);
        const ran = run([seen(true, 7000)], third.state);
        expect(entry(ran.state)).toMatchObject({ starts: 0, graceUntil: null, desired: true });
        const cycled = run([seen(false, 8000, false), seen(false, 9000, true)], ran.state);
        expect(cycled.effects).toEqual([START(3)]);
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

    test("a power cycle changes nothing about what we asked, and what we asked for is stopped whatever Discovering says", () => {
        const cycled = run([seen(false), want(true, 0), seen(false, 10, false), seen(false, 20)]);
        expect(cycled.effects).toEqual([START(0)]);
        expect(entry(cycled.state)).toMatchObject({ desired: true, issuer: 0 });
        const landed = run([reply(0, OK, 30), seen(true, 40)], cycled.state);
        expect(display(landed.state, ON, 40)).toMatchObject({ kind: "scanning", ours: true });
        expect(run([tick(40 + SCAN_DURATION_MS)], landed.state).effects).toEqual([STOP(1)]);

        // Stop pressed while the adapter is off: the start we sent is released as soon as its reply frees the slot
        const off = run([seen(false), want(true, 0), seen(false, 10, false), want(false, 15)]);
        expect(off.effects).toEqual([START(0)]);
        expect(run([reply(0, OK, 25)], off.state).effects).toEqual([STOP(1)]);
    });

    test("the bar says starting with a start out or a grace pending, also with the adapter off", () => {
        const starting = run([seen(false), want(true, 0), seen(false, 8, false)]);
        expect(display(starting.state, DARK, 9)).toEqual({ kind: "starting" });
        const held = run([reply(0, NOT_READY, 10)], starting.state);
        expect(entry(held.state)?.graceUntil).toBe(10 + GRACE_MS);
        expect(display(held.state, DARK, 11)).toEqual({ kind: "starting" });
    });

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

        // with no start able to follow, the fact shows by itself
        const dark = run([want(false, 100), seen(false, 110, false), want(true, 120), reply(1, OK, 130)], RUNNING);
        expect(dark.effects).toEqual([STOP(1)]);
        expect(entry(dark.state)).toMatchObject({ issuer: null, desired: true, inFlight: null });
    });
});

describe("apply: NotReady", () => {
    test("NotReady keeps the intent and no start goes out while the adapter is off", () => {
        const refused = run([seen(false), want(true, 0), reply(0, NOT_READY, 10), seen(false, 20, false)]);
        expect(refused.effects).toEqual([START(0)]);
        expect(entry(refused.state)).toMatchObject({ desired: true, lastError: { call: "start", error: ERROR } });
        expect(run([tick(10 + GRACE_MS), tick(10 + 2 * GRACE_MS)], refused.state).effects).toEqual([]);
        expect(display(refused.state, DARK)).toEqual({ kind: "idle" });
        expect(run([seen(false, 5000)], refused.state).effects).toEqual([START(1)]);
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
        expect(entry(retried.state)?.issuer).toBe(1);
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
        expect(entry(regained.state)).toMatchObject({ desired: true, issuer: 1, lastError: null });
        // a stale refusal is the same fact
        const stale = run([seen(false), want(true, 0), want(false, 5), reply(0, DENIED, 10)]);
        expect(stale.effects).toEqual([START(0)]);
        expect(entry(stale.state)).toMatchObject({ issuer: null, lastError: null });
    });

    test("a refused stop waits for the user; a failed stop is tried again after a grace, three times, then waits", () => {
        const flap = [seen(false, 20000), seen(true, 20100)];
        const refused = run([want(false, 100), reply(1, DENIED, 100), tick(100 + GRACE_MS), ...flap], RUNNING);
        expect(refused.effects).toEqual([STOP(1)]);
        expect(display(refused.state, ON)).toEqual({ kind: "scanning", ours: false });
        expect(entry(refused.state)?.lastError).toMatchObject({ call: "stop", error: ERROR, final: true });
        expect(run([want(false, 30000)], refused.state).effects).toEqual([STOP(2)]);

        for (const outcome of [FAILED, NOT_READY]) {
            let step = run([want(false, 100), reply(1, outcome, 100)], RUNNING);
            expect(step.effects).toEqual([STOP(1)]);
            expect(entry(step.state)).toMatchObject({ issuer: 0, lastError: { call: "stop", final: false } });
            for (let n = 1; n < MAX_STOPS; n += 1) {
                const at = 100 + n * GRACE_MS;
                expect(apply(step.state, tick(at - 1)).effects).toEqual([]);
                step = run([tick(at), reply(1 + n, outcome, at)], step.state);
                expect(step.effects).toEqual([STOP(1 + n)]);
            }
            // the last failure of the budget paces nothing: no grace, so the clock has nothing to wait for
            expect(entry(step.state)).toMatchObject({ stops: MAX_STOPS, graceUntil: null, inFlight: null });
            expect(run([tick(100 + MAX_STOPS * GRACE_MS)], step.state).effects).toEqual([]);
            expect(run(flap, step.state).effects).toEqual([STOP(1 + MAX_STOPS)]);
            // the last failure put away once the budget is spent: nothing stands in for it, Scan and Stop stay the user's
            const quietEnd = run([DISMISS, tick(100 + MAX_STOPS * GRACE_MS)], step.state);
            expect(quietEnd.effects).toEqual([]);
            expect(entry(quietEnd.state)).toMatchObject({ desired: false, issuer: 0, lastError: null });
            expect(display(quietEnd.state, ON)).toEqual({ kind: "scanning", ours: false });
            expect(run([want(false, 20000)], quietEnd.state).effects).toEqual([STOP(1 + MAX_STOPS)]);
        }
    });

    test("a stop the page issued on its own tells the user nothing when it fails, and is tried again after a grace", () => {
        const at = SCAN_DURATION_MS;
        const byDeadline = run([tick(at), reply(1, FAILED, at + 10)], RUNNING);
        expect(byDeadline.effects).toEqual([STOP(1)]);
        expect(entry(byDeadline.state)).toMatchObject({ issuer: 0, lastError: null });
        const retried = run([tick(at + 10 + GRACE_MS), reply(2, OK, at + 20 + GRACE_MS)], byDeadline.state);
        expect(retried.effects).toEqual([STOP(2)]);
        expect(entry(retried.state)).toMatchObject({ issuer: null, stops: 0 });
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
        const released = run([reply(1, OK, 30010), seen(false, 30020)], ended.state);
        expect(entry(released.state)?.issuer).toBeNull();
        const next = run([want(true, 31000)], released.state);
        expect(next.effects).toEqual([START(2, 1)]);
        expect(entry(next.state)?.issuer).toBe(1);
    });

    test("an open intent keeps its issuer: the retries after a swap and the give-up's stop go through it", () => {
        const spent = run([seen(false), want(true, 0), reply(0, OK, 0), SWAP(1000), tick(GRACE_MS)]);
        expect(spent.effects).toEqual([START(0, 0), START(1, 0)]);
        expect(entry(spent.state)).toMatchObject({ issuer: 0, starts: 1 });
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
        expect(entry(closed.state)).toMatchObject({ desired: true, issuer: null, deadline: 30000, starts: 0 });
        const fallen = run([seen(false, 200)], closed.state);
        expect(fallen.effects).toEqual([START(1, 1)]);
        expect(entry(fallen.state)?.issuer).toBe(1);
    });

    test("a start the close took with it is an attempt: judged no further, counted, and the next waits for the grace", () => {
        const pending = run([seen(false), want(true, 0), CLOSE(0, 5)]);
        expect(pending.effects).toEqual([START(0, 0)]);
        expect(entry(pending.state)).toMatchObject({ issuer: null, starts: 1, graceUntil: 5 + GRACE_MS });
        expect(entry(pending.state)?.inFlight).toMatchObject({ kind: "start", sender: 0, stale: true });
        const answered = run([reply(0, FAILED, 10)], pending.state);
        expect(answered.effects).toEqual([]);
        expect(entry(answered.state)).toMatchObject({ lastError: null, issuer: null, inFlight: null });
        const next = run([tick(5 + GRACE_MS)], answered.state);
        expect(next.effects).toEqual([START(1, 1)]);
        expect(entry(next.state)).toMatchObject({ issuer: 1, starts: 1 });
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

    test("a removed adapter's entry goes with the close of its last issuer, taking its error with it", () => {
        const kept = run([want(false, 100), reply(1, DENIED, 110), REMOVED], RUNNING);
        expect(kept.effects).toEqual([STOP(1)]);
        expect(entry(kept.state)).toMatchObject({ removed: true, issuer: 0, lastError: { final: true } });
        const closed = run([CLOSE(0, 200)], kept.state);
        expect(closed.effects).toEqual([]);
        expect(closed.state.entries.size).toBe(0);
        expect(entry(run([seen(false, 300)], closed.state).state)?.lastError).toBeNull();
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
            const timers = [...state.entries.values()].flatMap((e) =>
                [e.deadline, e.graceUntil].filter((t) => t !== null),
            );
            if (timers.length === 0) return { state, sent };
            now = Math.max(now, Math.min(...timers));
            took(apply(state, tick(now)));
        }
        throw new Error("the reducer never settled");
    }

    /**
     * No call out and no timer. A powered intent with Discovering false holds a call, a grace, a deadline or a final
     * error (which ends it), and a met one holds its deadline: so what remains wants nothing, or waits for power alone.
     */
    const quiet = ({ state }: { state: ScanState }) => {
        for (const e of state.entries.values()) {
            expect(e.inFlight).toBeNull();
            expect(e.graceUntil).toBeNull();
            expect(e.deadline).toBeNull();
            expect(e.desired && e.powered && !e.discovering && e.lastError?.final !== true).toBe(false);
            expect(!e.desired || !e.powered).toBe(true);
        }
    };

    test("once the calls are answered and the clock has run out, an entry is met, over, waiting for power, or final", () => {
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

describe("apply: other scans, leaving, removal, identity", () => {
    test("another application's scan: Scan joins without a call, Stop leaves it alone", () => {
        const theirs = run([seen(true, 0)]);
        expect(display(theirs.state, ON)).toEqual({ kind: "scanning", ours: false });

        const joined = run([want(true, 0)], theirs.state);
        expect(joined.effects).toEqual([]);
        expect(display(joined.state, ON)).toEqual({ kind: "scanning", ours: true, secondsLeft: 30 });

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

    test("removal drops a clean entry, keeps one with a call out until its client is released, and numbers on", () => {
        expect(run([seen(false), REMOVED]).state.entries.size).toBe(0);

        const once = run([seen(false), want(true, 0), REMOVED]);
        expect(once.effects).toEqual([START(0)]);
        expect(entry(once.state)).toMatchObject({ desired: false, issuer: 0, removed: true });
        expect(entry(once.state)?.inFlight).toMatchObject({ kind: "start", stale: true });
        expect(apply(once.state, REMOVED).state).toBe(once.state);
        // the stale start's refusal is a fact: nothing of ours went through, so the entry goes with the adapter
        const refusedLate = run([reply(0, DENIED, 10)], once.state);
        expect(refusedLate.effects).toEqual([]);
        expect(refusedLate.state.entries.size).toBe(0);
        const releasing = run([reply(0, OK, 10)], once.state);
        expect(releasing.effects).toEqual([STOP(1)]);
        const released = run([reply(1, OK, 20)], releasing.state);
        expect(released.effects).toEqual([]);
        expect(released.state.entries.size).toBe(0);

        // removal during the release: the outstanding stop's ok reply is read in full
        const midStop = run([want(false, 100), REMOVED, reply(1, OK, 110)], RUNNING);
        expect(midStop.effects).toEqual([STOP(1)]);
        expect(midStop.state.entries.size).toBe(0);

        const fresh = run([seen(false, 40), want(true, 50)], released.state);
        expect(fresh.effects).toEqual([START(2)]);
        expect(apply(fresh.state, reply(0, OK, 60)).state).toBe(fresh.state);
    });

    test("a reply for a call not in flight and an unchanged observation keep the state object", () => {
        expect(apply(INITIAL, seen(false, 0, false)).state).toBe(INITIAL);
        expect(apply(RUNNING, reply(7, OK, 1)).state).toBe(RUNNING);
        expect(apply(RUNNING, seen(true, 1)).state).toBe(RUNNING);
    });

    test("the display follows the rendered snapshot, not the reducer's last observation", () => {
        expect(display(RUNNING, OFF)).toEqual({ kind: "starting" });
        expect(display(RUNNING, ON, 1000)).toMatchObject({ kind: "scanning", ours: true, secondsLeft: 29 });
    });
});

describe("secondsLeft", () => {
    test("rounds up so the label never shows 0 s while time remains, and clamps after the deadline", () => {
        expect(secondsLeft(30000, 0)).toBe(30);
        expect(secondsLeft(30000, 29001)).toBe(1);
        expect(secondsLeft(30000, 30000)).toBe(0);
        expect(secondsLeft(30000, 31000)).toBe(0);
    });
});
