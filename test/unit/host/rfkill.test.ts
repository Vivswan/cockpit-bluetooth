// What drifts silently: sysfs prints "0" or "1" with a trailing newline, and a hard block does not clear the soft
// bit; both bits are kept because `rfkill unblock` lifts only the soft one. The unblock argv is util-linux's
// contract (`rfkill unblock <id>`), and `superuser: "require"` is what makes Cockpit fail the call with
// access-denied, the admin-access tier, while administrative access is off.
import { describe, expect, mock, test } from "bun:test";

const spawn = mock(() => Promise.resolve(""));
mock.module("cockpit", () => ({ default: { spawn } }));

const { radioState, unblockRadio } = await import("../../../src/host/rfkill");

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

describe("unblockRadio", () => {
    test("runs rfkill unblock on the entry's index as administrator", async () => {
        await unblockRadio({ kind: "soft-blocked", index: 3 });

        expect(spawn).toHaveBeenCalledWith(["rfkill", "unblock", "3"], { superuser: "require", err: "message" });
    });
});
