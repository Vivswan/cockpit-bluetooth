/// <reference types="bun" />
// What a harness tier measures, under one guarantee: A reading produced by `run`, `settle`, `parse` or a scan
// session reaches a pass row only through `verdict`, `report` accepts only rows built by `verdict` or `failedRow`,
// and a failure of a command, poll, parse or session is terminal; deliberate construction of fake rows or readings
// by project code (generic spread copies, hand-made thenables) is out of scope.
//
// A failure is terminal unless its caller made it with `pending`, the one mark for a state that is legitimately not
// there yet. The classes keep their fields private, so only this module builds a reading or a row.
import { expect } from "@playwright/test";

class OkReading<T> {
    readonly ok = true;
    readonly #value: T;

    constructor(value: T) {
        this.#value = value;
    }

    get value(): T {
        return this.#value;
    }
}

class FailedReading {
    readonly ok = false;
    readonly #error: string;
    readonly #status: number | null;
    readonly #retryable: boolean;

    constructor(error: string, status: number | null, retryable: boolean) {
        this.#error = flatten(error);
        this.#status = status;
        this.#retryable = retryable;
    }

    get error(): string {
        return this.#error;
    }

    /** The command's exit status behind this failure, when a command is what failed. */
    get status(): number | null {
        return this.#status;
    }

    /** True only for a `pending` reading: a poll may try again; every other failure is terminal. */
    get retryable(): boolean {
        return this.#retryable;
    }
}

export type Reading<T> = OkReading<T> | FailedReading;

/** What a reading may hold: never another reading, never a promise, never a function. */
type Plain<T> = T extends Reading<unknown> | PromiseLike<unknown> | ((...args: never[]) => unknown) ? never : T;

/** What a converter may return: a plain value, or a reading that parse flattens exactly once. */
type Unnested<R> = R extends Reading<infer V> ? V : R;

class Row {
    readonly #name: string;
    readonly #result: string;
    readonly #passed: boolean;

    constructor(name: string, result: string, passed: boolean) {
        this.#name = name;
        this.#result = result;
        this.#passed = passed;
    }

    get name(): string {
        return this.#name;
    }

    get result(): string {
        return this.#result;
    }

    get passed(): boolean {
        return this.#passed;
    }
}

/** One row of the results table; only verdict and failedRow build one. */
export type Check = Row;

export interface Output {
    stdout: string;
    stderr: string;
}

/** The poll's exception state, distinct from a message, so an empty message is still an exception. */
interface Thrown {
    error: unknown;
}

function isReading(value: unknown): value is Reading<unknown> {
    return value instanceof OkReading || value instanceof FailedReading;
}

/** A function, or anything with a callable `then`: neither is a settled value. */
function isDeferred(value: unknown): boolean {
    if (typeof value === "function") return true;

    return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

/** Keeps a refused thenable's rejection from surfacing as unhandled; the refusal itself happened synchronously. */
function discard(value: unknown): void {
    Promise.resolve(value).catch(() => undefined);
}

/** One line for a table cell: newlines become " / ". */
export function flatten(text: string): string {
    return text.trim().replaceAll("\n", " / ");
}

/** Any value as diagnostic text; never throws (a thrown null, a BigInt, a null-prototype object, a revoked proxy). */
export function describe(value: unknown): string {
    if (typeof value === "string") return value;

    try {
        if (value instanceof Error) return value.message === "" ? value.name : `${value.name}: ${value.message}`;

        return Bun.inspect(value);
    } catch {
        return "<unprintable>";
    }
}

function describeReading<T>(reading: Reading<T>): string {
    return reading.ok ? describe(reading.value) : reading.error;
}

/** An ok reading of a plain value; a reading, a promise or a function inside a reading is refused. */
export function ok<T>(value: Plain<T>): Reading<T> {
    if (isReading(value)) throw new TypeError("a reading cannot hold a reading");

    if (isDeferred(value)) {
        discard(value);
        throw new TypeError("a reading cannot hold a promise or a function");
    }

    return new OkReading(value);
}

/** A terminal failure; `status` is the exit status when a command failed. */
export function failed<T>(error: string, status: number | null = null): Reading<T> {
    return new FailedReading(error, status, false);
}

/** A state that is not there yet, which a poll may try again; a verdict on it fails like any failure. */
export function pending<T>(reason: string): Reading<T> {
    return new FailedReading(reason, null, true);
}

/** Runs a command to completion with Bun's own spawn, which keeps a numeric signal: a missing executable or a timeout first (a timed-out command fails whatever it exited with), then a non-zero exit or a signal. */
export function run(command: string, args: string[], timeoutMs: number): Reading<Output> {
    const line = `${command} ${args.join(" ")}`;
    let result: Bun.SyncSubprocess<"pipe", "pipe">;
    try {
        result = Bun.spawnSync([command, ...args], { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    } catch (error) {
        return failed(`${line}: ${describe(error)}`);
    }

    const stderr = result.stderr.toString();
    if (result.exitedDueToTimeout) return failed(`${line}: timed out after ${timeoutMs} ms ${stderr}`);

    if (result.exitCode !== 0)
        return failed(`${line}: exit ${result.exitCode ?? result.signalCode}: ${stderr}`, result.exitCode);

    return ok({ stdout: result.stdout.toString().trim(), stderr });
}

/** Converts an ok reading's value synchronously; a converter may return a reading, flattened once; a throw, a promise or a function is a failed reading. */
export function parse<T, R>(reading: Reading<T>, convert: (value: T) => Plain<R> | Reading<R>): Reading<Unnested<R>> {
    if (!reading.ok) return reading;

    try {
        const converted = convert(reading.value);
        if (isReading(converted)) return converted as Reading<Unnested<R>>;

        if (isDeferred(converted)) {
            discard(converted);
            return failed("parse failed: the converter returned a promise or a function");
        }

        return ok(converted as Plain<Unnested<R>>);
    } catch (error) {
        return failed(`parse failed: ${describe(error)}`);
    }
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

/** The row for a reading: it passes only when the reading is ok and `accept` holds exactly; a failed reading prints its error. */
export function verdict<T>(
    name: string,
    reading: Reading<T>,
    accept: (value: T) => boolean,
    show: (value: T) => string = describe,
): Check {
    if (!isReading(reading)) throw new TypeError(`${name}: a verdict needs a reading, not a copy of one`);

    if (!reading.ok) return new Row(name, reading.error, false);

    return new Row(name, show(reading.value), accept(reading.value) === true);
}

/** A failed row for a diagnostic that is no reading of its own (a step never reached, a child never started). */
export function failedRow(name: string, diagnostic: string): Check {
    return new Row(name, flatten(diagnostic), false);
}

/** Prints the table; anything that is not a row built here is refused. */
export function report(checks: Check[]): void {
    for (const check of checks) {
        if (!(check instanceof Row)) throw new TypeError("report accepts rows built by verdict or failedRow only");
    }

    console.log("| Check | Result | Verdict |");
    console.log("| --- | --- | --- |");
    for (const check of checks) {
        console.log(`| ${check.name} | ${check.result} | ${check.passed ? "pass" : "FAIL"} |`);
    }
}
