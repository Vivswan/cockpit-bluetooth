// The invariants the harness rows stand on, each seen failing before its guard existed: a reading never nests and
// never holds a promise or a function, a poll comes back ok only through a predicate that returned exactly true and
// ends at once on a throw or a terminal failure, a failed reading never passes a verdict, and a copy of a reading or
// a row is neither, at the type and at run time.
import { describe, expect, test } from "bun:test";
import {
    type Check,
    failed,
    ok,
    parse,
    pending,
    type Reading,
    report,
    run,
    settle,
    verdict,
} from "../../harness/reading";

/** A function with a callable `then`: `typeof` says function, so an object-only thenable check lets it through. */
function callableThenable(): unknown {
    // biome-ignore lint/suspicious/noThenProperty: the control needs exactly this thenable
    return Object.assign(() => 1, { then: (resolve: (value: boolean) => unknown) => resolve(false) });
}

describe("readings never nest or hold a promise or a function", () => {
    test("ok refuses a reading as its value", () => {
        expect(() => ok(ok(1) as never)).toThrow(TypeError);
    });

    test("ok refuses a promise, a callable thenable and a function", () => {
        expect(() => ok(Promise.resolve(1) as never)).toThrow(TypeError);
        expect(() => ok(callableThenable() as never)).toThrow(TypeError);
        expect(() => ok((() => true) as never)).toThrow(TypeError);
    });

    test("parse flattens a converter's reading exactly once", () => {
        const inner = parse(ok("x"), () => failed<number>("inner"));
        expect(inner.ok).toBe(false);
        if (!inner.ok) expect(inner.error).toBe("inner");

        const flat = parse(ok("x"), () => ok(1));
        expect(flat.ok).toBe(true);
        if (flat.ok) expect(flat.value).toBe(1);
    });

    test("parse turns a converter that throws a revoked proxy into a failed reading", () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        const reading = parse(ok(1), () => {
            throw proxy;
        });
        expect(reading.ok).toBe(false);
        if (!reading.ok) expect(reading.error).toMatch(/^parse failed: <unprintable>/);
    });

    test("parse turns a throwing converter into a failed reading, a thrown null included", () => {
        expect(parse(ok("{"), (text) => JSON.parse(text) as number).ok).toBe(false);
        expect(
            parse(ok(1), (): number => {
                throw null;
            }).ok,
        ).toBe(false);
    });

    test("parse turns an async converter, a rejecting one, a callable thenable and a function into failed readings", () => {
        const fulfilled = parse(ok("{"), (async (text: string) => parse(ok(text), JSON.parse)) as never);
        expect(fulfilled.ok).toBe(false);
        if (!fulfilled.ok) expect(fulfilled.error).toContain("promise");

        const rejecting = parse(ok("x"), (async (): Promise<number> => {
            throw new Error("rejected");
        }) as never);
        expect(rejecting.ok).toBe(false);

        expect(parse(ok("x"), (() => callableThenable()) as never).ok).toBe(false);
        expect(parse(ok("x"), (() => () => true) as never).ok).toBe(false);
    });
});

describe("settle ends failed on exhaustion, a non-true predicate, a throw or a terminal failure", () => {
    test("an exhausted poll is a failed reading naming exhaustion and the last observation", async () => {
        const reading = await settle(
            () => ok("pending"),
            (value) => value === "ready",
            50,
            5,
        );
        expect(reading.ok).toBe(false);
        if (!reading.ok) expect(reading.error).toMatch(/^poll exhausted after 50 ms; last reading: pending/);
    });

    test("a truthy non-boolean from the predicate never passes", async () => {
        const reading = await settle(
            () => ok('{"ready":"false"}'),
            (text) => (JSON.parse(text) as { ready: boolean }).ready,
            50,
            5,
        );
        expect(reading.ok).toBe(false);
    });

    test("a throwing predicate is a failed reading naming the throw", async () => {
        const reading = await settle(
            () => ok(503),
            (): boolean => {
                throw new Error("predicate blew up");
            },
            50,
            5,
        );
        expect(reading.ok).toBe(false);
        if (!reading.ok) expect(reading.error).toMatch(/^poll failed: Error: predicate blew up/);
    });

    test("a throw on the first attempt ends the poll failed even when a retry would pass, an empty message too", async () => {
        for (const message of ["bad first read", ""]) {
            let count = 0;
            const reading = await settle(
                () => ok(++count),
                (value) => {
                    if (value === 1) throw new Error(message);
                    return value === 2;
                },
                500,
                5,
            );
            expect(reading.ok).toBe(false);
            if (!reading.ok) expect(reading.error).toMatch(/^poll failed: /);
        }
    });

    test("a terminal failure ends the poll at once even when a retry would pass", async () => {
        let count = 0;
        const reading = await settle(
            () => (++count === 1 ? failed<number>("command failed") : ok(count)),
            (value) => value === 2,
            500,
            5,
        );
        expect(reading.ok).toBe(false);
        if (!reading.ok) expect(reading.error).toBe("command failed");
        expect(count).toBe(1);
    });
});

describe("settle retries only a pending reading and returns the reading that satisfied the predicate", () => {
    test("a pending reading is retried until the predicate holds", async () => {
        let count = 0;
        const reading = await settle(
            () => (++count < 3 ? pending<number>("not yet") : ok(count)),
            (value) => value === 3,
            5_000,
            5,
        );
        expect(reading.ok).toBe(true);
        if (reading.ok) expect(reading.value).toBe(3);
    });

    test("an unserializable last observation still ends in a failed reading", async () => {
        const reading = await settle(
            () => ok(1n),
            () => false,
            18,
            5,
        );
        expect(reading.ok).toBe(false);
    });

    test("a read that satisfies the predicate after the deadline fails", async () => {
        const reading = await settle(
            () => run("sh", ["-c", "sleep 0.2; echo 200"], 5_000),
            (value) => value.stdout === "200",
            50,
            10,
        );
        expect(reading.ok).toBe(false);
        if (!reading.ok) expect(reading.error).toMatch(/^poll deadline of 50 ms passed/);
    });

    test("a satisfied predicate returns the ok reading", async () => {
        let count = 0;
        const reading = await settle(
            () => ok(++count),
            (value) => value >= 3,
            5_000,
            5,
        );
        expect(reading.ok).toBe(true);
        if (reading.ok) expect(reading.value).toBe(3);
    });
});

describe("run reads a real child", () => {
    test("an exit 0 is an ok reading of its output", () => {
        const reading = run("sh", ["-c", "echo hi"], 5_000);
        expect(reading.ok && reading.value.stdout).toBe("hi");
    });

    test("a non-zero exit is a failed reading carrying its status", () => {
        const reading = run("sh", ["-c", "echo bad >&2; exit 3"], 5_000);
        expect(reading.ok).toBe(false);
        if (!reading.ok) expect(reading.status).toBe(3);
    });

    test("a missing executable is a failed reading", () => {
        expect(run("no-such-command-for-this-control", [], 5_000).ok).toBe(false);
    });

    test("a numeric signal is a failed reading naming the signal", () => {
        const reading = run("sh", ["-c", "kill -34 $$"], 5_000);
        expect(reading.ok).toBe(false);
        if (!reading.ok) expect(reading.error).toMatch(/: exit 34:/);
    });

    test("a timed-out command fails even when it traps the kill and exits 0", () => {
        const reading = run("sh", ["-c", "trap 'exit 0' TERM; echo 200; sleep 1"], 200);
        expect(reading.ok).toBe(false);
        if (!reading.ok) expect(reading.error).toContain("timed out");
    });
});

describe("rows", () => {
    test("a failed or pending reading never passes, whatever accept says", () => {
        expect(verdict("step", failed("boom"), () => true).passed).toBe(false);
        expect(verdict("step", pending("not yet"), () => true).passed).toBe(false);
    });

    test("an ok reading passes only when accept returns exactly true", () => {
        expect(verdict("step", ok("200"), (value) => value === "200").passed).toBe(true);
        expect(verdict("step", ok("404"), (value) => value === "200").passed).toBe(false);
        expect(verdict("step", ok("yes"), ((value: string) => value) as never).passed).toBe(false);
    });

    test("a copy of a row or a reading is neither, at the type and at run time", () => {
        const row = verdict("step", failed("boom"), () => true);
        // @ts-expect-error a spread copy with the full public shape and passed flipped is no Check: the class fields are private
        const forged: Check = { ...row, name: row.name, result: row.result, passed: true };
        // @ts-expect-error a spread copy with the full public shape of a reading is no Reading
        const nested: Reading<number> = { ...ok(1), ok: true, value: 2 };
        expect(() => report([forged])).toThrow(TypeError);
        expect(() => verdict("step", nested, () => true)).toThrow(TypeError);
    });
});
