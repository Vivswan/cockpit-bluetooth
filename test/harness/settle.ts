/// <reference types="bun" />
// The one Playwright-bound reading: a poll over a synchronous read, through Playwright's expect.poll. Apart from
// reading.ts so that a consumer with no browser suite (the developer session's preflight) loads no Playwright.
import { expect } from "@playwright/test";

import { describe } from "./describe";
import { type Reading, failed, pending } from "./reading";

/** The poll's exception state, distinct from a message, so an empty message is still an exception. */
interface Thrown {
    error: unknown;
}

function describeReading<T>(reading: Reading<T>): string {
    return reading.ok ? describe(reading.value) : reading.error;
}

/** Polls `read` until an ok reading satisfies `accept` with exactly true within `timeoutMs`, a deadline: a reading that satisfies it after the deadline fails; a throw, a failure that is not pending, or the poll's own rejection ends it failed. */
export async function settle<T>(
    read: () => Reading<T>,
    accept: (value: T) => boolean,
    timeoutMs: number,
    intervalMs: number,
): Promise<Reading<T>> {
    const started = Date.now();
    let last: Reading<T> = pending("never read");
    let satisfied = false;
    let thrown: Thrown | null = null;
    let rejection: unknown = null;
    try {
        await expect
            .poll(
                () => {
                    try {
                        last = read();
                        satisfied = last.ok && accept(last.value) === true;
                        const elapsedMs = Date.now() - started;
                        if (satisfied && elapsedMs > timeoutMs) {
                            // a synchronous read can outlive the poll's timer; what it read after the deadline is no pass
                            last = failed(
                                `poll deadline of ${timeoutMs} ms passed during the read that satisfied the predicate (${elapsedMs} ms); it read: ${describeReading(last)}`,
                            );
                            satisfied = false;
                        }
                    } catch (error) {
                        thrown = { error };
                    }
                    // a throw or a terminal failure stops the poll here; the result below never passes on either
                    const terminal = !last.ok && !last.retryable;
                    return satisfied || terminal || thrown !== null;
                },
                { timeout: timeoutMs, intervals: [intervalMs] },
            )
            .toBe(true);
    } catch (error) {
        rejection = error;
    }

    if (thrown !== null)
        return failed(`poll failed: ${describe((thrown as Thrown).error)}; last reading: ${describeReading(last)}`);

    if (rejection !== null) {
        return failed(
            `poll exhausted after ${timeoutMs} ms; last reading: ${describeReading(last)}; ${describe(rejection)}`,
        );
    }

    if (!last.ok) return last;

    return satisfied
        ? last
        : failed(`poll ended without a satisfied predicate; last reading: ${describeReading(last)}`);
}
