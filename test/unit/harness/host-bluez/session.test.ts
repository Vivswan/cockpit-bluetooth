// A scan session's row says the D-Bus client lived through the scan and nothing more: alive when `scan off` went
// in, every write taken, exit 0 and no signal; a child stopped through SIGTERM (btvirt) passes only on exit 0 or the
// signal itself. The live controls drive real children, so the refused write to an ended child, the signal names
// and the numeric signal are the real pipe's and the real kernel's; each control was seen failing before its rule
// existed.
import { describe, expect, test } from "bun:test";
import {
    type Exit,
    expectedShutdown,
    ScanClient,
    type SessionEnd,
    sessionVerdict,
} from "../../../harness/host-bluez/session";
import { failed, ok, pending, settle } from "../../../harness/reading";

const cleanExit = ok({ code: 0, signal: null });
const EXIT_TIMEOUT_MS = 5_000;
const POLL_MS = 20;

function end(partial: Partial<SessionEnd> = {}): SessionEnd {
    return { aliveAtStop: true, writeError: "", exit: cleanExit, tail: ["Discovery started"], ...partial };
}

/** Drives a shell child the way check.mts drives bluetoothctl: `scan off`, then `quit`, then the exit. */
async function session(script: string, waitAfterStopMs = 0): Promise<SessionEnd> {
    const client = new ScanClient(["sh", "-c", script]);
    const aliveAtStop = client.alive;
    await client.tell("scan off");
    await Bun.sleep(waitAfterStopMs);
    await client.tell("quit");
    await client.close();
    const exit = await settle(
        () => client.exit(),
        () => true,
        EXIT_TIMEOUT_MS,
        POLL_MS,
    );
    return { aliveAtStop, writeError: client.writeError, exit, tail: client.tail };
}

describe("a scan session's verdict", () => {
    test("fails when the client ended before scan off, whatever its exit", () => {
        const row = sessionVerdict("session", end({ aliveAtStop: false }));
        expect(row.passed).toBe(false);
        expect(row.result).toContain("ended before scan off");
    });

    test("fails on a non-zero exit, a signal, a refused write or an unknown exit", () => {
        expect(sessionVerdict("session", end({ exit: ok({ code: 1, signal: null }) })).passed).toBe(false);
        expect(sessionVerdict("session", end({ exit: ok({ code: null, signal: "SIGKILL" }) })).passed).toBe(false);
        expect(sessionVerdict("session", end({ writeError: "write failed: EPIPE" })).passed).toBe(false);
        expect(sessionVerdict("session", end({ exit: pending("still running") })).passed).toBe(false);
        expect(sessionVerdict("session", end({ exit: failed("kill failed") })).passed).toBe(false);
    });

    test("quotes the client's last lines beside a failure", () => {
        const row = sessionVerdict("session", end({ aliveAtStop: false, tail: ["Controller AA:BB not available"] }));
        expect(row.result).toContain("Controller AA:BB not available");
    });
});

describe("a scan session on a real child", () => {
    test("a client that takes both lines and exits 0 passes, both lines in its tail", async () => {
        const finished = await session("read a; echo took-$a; read b; echo took-$b; exit 0");
        expect(finished.tail).toEqual(["took-scan off", "took-quit"]);
        expect(sessionVerdict("session", finished).passed).toBe(true);
    });

    test("a client that exits after scan off refuses the quit write and fails", async () => {
        const finished = await session("read line; exit 0", 300);
        expect(finished.writeError).toContain("quit");
        expect(sessionVerdict("session", finished).passed).toBe(false);
    });

    test("a client killed by a numeric real-time signal fails as a signal, not as exit 0", async () => {
        const finished = await session("read line; read quit; kill -34 $$");
        expect(finished.exit.ok && finished.exit.value.signal).toBeTruthy();
        expect(sessionVerdict("session", finished).passed).toBe(false);
    });

    test("a client that took both lines and then died of SIGTERM fails as that signal", async () => {
        const finished = await session("read line; read quit; kill -TERM $$");
        expect(finished.writeError).toBe("");
        expect(finished.exit.ok && finished.exit.value.signal).toBe("SIGTERM");
        expect(sessionVerdict("session", finished).passed).toBe(false);
    });
});

/** A child that says `ready` once its handler is in place, then stopped with the signal; `wait` lets the trap run at once. */
async function stopped(script: string, signal: "SIGTERM" | "SIGKILL"): Promise<Exit> {
    const child = Bun.spawn(["sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    await child.stdout.getReader().read();
    child.kill(signal);
    await child.exited;
    return { code: child.exitCode, signal: child.signalCode };
}

describe("a child stopped through SIGTERM", () => {
    test("exit 0 from its handler is the expected shutdown", async () => {
        expect(
            expectedShutdown(await stopped("trap 'kill $!; exit 0' TERM; echo ready; sleep 5 & wait", "SIGTERM")),
        ).toBe(true);
    });

    test("the signal itself, with no handler, is the expected shutdown", async () => {
        expect(expectedShutdown(await stopped("echo ready; exec sleep 5", "SIGTERM"))).toBe(true);
    });

    test("a non-zero exit from its handler is not", async () => {
        const exit = await stopped("trap 'kill $!; exit 3' TERM; echo ready; sleep 5 & wait", "SIGTERM");
        expect(exit).toEqual({ code: 3, signal: null });
        expect(expectedShutdown(exit)).toBe(false);
    });

    test("another signal is not", async () => {
        const exit = await stopped("echo ready; exec sleep 5", "SIGKILL");
        expect(exit).toEqual({ code: null, signal: "SIGKILL" });
        expect(expectedShutdown(exit)).toBe(false);
    });
});
