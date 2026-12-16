// What drifts silently: sysfs prints "0" or "1" with a trailing newline, and a hard block does not clear the soft
// bit; both bits are kept because `rfkill unblock` lifts only the soft one.
import { describe, expect, mock, test } from "bun:test";

mock.module("cockpit", () => ({ default: {} }));

const { radioState } = await import("../../../src/host/rfkill");

describe("radioState", () => {
    test.each([
        ["both clear", "0\n", "0\n", { kind: "on", index: 3 }],
        ["soft block only", "1\n", "0\n", { kind: "soft-blocked", index: 3 }],
        ["hard block hides nothing", "0\n", "1\n", { kind: "hard-blocked", index: 3, soft: false }],
        ["hard block over a soft block", "1\n", "1\n", { kind: "hard-blocked", index: 3, soft: true }],
    ] as const)("%s", (_name, soft, hard, expected) => {
        expect(radioState(3, soft, hard)).toEqual(expected);
    });
});
