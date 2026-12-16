// The package runner's poll over a container that must stay up, without an engine: a fake client whose end is
// recorded when told, and a real child where bun's recording of the exit is itself under test. What would drift
// silently: a reading taken while the client was leaving passed the token and the page rows (a synchronous exec that
// outlived the container), and an end recorded before the poll was never consulted.
import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Attached, startCaptured } from "../../../harness/attached";
import { type Attended, settleAttached } from "../../../harness/packages/settle-attached";
import { ok, pending } from "../../../harness/reading";
import { fakeClient, scratchFile } from "../fixtures";

const LAST_WORDS = "last words";

/** A log file holding LAST_WORDS, in a scratch directory that goes with the test. */
function logWith(): { readonly path: string } & Disposable {
    return scratchFile("run.log", `${LAST_WORDS}\n`);
}

function attended(client: Attached, log: string): Attended {
    return { client, clientName: "podman run", log, before: "the token was served", timeoutMs: 2_000, intervalMs: 10 };
}

test("a reading accepted while the client stays attached passes", async () => {
    using log = logWith();
    const { client } = fakeClient();

    const settled = await settleAttached(attended(client, log.path), () => ok("matched"), (text) => text === "matched");

    expect(settled.ok ? settled.value : settled.error).toBe("matched");
});

test("an end recorded before the poll refuses the row before any reading", async () => {
    using log = logWith();
    const { client, end } = fakeClient();
    end(7);
    let reads = 0;
    const read = () => {
        reads += 1;

        return ok("matched");
    };

    const settled = await settleAttached(attended(client, log.path), read, (text) => text === "matched");

    expect(settled.ok ? settled.value : settled.error).toBe(`podman run exit 7 before the token was served; log: ${LAST_WORDS}`);
    expect(reads).toBe(0);
});

test("a real child that exits during a 60 ms synchronous reading refuses that reading, since bun records the exit only once the event loop turns", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-poll-"));
    const log = join(scratch.path, "run.log");
    // the child leaves 20 ms in, inside the one reading's 60 ms of synchronous work
    const child = startCaptured(["sh", "-c", `sleep 0.02; echo ${LAST_WORDS}; exit 7`], log);
    let reads = 0;
    const read = () => {
        reads += 1;
        Bun.sleepSync(60);

        return ok("matched");
    };

    const settled = await settleAttached(attended(child, log), read, (text) => text === "matched");

    expect(settled.ok ? settled.value : settled.error).toBe(`podman run exit 7 before the token was served; log: ${LAST_WORDS}`);
    expect(reads).toBe(1);
});

test("a client that leaves during a pending poll ends it at the next tick, refused with its end", async () => {
    using log = logWith();
    const { client, end } = fakeClient();
    let reads = 0;
    const read = () => {
        reads += 1;
        if (reads === 2) end(137);

        return pending("not yet");
    };

    const settled = await settleAttached(attended(client, log.path), read, () => true);

    expect(settled.ok ? settled.value : settled.error).toBe(`podman run exit 137 before the token was served; log: ${LAST_WORDS}`);
    expect(reads).toBeLessThanOrEqual(3);
});
