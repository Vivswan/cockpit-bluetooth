// What the harness runners stand on when a container dies, without an engine: the child's output is in the parent's
// file once the child exited, however fast it left (a follower started after the fact missed exactly that), the tail a
// failure shows is the file's last lines, and the teardown's facts and their judgement over a fake `run` that answers
// the inspects and the stop and a fake client that ends when told. The rules under test are the two runners' own from
// before the shared module, as the test names say; the client's end, the stop's result and the engine's word are
// facts the judgement reads, never the stop's result alone, and a command that did not complete decides nothing. A
// shell child stands in for the container in the capture tests and where bun's own recording of a child's exit is
// under test, in both windows a synchronous command opens; a local server stands in for Cockpit where the probe is.
import { expect, test } from "bun:test";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    type Attached,
    CONTAINER_LOG,
    containerGone,
    endedOf,
    endOf,
    keepLog,
    LOG_TAIL_LINES,
    logTail,
    onEnd,
    problemsOf,
    startCaptured,
    stopContainer,
    type Teardown,
    tornDownText,
    waitForReady,
} from "../../harness/attached";
import { failed, ok, type Output, type Reading } from "../../harness/reading";
import { fakeClient, scratchFile } from "./fixtures";

const LAST_WORDS = "bridge: connection closed, leaving";
const ID = "0123456789ab";
const NAME = "cockpit-bluetooth-harness-example";
const NO_SUCH = "podman container inspect: exit 125: Error: no such container";
const NO_SUCH_TIMED_OUT = "podman container inspect: timed out after 200 ms Error: no such container";
const STOP_TIMED_OUT = "podman stop: timed out after 200 ms";
const STOP_REFUSED = "podman stop: exit 125: Error: container state improper";
const LOST = "the child's exit was lost";
const STOPPED: Reading<Output> = ok({ stdout: "", stderr: "" });

test("a child that exits at once leaves its last stderr line in the kept log", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-capture-"));
    const log = join(scratch.path, "run.log");
    const child = startCaptured(["sh", "-c", `echo starting; echo "${LAST_WORDS}" >&2; exit 3`], log);

    expect(await child.exited).toBe(3);
    const kept = keepLog(log, join(scratch.path, "artifacts"));

    expect(kept).toBe(join(scratch.path, "artifacts", CONTAINER_LOG));
    expect(readFileSync(kept, "utf8")).toBe(`starting\n${LAST_WORDS}\n`);
});

test("the failure tail is the log's last LOG_TAIL_LINES lines", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-capture-"));
    const log = join(scratch.path, "run.log");
    const total = LOG_TAIL_LINES + 10;
    writeFileSync(log, `${Array.from({ length: total }, (_line, index) => `line ${index + 1}`).join("\n")}\n`);

    const tail = logTail(log).split("\n");

    expect(tail).toHaveLength(LOG_TAIL_LINES);
    expect(tail[0]).toBe("line 11");
    expect(tail.at(-1)).toBe(`line ${total}`);
});

test("the tail of a log that cannot be read is one line saying so, never a throw inside a diagnostic", () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-capture-"));

    expect(logTail(join(scratch.path, "missing.log"))).toMatch(/^log unreadable: .*ENOENT/);
});

/**
 * An engine whose inspects answer `states` in order (a state, null for a completed "no such container", or a reading
 * as given) and whose stop runs `onStop` and answers `stopped`; every command is kept for the assertions.
 */
function fakeEngine(
    states: readonly (string | null | Reading<Output>)[],
    onStop: () => void = () => undefined,
    stopped: Reading<Output> = STOPPED,
) {
    const queue = [...states];
    const commands: string[][] = [];
    const run: Teardown["run"] = (_command, args) => {
        commands.push(args);
        if (args[0] === "stop") {
            onStop();
            return stopped;
        }
        const state = queue.shift();
        if (state === undefined) return failed("unexpected inspect");
        if (state === null) return failed(NO_SUCH, 125);

        return typeof state === "string" ? ok({ stdout: state, stderr: "" }) : state;
    };

    return { run, commands };
}

function teardown(run: Teardown["run"], client: Attached, cidfile: string): Teardown {
    return { engine: "podman", name: NAME, client, cidfile, run, timeoutMs: 200 };
}

/** A cidfile with `content`, in a scratch directory that goes with the test. */
function cidfileWith(content: string): { readonly path: string } & Disposable {
    return scratchFile("cid", content);
}

test("e2e: the container was running at teardown, the client has exited by the deadline after stop --time 0, and the engine has no container by the id afterwards", async () => {
    using cidfile = cidfileWith(`${ID}\n`);
    const { client, end } = fakeClient();
    const engine = fakeEngine(["running", null], () => end(137));
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn).toEqual({
        by: "id",
        id: ID,
        endedBefore: null,
        stateBefore: "running",
        stop: "done",
        endedAfter: { exit: "exit 137" },
        after: "absent",
    });
    expect(problemsOf(asked, torn)).toEqual([]);
    expect(containerGone(torn)).toBe(true);
    expect(tornDownText("podman", torn)).toBe("stopped, podman run exit 137, gone");
    expect(engine.commands.map((args) => args.slice(0, 2))).toEqual([
        ["container", "inspect"],
        ["stop", "--time"],
        ["container", "inspect"],
    ]);
    expect(engine.commands[1]).toContain(ID);
});

test("e2e: a container that stopped or left on its own is a failure, whatever the spec said", async () => {
    using cidfile = cidfileWith(ID);
    const { client, end } = fakeClient();
    const engine = fakeEngine(["exited", null], () => end(0));
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.by === "id" && torn.stateBefore).toBe("exited");
    expect(containerGone(torn)).toBe(true);
    expect(problemsOf(asked, torn)).toEqual([
        "the container was not running at teardown (exited); podman run is still attached",
    ]);
});

test("a command that did not complete decides nothing: an inspect after the stop that timed out is a problem, whatever it printed, and no absence", async () => {
    using cidfile = cidfileWith(ID);
    const { client, end } = fakeClient();
    const engine = fakeEngine(["running", failed(NO_SUCH_TIMED_OUT, null)], () => end(137));
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.by === "id" && torn.after).toEqual({ undecided: NO_SUCH_TIMED_OUT });
    expect(containerGone(torn)).toBe(false);
    expect(problemsOf(asked, torn)).toEqual([NO_SUCH_TIMED_OUT]);
});

test("a container removed already is not running at teardown, with the engine's answer, and absent", async () => {
    using cidfile = cidfileWith(ID);
    const { client, end } = fakeClient();
    const engine = fakeEngine([null, null]);
    end(137);
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.endedBefore).toEqual({ exit: "exit 137" });
    expect(torn.by === "id" && torn.stateBefore).toBe(NO_SUCH);
    expect(containerGone(torn)).toBe(true);
    expect(problemsOf(asked, torn)).toEqual([
        "podman run exit 137 before the stop",
        `the container was not running at teardown (${NO_SUCH}); podman run exit 137`,
    ]);
});

test("a cidfile that vanished leaves no id: the client is told to leave, and absence is established by name once it left", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const { client } = fakeClient();
    const engine = fakeEngine([null]);
    const asked = teardown(engine.run, client, join(scratch.path, "gone"));

    const torn = await stopContainer(asked);

    expect(torn).toEqual({
        by: "name",
        name: NAME,
        cidfileUnreadable: null,
        endedBefore: null,
        outcome: { end: { exit: "exit 143" }, after: "absent" },
    });
    expect(containerGone(torn)).toBe(true);
    expect(problemsOf(asked, torn)).toEqual([
        "no container id at teardown (never created, or removed already); podman run is still attached",
    ]);
    expect(engine.commands).toEqual([["container", "inspect", "--format", "{{.State.Status}}", NAME]]);
});

test("packages: every container this harness started is gone before the harness exits, or the harness exits non-zero naming the leftover: with no id and a client that ignores SIGTERM, the name is left unasked and not absent", async () => {
    using cidfile = cidfileWith("");
    const { client } = fakeClient({ leaves: false });
    const engine = fakeEngine([]);
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.by === "name" && torn.outcome).toEqual({ end: "attached", after: "unasked" });
    expect(containerGone(torn)).toBe(false);
    expect(engine.commands).toEqual([]);
    expect(problemsOf(asked, torn)).toEqual([
        "no container id at teardown (never created, or removed already); podman run is still attached",
        "podman run is still attached 0.2 s after SIGTERM",
        `${NAME} may still be there: unasked while its client's exit is not seen`,
    ]);
});

test("a client that stays attached after the stop is a problem, and a container still there another", async () => {
    using cidfile = cidfileWith(ID);
    const { client } = fakeClient();
    const engine = fakeEngine(["running", "stopping"]);
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.by === "id" && torn.endedAfter).toBe("attached");
    expect(torn.by === "id" && torn.after).toEqual({ state: "stopping" });
    expect(problemsOf(asked, torn)).toEqual([
        "podman run is still attached 0.2 s after the stop",
        "the container is still there (stopping)",
    ]);
});

test("packages: the client was still attached when the stop went out: one that exited before the teardown is a failure, named, whatever the container did", async () => {
    using cidfile = cidfileWith(ID);
    const { client, end } = fakeClient();
    end(137);
    const engine = fakeEngine(["running", null]);
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.endedBefore).toEqual({ exit: "exit 137" });
    expect(torn.by === "id" && torn.stateBefore).toBe("running");
    expect(containerGone(torn)).toBe(true);
    expect(problemsOf(asked, torn)).toEqual(["podman run exit 137 before the stop"]);
});

test("packages: the client was still attached when the stop went out: a real child that exited during a synchronous probe is read before the stop, since bun records the exit only once the event loop turns", async () => {
    using cidfile = cidfileWith(ID);
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const child = startCaptured(["sh", "-c", "exit 7"], join(scratch.path, "run.log"));
    // the runner's synchronous probe, which outlives the child; nothing has turned the event loop since the spawn
    Bun.sleepSync(40);
    const engine = fakeEngine(["running", null]);
    const asked = teardown(engine.run, child, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.endedBefore).toEqual({ exit: "exit 7" });
    expect(problemsOf(asked, torn)).toEqual(["podman run exit 7 before the stop"]);
});

test("packages: the client was still attached when the stop went out: a real child that exited during the synchronous inspect before the stop is read before the stop too", async () => {
    using cidfile = cidfileWith(ID);
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const child = startCaptured(["sh", "-c", "sleep 0.02; exit 7"], join(scratch.path, "run.log"));
    const engine = fakeEngine(["running", null]);
    let first = true;
    // the inspect before the stop blocks the event loop for 60 ms, during which the child exits
    const run: Teardown["run"] = (command, args, timeoutMs) => {
        if (first && args[0] === "container") {
            first = false;
            Bun.sleepSync(60);
        }

        return engine.run(command, args, timeoutMs);
    };
    const asked = teardown(run, child, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.endedBefore).toEqual({ exit: "exit 7" });
    expect(problemsOf(asked, torn)).toEqual(["podman run exit 7 before the stop"]);
});

test("the race's winner is the fact: a real child that exits after the bound, while the stop blocks past the deadline, is attached at the deadline, by id", async () => {
    using cidfile = cidfileWith(ID);
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const child = startCaptured(["sh", "-c", "sleep 0.04; exit 7"], join(scratch.path, "run.log"));
    // the stop blocks the event loop past the 15 ms bound; the child exits meanwhile, after the deadline
    const engine = fakeEngine(["running", null], () => Bun.sleepSync(70));
    const asked = { ...teardown(engine.run, child, cidfile.path), timeoutMs: 15 };

    const torn = await stopContainer(asked);

    expect(torn.by === "id" && torn.endedAfter).toBe("attached");
    expect(problemsOf(asked, torn)).toEqual(["podman run is still attached 0.015 s after the stop"]);
});

test("the race's winner is the fact: a real child that exits after the bound, while SIGTERM blocks past the deadline, leaves the name unasked", async () => {
    using cidfile = cidfileWith("");
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const child = startCaptured(["sh", "-c", "sleep 0.04; exit 7"], join(scratch.path, "run.log"));
    // the signal's delivery blocks the event loop past the 15 ms bound; the child exits meanwhile, after the deadline
    const client: Attached = {
        get exitCode() {
            return child.exitCode;
        },
        get signalCode() {
            return child.signalCode;
        },
        exited: child.exited,
        kill: (signal) => {
            Bun.sleepSync(70);
            child.kill(signal);
        },
    };
    const engine = fakeEngine([]);
    const asked = { ...teardown(engine.run, client, cidfile.path), timeoutMs: 15 };

    const torn = await stopContainer(asked);

    expect(torn.by === "name" && torn.outcome).toEqual({ end: "attached", after: "unasked" });
    expect(engine.commands).toEqual([]);
    expect(problemsOf(asked, torn)).toEqual([
        "no container id at teardown (never created, or removed already); podman run is still attached",
        "podman run is still attached 0.015 s after SIGTERM",
        `${NAME} may still be there: unasked while its client's exit is not seen`,
    ]);
});

test("a recorded end is never overwritten: a child that exited before the teardown, with a stop that blocks past the deadline, is the early exit alone, by id", async () => {
    using cidfile = cidfileWith(ID);
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-lifecycle-"));
    const child = startCaptured(["sh", "-c", "exit 7"], join(scratch.path, "run.log"));
    await child.exited;
    const engine = fakeEngine(["running", null], () => Bun.sleepSync(70));
    const asked = { ...teardown(engine.run, child, cidfile.path), timeoutMs: 15 };

    const torn = await stopContainer(asked);

    expect(torn.endedBefore).toEqual({ exit: "exit 7" });
    expect(torn.by === "id" && torn.endedAfter).toEqual({ exit: "exit 7" });
    expect(problemsOf(asked, torn)).toEqual(["podman run exit 7 before the stop"]);
});

test("a recorded end is never overwritten: with no id and a client that exited before the teardown, no signal goes out and the name is inspected, under a bound of nothing", async () => {
    using cidfile = cidfileWith("");
    const { client: inner, end } = fakeClient();
    end(7);
    let signals = 0;
    const client: Attached = {
        get exitCode() {
            return inner.exitCode;
        },
        get signalCode() {
            return inner.signalCode;
        },
        exited: inner.exited,
        kill: (signal) => {
            signals += 1;
            inner.kill(signal);
        },
    };
    const engine = fakeEngine([null]);
    // a bound of nothing: a reading taken afresh after the dispatch would be attached at once, so only the recorded
    // end can carry the exit, and only the guard keeps the signal from an exited client
    const asked = { ...teardown(engine.run, client, cidfile.path), timeoutMs: 0 };

    const torn = await stopContainer(asked);

    expect(signals).toBe(0);
    expect(torn.by === "name" && torn.outcome).toEqual({ end: { exit: "exit 7" }, after: "absent" });
    expect(engine.commands).toEqual([["container", "inspect", "--format", "{{.State.Status}}", NAME]]);
    expect(problemsOf(asked, torn)).toEqual([
        "no container id at teardown (never created, or removed already); podman run exit 7",
    ]);
});

test.each([
    ["did not complete", failed<Output>(STOP_TIMED_OUT, null), STOP_TIMED_OUT],
    ["completed non-zero", failed<Output>(STOP_REFUSED, 125), STOP_REFUSED],
])("packages: the stop succeeded: a stop that %s is a problem, never a note, though the container is gone", async (_how, stopped, text) => {
    using cidfile = cidfileWith(ID);
    const { client, end } = fakeClient();
    const engine = fakeEngine(["running", null], () => end(137), stopped);
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.by === "id" && torn.stop).toEqual({ failed: text });
    expect(containerGone(torn)).toBe(true);
    expect(problemsOf(asked, torn)).toEqual([`podman stop failed: ${text}`]);
});

test("a client whose exit cannot be observed is a failure naming that; by id the inspect after the stop still runs", async () => {
    using cidfile = cidfileWith(ID);
    const { client } = fakeClient({ exitedRejects: LOST });
    const engine = fakeEngine(["running", null]);
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.endedBefore).toEqual({ unobserved: `Error: ${LOST}` });
    expect(torn.by === "id" && torn.endedAfter).toEqual({ unobserved: `Error: ${LOST}` });
    expect(containerGone(torn)).toBe(true);
    expect(problemsOf(asked, torn)).toEqual([
        `podman run's end could not be observed: Error: ${LOST} before the stop`,
        `podman run's end could not be observed: Error: ${LOST}`,
    ]);
});

test("a client whose exit cannot be observed, with no id: the name stays unasked and is named, nothing thrown", async () => {
    using cidfile = cidfileWith("");
    const { client } = fakeClient({ exitedRejects: LOST });
    const engine = fakeEngine([]);
    const asked = teardown(engine.run, client, cidfile.path);

    const torn = await stopContainer(asked);

    expect(torn.by === "name" && torn.outcome).toEqual({ end: { unobserved: `Error: ${LOST}` }, after: "unasked" });
    expect(containerGone(torn)).toBe(false);
    expect(engine.commands).toEqual([]);
    expect(problemsOf(asked, torn)).toEqual([
        `no container id at teardown (never created, or removed already); podman run's end could not be observed: Error: ${LOST}`,
        `podman run's end could not be observed: Error: ${LOST}`,
        `${NAME} may still be there: unasked while its client's exit is not seen`,
    ]);
});

/** A probe that answers `status` at once. */
function answering(status: number): typeof fetch {
    return (() => Promise.resolve(new Response(null, { status }))) as unknown as typeof fetch;
}

test("readiness: a 200 before the deadline resolves", async () => {
    const { client } = fakeClient();

    await expect(
        waitForReady({
            url: "http://probe/",
            client,
            clientName: "podman run",
            timeoutMs: 5_000,
            fetch: answering(200),
        }),
    ).resolves.toBeUndefined();
});

test("readiness: a 200 that arrives once the deadline has cut the attempt is no pass", async () => {
    const { client } = fakeClient();
    // the attempt's own cutoff fires at the deadline; this probe answers 200 on that very event
    const late = ((_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve) => {
            init?.signal?.addEventListener("abort", () => resolve(new Response(null, { status: 200 })));
        })) as unknown as typeof fetch;

    await expect(
        waitForReady({ url: "http://probe/", client, clientName: "podman run", timeoutMs: 20, fetch: late }),
    ).rejects.toThrow("http://probe/ did not answer 200 within 0.02 s");
});

test("readiness: the client's end during a probe fails at once, and the probe is aborted", async () => {
    const { client, end } = fakeClient();
    let seen: AbortSignal | undefined;
    // the client ends the moment the probe is observed, while the probe hangs
    const hanging = ((_url: string, init?: RequestInit) => {
        seen = init?.signal ?? undefined;
        end(1);
        return new Promise<Response>(() => undefined);
    }) as unknown as typeof fetch;

    await expect(
        waitForReady({ url: "http://probe/", client, clientName: "podman run", timeoutMs: 5_000, fetch: hanging }),
    ).rejects.toThrow("podman run exit 1 before http://probe/ answered");
    expect(seen?.aborted).toBe(true);
});

test("readiness: a client whose exit cannot be observed fails the readiness naming that, during a hanging probe", async () => {
    const { client } = fakeClient({ exitedRejects: LOST });
    const hanging = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;

    await expect(
        waitForReady({ url: "http://probe/", client, clientName: "podman run", timeoutMs: 5_000, fetch: hanging }),
    ).rejects.toThrow(`podman run's end could not be observed: Error: ${LOST} before http://probe/ answered`);
});

test("readiness: a client whose exit cannot be observed fails the readiness naming that, during the delay between probes", async () => {
    const { promise, reject } = Promise.withResolvers<number>();
    promise.catch(() => undefined);
    const client: Attached = { exitCode: null, signalCode: null, exited: promise, kill: () => undefined };
    // the first probe answers 503, so the readiness enters its delay; the observation fails during it
    const refusing = (() => {
        setTimeout(() => reject(new Error(LOST)), 20);
        return Promise.resolve(new Response(null, { status: 503 }));
    }) as unknown as typeof fetch;

    await expect(
        waitForReady({ url: "http://probe/", client, clientName: "podman run", timeoutMs: 5_000, fetch: refusing }),
    ).rejects.toThrow(`podman run's end could not be observed: Error: ${LOST} before http://probe/ answered`);
});

test("readiness: the probe ignores HTTP_PROXY, which must never answer for the loopback", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const { client } = fakeClient();
    // the four variables bun's fetch reads, saved and restored together: an inherited no_proxy for 127.0.0.1, or a
    // lowercase proxy alone, would let the test pass without the fix
    const names = ["HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"] as const;
    const saved = new Map(names.map((name) => [name, process.env[name]]));
    for (const name of names) delete process.env[name];
    process.env.HTTP_PROXY = "http://127.0.0.1:9";
    process.env.http_proxy = "http://127.0.0.1:9";
    try {
        await expect(
            waitForReady({ url: `http://127.0.0.1:${server.port}/`, client, clientName: "podman run", timeoutMs: 2_000 }),
        ).resolves.toBeUndefined();
    } finally {
        for (const [name, value] of saved) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        server.stop(true);
    }
});

// The dev session's reducer (scripts/dev/container.ts) acts on a client's end as it is recorded; a reading that waits a
// turn (endOf, waitForReady's next look) would reach it after the readiness failure the same end causes.
test("onEnd delivers the recorded end in the recording microtask, before a later reaction on the exit and before a turn-based reading, and at once to a listener added later", async () => {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "cockpit-bluetooth-attached-"));
    const child = startCaptured(["sh", "-c", "exit 3"], join(scratch.path, "run.log"));
    const order: string[] = [];
    onEnd(child, (end) => order.push(`listener: ${"exit" in end ? end.exit : end.unobserved}`));
    // a reaction on the exit promise registered after the observer's: it runs in the next microtask, after the listener
    void child.exited.then(() => order.push("reaction"));
    const poll = endedOf(child)
        .then(() => endOf(child))
        .then((end) => order.push(`poll: ${end === null ? "attached" : "ended"}`));

    await poll;
    onEnd(child, (end) => order.push(`late: ${"exit" in end ? end.exit : end.unobserved}`));

    expect(order).toEqual(["listener: exit 3", "reaction", "poll: ended", "late: exit 3"]);
});
