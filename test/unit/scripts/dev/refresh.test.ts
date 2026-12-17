// The refresh schedule under bun's fake timers, counting the requests it makes: one retry timer however many fetches
// failed, doubling to the cap, reset by a state; going offline cancels it; one fetch for a burst; a stale answer dropped.
import { drainMicrotasks } from "bun:jsc";
import { afterEach, expect, jest, test } from "bun:test";

import { Refresher } from "../../../../scripts/dev/refresh";
import type { StateAnswer } from "../../../../scripts/dev/view";

const FAILED: StateAnswer = { kind: "failure", line: "! state: TypeError: Failed to fetch" };
const STATE: StateAnswer = { kind: "state", state: { cockpitPort: 9690, login: "demo / secret", phase: "running", user: "root", rows: [], devices: [], defaultAgent: { kind: "none" } } };
const DELAYS = { first: 500, cap: 2000, soon: 300 };

// fake timers are this file's alone: a later file in the same process must not inherit them
afterEach(() => jest.useRealTimers());

/** The fetch a timer started, taken to its answer applied: every promise reaction pending, no timer advanced. */
function settled(): void {
    drainMicrotasks();
}

/** A schedule over a fetch that answers `answer()` at once and records when (fake milliseconds since the test began); the clock is the global one, which the fake timers replace per test. */
function scheduled(answer: () => StateAnswer): { refresher: Refresher<ReturnType<typeof setTimeout>>; requests: number[]; applied: StateAnswer[] } {
    jest.useFakeTimers();
    const began = Date.now();
    const requests: number[] = [];
    const applied: StateAnswer[] = [];
    const refresher = new Refresher(
        async () => {
            requests.push(Date.now() - began);
            return answer();
        },
        (got) => void applied.push(got),
        globalThis,
        DELAYS,
    );

    return { refresher, requests, applied };
}

test("one retry timer however many fetches failed, doubling to the cap and reset by a state", async () => {
    let answer: StateAnswer = FAILED;
    const { refresher, requests, applied } = scheduled(() => answer);

    // two failures at once: the second fetch cancels the first's timer and backs off further, so one timer waits
    refresher.online = true;
    await refresher.fetch();
    await refresher.fetch();
    expect([requests, jest.getTimerCount()]).toEqual([[0, 0], 1]);

    // the one timer runs the schedule, at the cap from the third failure on
    jest.advanceTimersByTime(1000);
    settled();
    jest.advanceTimersByTime(2000);
    settled();
    jest.advanceTimersByTime(2000);
    settled();
    expect([requests, jest.getTimerCount()]).toEqual([[0, 0, 1000, 3000, 5000], 1]);

    // a state resets the delay: nothing waits after it, and the next failure waits the first delay again
    answer = STATE;
    jest.advanceTimersByTime(2000);
    settled();
    expect([requests.at(-1), jest.getTimerCount()]).toEqual([7000, 0]);
    answer = FAILED;
    await refresher.fetch();
    jest.advanceTimersByTime(500);
    settled();
    expect([requests.slice(-2), applied.length]).toEqual([[7000, 7500], 8]);
});

test("going offline cancels the retry waiting: no fetch while the socket is closed, and none after the delay", async () => {
    const { refresher, requests } = scheduled(() => FAILED);

    refresher.online = true;
    await refresher.fetch();
    expect(jest.getTimerCount()).toBe(1);

    refresher.online = false;
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(10_000);
    settled();
    await refresher.fetch();
    expect([requests, jest.getTimerCount()]).toEqual([[0, 10_000], 0]);
});

test("a burst of mock lines fetches once, after the gathering delay; an answer older than a later fetch is dropped", async () => {
    jest.useFakeTimers();
    const answers: { resolve: (answer: StateAnswer) => void }[] = [];
    const applied: StateAnswer[] = [];
    const refresher = new Refresher(
        () =>
            new Promise<StateAnswer>((resolve) => {
                answers.push({ resolve });
            }),
        (got) => void applied.push(got),
        globalThis,
        DELAYS,
    );

    refresher.soon();
    refresher.soon();
    refresher.soon();
    expect([answers.length, jest.getTimerCount()]).toEqual([0, 1]);
    jest.advanceTimersByTime(300);
    expect([answers.length, jest.getTimerCount()]).toEqual([1, 0]);

    // a second fetch begins while the first is out; the first's answer, landing last, is dropped
    const second = refresher.fetch();
    answers[1]?.resolve(STATE);
    answers[0]?.resolve(FAILED);
    expect([await second, applied]).toEqual([STATE, [STATE]]);
});
